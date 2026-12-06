/**
 * TradingHubDO — Stateful Cloudflare Durable Object
 *
 * Responsibilities:
 * 1. Holds authenticated Angel One session & client profile in DO SQLite (never exposed to browser).
 * 2. Bridges Angel One SmartStream V2 outbound WebSocket (sending mandatory auth HTTP headers!)
 *    to connected browser clients via WebSocketPair, with automatic REST FULL polling fallback.
 * 3. Enforces HARD server-side Live Trading Guardrails:
 *    - Master Arm Switch ("jab mai chahu to hi chale" — OFF by default)
 *    - Hard 10 trades/day cap per IST date (cannot be bypassed by browser refresh)
 *    - NIFTY-first option buying (BUY_CE / BUY_PE only for entries; SELL only to exit positions)
 *    - RMS available-margin check, tick-size 0.05 rounding, cooldown, daily max loss circuit breaker
 *    - Automated SL / T1 Breakeven + Trailing SL / T2 Target / 15:15 IST Intraday Square-off
 * 4. Runs the Live Market Self-Learning AI loop every 5 minutes (purely on real live market prices).
 */

import { DurableObject } from 'cloudflare:workers';
import {
  angelLogin,
  angelRefreshToken,
  angelRequest,
  ANGEL_EP,
  type AngelSession,
  fetchAngelQuotesFull,
  isAuthFailure,
  type PlaceOrderParams,
} from '../angel/client';
import { parseSmartStreamPacket } from '../angel/binary';
import { CONSTITUENTS, fetchLiveScripMaster, type ParsedMasterUniverse } from '../angel/master';
import {
  buildCoreSubscriptionTokens,
  buildSubscriptionTokens,
  type DeskEvaluationConfig,
  evaluateFullUnderlying,
  type LiveQuoteRecord,
  spotOf,
} from '../quant/deskEngine';
import { type Candle, clamp, roundTick } from '../quant/indicators';
import {
  type AiModelState,
  applyOnlineUpdate,
  bootstrapModelFromRealCandles,
  buildFeatureVector,
  createInitialAiModelState,
  distillDailyLesson,
  predictWinProbability,
  runPurgedWalkForwardCv,
} from '../quant/learning';
import type { MomentumHistoryPoint } from '../quant/momentum';
import { buildOptionBuyPlan, type OptionBuySide, type TradePlan, type UnderlyingSymbol } from '../quant/strategies';
import { formatAngelIstStamp, getNseMarketPhase, istDateKey } from '../quant/time';

export interface LiveTradingConfig {
  armed: boolean;                // Master switch: MUST be explicitly turned ON by user
  autoExecute: boolean;          // When armed: auto-enter qualifying signals vs manual 1-click only
  focusMode: 'NIFTY_FIRST' | 'NIFTY_ONLY' | 'BANKNIFTY_ONLY';
  maxTradesPerDay: number;       // Hard clamped <= 10
  riskPerTrade: number;          // Max INR risk per trade
  maxLotsPerTrade: number;
  maxDailyLoss: number;          // Daily realized loss limit (INR)
  productType: 'INTRADAY' | 'CARRYFORWARD';
  orderType: 'LIMIT' | 'MARKET';
  cooldownSec: number;
  minConf: number;
  minAiProb: number;
  transport: 'ws' | 'rest';
  expIdx: number;
  win: number;
  staleSec: number;
  covPct: number;
  slMult: number;
  tpR: number;
  flowWeight: number;
  focus: number;
  signMode: 'flow' | 'classic' | 'both';
  scenarioSpanPct: number;
  momWeights: { gex: number; flow: number; squeeze: number; vanna: number; skew: number };
}

export interface ActiveTradeRecord {
  id: string;
  istDate: string;
  createdAt: number;
  underlying: UnderlyingSymbol;
  tradingsymbol: string;
  symboltoken: string;
  side: OptionBuySide;
  quantity: number;
  lots: number;
  lotSize: number;
  productType: 'INTRADAY' | 'CARRYFORWARD';
  strategy: string;
  entryPrice: number;
  livePrice: number;
  slPrice: number;
  initialSl: number;
  t1Price: number;
  t2Price: number;
  trailingSl: number;
  t1Hit: boolean;
  brokerOrderId: string;
  uniqueOrderId: string;
  score: number;
  aiProb: number | null;
  stateVec: number[];
  reasons: Array<{ k: string; v: string; w: number }>;
  status: 'ACTIVE' | 'T1';
}

export const HARD_DAILY_TRADE_CAP = 10;

export function defaultTradingConfig(): LiveTradingConfig {
  return {
    armed: false,
    autoExecute: false,
    focusMode: 'NIFTY_FIRST',
    maxTradesPerDay: HARD_DAILY_TRADE_CAP,
    riskPerTrade: 1500,
    maxLotsPerTrade: 2,
    maxDailyLoss: 4500,
    productType: 'INTRADAY',
    orderType: 'LIMIT',
    cooldownSec: 180,
    minConf: 68,
    minAiProb: 0.5,
    transport: 'ws',
    expIdx: 0,
    win: 12,
    staleSec: 12,
    covPct: 70,
    slMult: 1.2,
    tpR: 2.0,
    flowWeight: 0.35,
    focus: 1.0,
    signMode: 'flow',
    scenarioSpanPct: 10,
    momWeights: { gex: 0.3, flow: 0.25, squeeze: 0.2, vanna: 0.15, skew: 0.1 },
  };
}

export class TradingHubDO extends DurableObject<Env> {
  private session: AngelSession | null = null;
  private profile: Record<string, unknown> | null = null;
  private master: ParsedMasterUniverse | null = null;
  private cfg: LiveTradingConfig = defaultTradingConfig();

  private quotes: Record<string, LiveQuoteRecord> = {};
  private oiBase: Record<string, number> = {};
  private volAvg: Record<string, number> = {};
  private candles: Record<UnderlyingSymbol, Candle[]> = { NIFTY: [], BANKNIFTY: [] };
  private oiHist: Record<UnderlyingSymbol, Array<{ t: number; oi: number }>> = { NIFTY: [], BANKNIFTY: [] };
  private momHist: Record<UnderlyingSymbol, MomentumHistoryPoint[]> = { NIFTY: [], BANKNIFTY: [] };
  private straddleSeries: Record<string, Array<{ t: number; o: number; h: number; l: number; c: number; vw: number; w: number; cvTotal: number }>> = {};

  private outboundWs: WebSocket | null = null;
  private wsStatus: 'closed' | 'connecting' | 'open' | 'error' = 'closed';
  private wsLastMsgAt = 0;
  private lastPollAt = 0;
  private lastAiSampleAt = 0;
  private lastSnapshotAt = 0;
  private subscribedCenterKey = '';
  private lastEntryAt: Record<string, number> = {};
  private hydrated = false;
  private d1Ready = false;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS kv_state (
          k TEXT PRIMARY KEY,
          v TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS active_trades (
          id TEXT PRIMARY KEY,
          ist_date TEXT NOT NULL,
          underlying TEXT NOT NULL,
          data_json TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        );
      `);
    });
  }

  private async ensureD1Schema(): Promise<void> {
    if (this.d1Ready) return;
    this.d1Ready = true;
    const ddl = [
      `CREATE TABLE IF NOT EXISTS daily_trade_counters (
        ist_date TEXT PRIMARY KEY,
        trade_count INTEGER NOT NULL DEFAULT 0,
        realized_pnl REAL NOT NULL DEFAULT 0,
        wins INTEGER NOT NULL DEFAULT 0,
        losses INTEGER NOT NULL DEFAULT 0,
        armed INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS live_orders (
        id TEXT PRIMARY KEY,
        ist_date TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        underlying TEXT NOT NULL,
        tradingsymbol TEXT NOT NULL,
        symboltoken TEXT NOT NULL,
        side TEXT NOT NULL,
        transaction_type TEXT NOT NULL,
        quantity INTEGER NOT NULL,
        lots INTEGER NOT NULL,
        lot_size INTEGER NOT NULL,
        order_type TEXT NOT NULL,
        product_type TEXT NOT NULL,
        trigger_source TEXT NOT NULL,
        strategy TEXT NOT NULL,
        requested_price REAL NOT NULL,
        fill_price REAL,
        sl_price REAL,
        t1_price REAL,
        t2_price REAL,
        trailing_sl REAL,
        broker_order_id TEXT,
        unique_order_id TEXT,
        broker_status TEXT NOT NULL,
        rejection_reason TEXT,
        status TEXT NOT NULL,
        exit_price REAL,
        exit_order_id TEXT,
        pnl REAL,
        r_multiple REAL,
        score INTEGER,
        ai_prob REAL,
        state_vec_json TEXT,
        reasons_json TEXT
      )`,
      `CREATE INDEX IF NOT EXISTS idx_live_orders_date ON live_orders(ist_date, created_at DESC)`,
      `CREATE INDEX IF NOT EXISTS idx_live_orders_status ON live_orders(status, underlying)`,
      `CREATE TABLE IF NOT EXISTS market_observations (
        id TEXT PRIMARY KEY,
        ist_date TEXT NOT NULL,
        observed_at INTEGER NOT NULL,
        underlying TEXT NOT NULL,
        spot REAL NOT NULL,
        futures REAL NOT NULL,
        atm_strike INTEGER NOT NULL,
        ce_ltp REAL,
        pe_ltp REAL,
        net_gex_cr REAL NOT NULL,
        net_dex_cr REAL NOT NULL,
        gamma_flip REAL,
        momentum_score REAL NOT NULL,
        regime TEXT NOT NULL,
        candidate_side TEXT NOT NULL,
        state_vec_json TEXT NOT NULL,
        horizon_min INTEGER NOT NULL DEFAULT 15,
        evaluated INTEGER NOT NULL DEFAULT 0,
        spot_after REAL,
        option_return_r REAL,
        label_win INTEGER,
        evaluated_at INTEGER
      )`,
      `CREATE INDEX IF NOT EXISTS idx_obs_pending ON market_observations(evaluated, observed_at)`,
      `CREATE INDEX IF NOT EXISTS idx_obs_date ON market_observations(ist_date, underlying)`,
      `CREATE TABLE IF NOT EXISTS ai_model_state (
        model_id TEXT PRIMARY KEY,
        version INTEGER NOT NULL,
        weights_json TEXT NOT NULL,
        bias REAL NOT NULL,
        strategy_stats_json TEXT NOT NULL,
        total_samples INTEGER NOT NULL DEFAULT 0,
        trade_samples INTEGER NOT NULL DEFAULT 0,
        market_samples INTEGER NOT NULL DEFAULT 0,
        wins INTEGER NOT NULL DEFAULT 0,
        losses INTEGER NOT NULL DEFAULT 0,
        sum_r REAL NOT NULL DEFAULT 0,
        consec_loss INTEGER NOT NULL DEFAULT 0,
        epsilon REAL NOT NULL DEFAULT 0.15,
        lr REAL NOT NULL DEFAULT 0.06,
        cv_ready INTEGER NOT NULL DEFAULT 0,
        cv_folds INTEGER NOT NULL DEFAULT 0,
        cv_pos_folds INTEGER NOT NULL DEFAULT 0,
        cv_summary_json TEXT,
        curve_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS daily_lessons (
        id TEXT PRIMARY KEY,
        ist_date TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        underlying TEXT NOT NULL,
        source TEXT NOT NULL,
        title TEXT NOT NULL,
        summary TEXT NOT NULL,
        win_rate REAL,
        expectancy_r REAL,
        sample_count INTEGER NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS idx_lessons_created ON daily_lessons(created_at DESC)`,
      `CREATE TABLE IF NOT EXISTS chain_snapshots (
        id TEXT PRIMARY KEY,
        ist_date TEXT NOT NULL,
        captured_at INTEGER NOT NULL,
        underlying TEXT NOT NULL,
        spot REAL NOT NULL,
        futures REAL,
        contracts INTEGER NOT NULL,
        coverage REAL NOT NULL,
        net_gex_cr REAL NOT NULL,
        net_dex_cr REAL NOT NULL,
        gamma_flip REAL,
        call_wall INTEGER,
        put_wall INTEGER,
        max_pain INTEGER,
        momentum_score REAL,
        regime TEXT NOT NULL,
        payload_json TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS idx_snaps_date ON chain_snapshots(ist_date, underlying, captured_at DESC)`,
      `CREATE TABLE IF NOT EXISTS alert_dispatch_log (
        id TEXT PRIMARY KEY,
        created_at INTEGER NOT NULL,
        rule TEXT NOT NULL,
        underlying TEXT,
        message TEXT NOT NULL,
        telegram_status TEXT NOT NULL,
        push_status TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS scrip_master_cache (
        cache_key TEXT PRIMARY KEY,
        ist_date TEXT NOT NULL,
        fetched_at INTEGER NOT NULL,
        instrument_count INTEGER NOT NULL,
        payload_json TEXT NOT NULL
      )`,
    ];
    try {
      await this.env.DB.batch(ddl.map((sql) => this.env.DB.prepare(sql)));
    } catch {
      this.d1Ready = false;
    }
  }

  private async ensureHydrated(): Promise<void> {
    if (this.hydrated) return;
    this.hydrated = true;

    await this.ensureD1Schema();

    const rows = this.ctx.storage.sql.exec<{ k: string; v: string }>('SELECT k, v FROM kv_state').toArray();
    for (const row of rows) {
      try {
        if (row.k === 'session') this.session = JSON.parse(row.v) as AngelSession;
        else if (row.k === 'profile') this.profile = JSON.parse(row.v) as Record<string, unknown>;
        else if (row.k === 'cfg') {
          this.cfg = { ...defaultTradingConfig(), ...(JSON.parse(row.v) as Partial<LiveTradingConfig>) };
          this.cfg.maxTradesPerDay = Math.max(1, Math.min(HARD_DAILY_TRADE_CAP, this.cfg.maxTradesPerDay));
        } else if (row.k === 'quotes') {
          this.quotes = JSON.parse(row.v) as Record<string, LiveQuoteRecord>;
        } else if (row.k === 'oiBase') {
          this.oiBase = JSON.parse(row.v) as Record<string, number>;
        } else if (row.k === 'volAvg') {
          this.volAvg = JSON.parse(row.v) as Record<string, number>;
        } else if (row.k === 'candles') {
          this.candles = JSON.parse(row.v) as Record<UnderlyingSymbol, Candle[]>;
        } else if (row.k === 'straddleSeries') {
          this.straddleSeries = JSON.parse(row.v) as typeof this.straddleSeries;
        }
      } catch {
        // Ignore corrupt JSON cache entry
      }
    }

    // Load today's cached scrip master from D1 if present
    try {
      const today = istDateKey();
      const cached = await this.env.DB.prepare(
        'SELECT payload_json FROM scrip_master_cache WHERE cache_key = ? AND ist_date = ?'
      )
        .bind('NSE_NFO_CORE', today)
        .first<{ payload_json: string }>();
      if (cached?.payload_json) {
        this.master = JSON.parse(cached.payload_json) as ParsedMasterUniverse;
      }
    } catch {
      // D1 table might not be migrated in isolated unit test
    }
  }

  private putKv(k: string, val: unknown): void {
    this.ctx.storage.sql.exec(
      'INSERT INTO kv_state (k, v, updated_at) VALUES (?, ?, ?) ON CONFLICT(k) DO UPDATE SET v=excluded.v, updated_at=excluded.updated_at',
      k,
      JSON.stringify(val),
      Date.now()
    );
  }

  private deleteKv(k: string): void {
    this.ctx.storage.sql.exec('DELETE FROM kv_state WHERE k = ?', k);
  }

  private async getDailyCounter(istDate: string = istDateKey()): Promise<{
    istDate: string;
    tradeCount: number;
    realizedPnl: number;
    wins: number;
    losses: number;
  }> {
    try {
      const row = await this.env.DB.prepare(
        'SELECT ist_date, trade_count, realized_pnl, wins, losses FROM daily_trade_counters WHERE ist_date = ?'
      )
        .bind(istDate)
        .first<{ ist_date: string; trade_count: number; realized_pnl: number; wins: number; losses: number }>();
      if (row) {
        return {
          istDate: row.ist_date,
          tradeCount: row.trade_count,
          realizedPnl: row.realized_pnl,
          wins: row.wins,
          losses: row.losses,
        };
      }
    } catch {
      // Ignore if D1 unavailable
    }
    return { istDate, tradeCount: 0, realizedPnl: 0, wins: 0, losses: 0 };
  }

  private async incrementDailyEntryCount(istDate: string): Promise<void> {
    const now = Date.now();
    await this.env.DB.prepare(
      `INSERT INTO daily_trade_counters (ist_date, trade_count, realized_pnl, wins, losses, armed, updated_at)
       VALUES (?, 1, 0, 0, 0, ?, ?)
       ON CONFLICT(ist_date) DO UPDATE SET trade_count = trade_count + 1, armed = excluded.armed, updated_at = excluded.updated_at`
    )
      .bind(istDate, this.cfg.armed ? 1 : 0, now)
      .run();
  }

  private async recordClosedTradeOutcome(istDate: string, pnl: number, isWin: boolean): Promise<void> {
    const now = Date.now();
    await this.env.DB.prepare(
      `INSERT INTO daily_trade_counters (ist_date, trade_count, realized_pnl, wins, losses, armed, updated_at)
       VALUES (?, 0, ?, ?, ?, ?, ?)
       ON CONFLICT(ist_date) DO UPDATE SET
         realized_pnl = realized_pnl + excluded.realized_pnl,
         wins = wins + excluded.wins,
         losses = losses + excluded.losses,
         updated_at = excluded.updated_at`
    )
      .bind(istDate, pnl, isWin ? 1 : 0, isWin ? 0 : 1, this.cfg.armed ? 1 : 0, now)
      .run();
  }

  private getActiveTrades(): ActiveTradeRecord[] {
    const rows = this.ctx.storage.sql.exec<{ data_json: string }>('SELECT data_json FROM active_trades').toArray();
    const out: ActiveTradeRecord[] = [];
    for (const r of rows) {
      try {
        out.push(JSON.parse(r.data_json) as ActiveTradeRecord);
      } catch {
        // skip
      }
    }
    return out;
  }

  private upsertActiveTrade(t: ActiveTradeRecord): void {
    this.ctx.storage.sql.exec(
      'INSERT INTO active_trades (id, ist_date, underlying, data_json, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET data_json=excluded.data_json, updated_at=excluded.updated_at',
      t.id,
      t.istDate,
      t.underlying,
      JSON.stringify(t),
      Date.now()
    );
  }

  private removeActiveTrade(id: string): void {
    this.ctx.storage.sql.exec('DELETE FROM active_trades WHERE id = ?', id);
  }

  private evalConfig(): DeskEvaluationConfig {
    return {
      expIdx: this.cfg.expIdx,
      win: this.cfg.win,
      staleSec: this.cfg.staleSec,
      covPct: this.cfg.covPct,
      allowSnapshotClosed: true,
      allowOffHoursSignals: false,
      flowWeight: this.cfg.flowWeight,
      focus: this.cfg.focus,
      signMode: this.cfg.signMode,
      scenarioSpanPct: this.cfg.scenarioSpanPct,
      momWeights: this.cfg.momWeights,
      strategyCfg: {
        minConf: this.cfg.minConf,
        riskPerTrade: this.cfg.riskPerTrade,
        maxLotsPerTrade: this.cfg.maxLotsPerTrade,
        slMult: this.cfg.slMult,
        tpR: this.cfg.tpR,
        momGate: true,
        exGate: true,
        breadthGate: true,
        oiGate: true,
        minOptionPremium: 12,
        maxSpreadPct: 2.5,
      },
    };
  }

  private async loadOrCreateAiModel(): Promise<AiModelState> {
    try {
      const row = await this.env.DB.prepare('SELECT * FROM ai_model_state WHERE model_id = ?')
        .bind('primary')
        .first<{
          version: number;
          weights_json: string;
          bias: number;
          strategy_stats_json: string;
          total_samples: number;
          trade_samples: number;
          market_samples: number;
          wins: number;
          losses: number;
          sum_r: number;
          consec_loss: number;
          epsilon: number;
          lr: number;
          cv_ready: number;
          cv_folds: number;
          cv_pos_folds: number;
          cv_summary_json: string | null;
          curve_json: string;
          updated_at: number;
        }>();
      if (row) {
        return {
          version: row.version,
          weights: JSON.parse(row.weights_json) as number[],
          bias: row.bias,
          strategyStats: JSON.parse(row.strategy_stats_json),
          totalSamples: row.total_samples,
          tradeSamples: row.trade_samples,
          marketSamples: row.market_samples,
          wins: row.wins,
          losses: row.losses,
          sumR: row.sum_r,
          consecLoss: row.consec_loss,
          epsilon: row.epsilon,
          lr: row.lr,
          cvReady: row.cv_ready === 1,
          cvFolds: row.cv_folds,
          cvPosFolds: row.cv_pos_folds,
          cvSummary: row.cv_summary_json ? JSON.parse(row.cv_summary_json) : null,
          curve: JSON.parse(row.curve_json),
          replay: [],
          updatedAt: row.updated_at,
        };
      }
    } catch {
      // fallback
    }
    return createInitialAiModelState();
  }

  private async saveAiModel(model: AiModelState): Promise<void> {
    try {
      await this.env.DB.prepare(
        `INSERT INTO ai_model_state (
          model_id, version, weights_json, bias, strategy_stats_json,
          total_samples, trade_samples, market_samples, wins, losses,
          sum_r, consec_loss, epsilon, lr, cv_ready, cv_folds, cv_pos_folds,
          cv_summary_json, curve_json, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(model_id) DO UPDATE SET
          version=excluded.version, weights_json=excluded.weights_json, bias=excluded.bias,
          strategy_stats_json=excluded.strategy_stats_json, total_samples=excluded.total_samples,
          trade_samples=excluded.trade_samples, market_samples=excluded.market_samples,
          wins=excluded.wins, losses=excluded.losses, sum_r=excluded.sum_r,
          consec_loss=excluded.consec_loss, epsilon=excluded.epsilon, lr=excluded.lr,
          cv_ready=excluded.cv_ready, cv_folds=excluded.cv_folds, cv_pos_folds=excluded.cv_pos_folds,
          cv_summary_json=excluded.cv_summary_json, curve_json=excluded.curve_json, updated_at=excluded.updated_at`
      )
        .bind(
          'primary',
          model.version,
          JSON.stringify(model.weights),
          model.bias,
          JSON.stringify(model.strategyStats),
          model.totalSamples,
          model.tradeSamples,
          model.marketSamples,
          model.wins,
          model.losses,
          model.sumR,
          model.consecLoss,
          model.epsilon,
          model.lr,
          model.cvReady ? 1 : 0,
          model.cvFolds,
          model.cvPosFolds,
          model.cvSummary ? JSON.stringify(model.cvSummary) : null,
          JSON.stringify(model.curve),
          model.updatedAt
        )
        .run();
    } catch {
      // ignore if D1 unmigrated
    }
  }

  private ingestQuote(
    token: string,
    raw: { [K in keyof LiveQuoteRecord]?: LiveQuoteRecord[K] | null },
    src: string
  ): void {
    const ltp = raw.ltp;
    if (!(ltp != null && ltp > 0)) return;
    const prev = this.quotes[token];
    const dk = istDateKey();
    const baseKey = `${token}|${dk}`;
    const oi = raw.oi != null && raw.oi >= 0 ? raw.oi : prev?.oi ?? null;
    if (oi != null && this.oiBase[baseKey] === undefined) {
      this.oiBase[baseKey] = oi;
    }
    const oiPrev = this.oiBase[baseKey] ?? prev?.oiPrev ?? oi;

    const vol = raw.vol != null && raw.vol >= 0 ? raw.vol : prev?.vol ?? null;
    if (vol != null) {
      const va = this.volAvg[token];
      this.volAvg[token] = va == null ? vol : va * 0.94 + vol * 0.06;
    }

    const q: LiveQuoteRecord = {
      ltp,
      open: raw.open ?? prev?.open ?? null,
      high: raw.high ?? prev?.high ?? null,
      low: raw.low ?? prev?.low ?? null,
      close: raw.close ?? prev?.close ?? null,
      vol,
      atp: raw.atp ?? prev?.atp ?? null,
      oi,
      oiPrev,
      bid: raw.bid ?? prev?.bid ?? null,
      ask: raw.ask ?? prev?.ask ?? null,
      tbq: raw.tbq ?? prev?.tbq ?? null,
      tsq: raw.tsq ?? prev?.tsq ?? null,
      at: Date.now(),
      src,
    };
    this.quotes[token] = q;

    // Update ATM straddle rolling VWAP when applicable
    this.updateStraddleForToken(token, q);

    // Broadcast live tick to browser WebSockets
    this.broadcastToClients({ type: 'tick', token, quote: q });
  }

  private updateStraddleForToken(token: string, q: LiveQuoteRecord): void {
    const master = this.master;
    if (!master) return;
    for (const k of ['NIFTY', 'BANKNIFTY'] as UnderlyingSymbol[]) {
      const univ = master.u[k];
      if (!univ || !univ.exps.length) continue;
      const exp = univ.exps[Math.min(this.cfg.expIdx, univ.exps.length - 1)];
      if (!exp) continue;
      const iq = this.quotes[univ.indexToken];
      const spot = iq?.ltp;
      if (!spot) continue;
      const atm = Math.round(spot / univ.step) * univ.step;
      const match = univ.opts.find((o) => o.token === token && o.expMs === exp && o.k === atm);
      if (!match) continue;
      const peerType = match.type === 'CE' ? 'PE' : 'CE';
      const peer = univ.opts.find((o) => o.expMs === exp && o.k === atm && o.type === peerType);
      const pq = peer ? this.quotes[peer.token] : null;
      if (!pq || !(pq.ltp > 0)) continue;

      const prem = q.ltp + pq.ltp;
      const cv = (match.type === 'CE' ? q.vol : pq.vol) ?? 0;
      const pv = (match.type === 'PE' ? q.vol : pq.vol) ?? 0;
      const key = `${k}|${exp}|${atm}`;
      const arr = (this.straddleSeries[key] ||= []);
      const bucket = Math.floor(Date.now() / 60_000) * 60_000;
      const last = arr[arr.length - 1];
      const vd = last ? Math.max(1, cv + pv - last.cvTotal) : Math.max(1, cv + pv);
      if (last && last.t === bucket) {
        const wOld = last.w || 1;
        last.vw = ((last.vw || last.o) * wOld + prem * vd) / (wOld + vd);
        last.w = wOld + vd;
        last.c = prem;
        last.h = Math.max(last.h, prem);
        last.l = Math.min(last.l, prem);
        last.cvTotal = cv + pv;
      } else {
        arr.push({ t: bucket, o: last ? last.c : prem, h: prem, l: prem, c: prem, vw: prem, w: vd, cvTotal: cv + pv });
        if (arr.length > 240) arr.shift();
      }
    }
  }

  private getStraddleVwap(k: UnderlyingSymbol): number | null {
    if (!this.master) return null;
    const u = this.master.u[k];
    if (!u || !u.exps.length) return null;
    const exp = u.exps[Math.min(this.cfg.expIdx, u.exps.length - 1)];
    const spot = this.quotes[u.indexToken]?.ltp;
    if (!spot) return null;
    const atm = Math.round(spot / u.step) * u.step;
    const series = this.straddleSeries[`${k}|${exp}|${atm}`];
    if (series && series.length >= 2) {
      let pv = 0;
      let w = 0;
      for (const s of series) {
        pv += s.vw * s.w;
        w += s.w;
      }
      if (w > 0) return pv / w;
    }
    return null;
  }

  private broadcastToClients(msg: unknown): void {
    const payload = JSON.stringify(msg);
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.send(payload);
      } catch {
        // closed client socket
      }
    }
  }

  private async runWithAuth<T>(fn: (s: AngelSession) => Promise<T>): Promise<T> {
    if (!this.session) throw new Error('NOT_AUTHENTICATED');
    try {
      return await fn(this.session);
    } catch (err) {
      if (isAuthFailure(err) && this.session.refreshToken) {
        this.session = await angelRefreshToken(this.session);
        this.putKv('session', this.session);
        return await fn(this.session);
      }
      throw err;
    }
  }

  private async ensureMasterLoaded(force = false): Promise<ParsedMasterUniverse> {
    const today = istDateKey();
    if (!force && this.master && this.master.asOfDate === today) {
      return this.master;
    }
    const parsed = await fetchLiveScripMaster();
    this.master = parsed;
    try {
      await this.env.DB.prepare(
        `INSERT INTO scrip_master_cache (cache_key, ist_date, fetched_at, instrument_count, payload_json)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(cache_key) DO UPDATE SET ist_date=excluded.ist_date, fetched_at=excluded.fetched_at,
           instrument_count=excluded.instrument_count, payload_json=excluded.payload_json`
      )
        .bind(
          'NSE_NFO_CORE',
          parsed.asOfDate,
          parsed.fetchedAt,
          parsed.u.NIFTY.opts.length + parsed.u.BANKNIFTY.opts.length,
          JSON.stringify(parsed)
        )
        .run();
    } catch {
      // D1 cache optional
    }
    return parsed;
  }

  private async loadInitialCandlesAndOi(): Promise<void> {
    if (!this.session || !this.master) return;
    const now = Date.now();
    const fromStamp = formatAngelIstStamp(now - 7 * 86400 * 1000);
    const toStamp = formatAngelIstStamp(now);

    for (const k of ['NIFTY', 'BANKNIFTY'] as UnderlyingSymbol[]) {
      const f = this.master.u[k]?.futs?.[0];
      if (!f) continue;
      try {
        const rows = await this.runWithAuth((s) =>
          angelRequest<Array<[string, number, number, number, number, number]>>(ANGEL_EP.candle, {
            method: 'POST',
            apiKey: s.apiKey,
            jwtToken: s.jwtToken,
            body: {
              exchange: 'NFO',
              symboltoken: f.token,
              interval: 'FIVE_MINUTE',
              fromdate: fromStamp,
              todate: toStamp,
            },
          })
        );
        if (Array.isArray(rows)) {
          this.candles[k] = rows
            .map((r) => ({
              t: Date.parse(r[0]),
              o: Number(r[1]),
              h: Number(r[2]),
              l: Number(r[3]),
              c: Number(r[4]),
              v: Number(r[5]) || 0,
            }))
            .filter((c) => Number.isFinite(c.t) && c.c > 0);
        }
      } catch {
        // Ignore single historical failure; quote polling still runs
      }

      try {
        const oiRows = await this.runWithAuth((s) =>
          angelRequest<Array<[string, number]>>(ANGEL_EP.oi, {
            method: 'POST',
            apiKey: s.apiKey,
            jwtToken: s.jwtToken,
            body: {
              exchange: 'NFO',
              symboltoken: f.token,
              interval: 'FIVE_MINUTE',
              fromdate: formatAngelIstStamp(now - 4 * 86400 * 1000),
              todate: toStamp,
            },
          })
        );
        if (Array.isArray(oiRows)) {
          this.oiHist[k] = oiRows
            .map((r) => ({ t: Date.parse(r[0]), oi: Number(r[1]) }))
            .filter((x) => Number.isFinite(x.t) && Number.isFinite(x.oi));
        }
      } catch {
        // Optional OI history
      }
    }
    this.putKv('candles', this.candles);
  }

  private async loadInitialStraddleHistory(): Promise<void> {
    if (!this.session || !this.master) return;
    const master: ParsedMasterUniverse = this.master;
    const now = Date.now();
    const fromStamp = formatAngelIstStamp(now - 3 * 86400 * 1000);
    const toStamp = formatAngelIstStamp(now);

    for (const k of ['NIFTY', 'BANKNIFTY'] as UnderlyingSymbol[]) {
      const u = master.u[k];
      if (!u || !u.exps.length) continue;
      const exp = u.exps[Math.min(this.cfg.expIdx, u.exps.length - 1)];
      const spot = spotOf(master, this.quotes, k, this.cfg.expIdx);
      if (!spot) continue;
      const atm = Math.round(spot / u.step) * u.step;
      const key = `${k}|${exp}|${atm}`;
      if ((this.straddleSeries[key]?.length ?? 0) >= 8) continue;

      const ceLeg = u.opts.find((o) => o.expMs === exp && o.k === atm && o.type === 'CE');
      const peLeg = u.opts.find((o) => o.expMs === exp && o.k === atm && o.type === 'PE');
      if (!ceLeg || !peLeg) continue;

      try {
        const [ceRows, peRows] = await Promise.all([
          this.runWithAuth((s) =>
            angelRequest<Array<[string, number, number, number, number, number]>>(ANGEL_EP.candle, {
              method: 'POST',
              apiKey: s.apiKey,
              jwtToken: s.jwtToken,
              body: { exchange: 'NFO', symboltoken: ceLeg.token, interval: 'FIVE_MINUTE', fromdate: fromStamp, todate: toStamp },
            })
          ),
          this.runWithAuth((s) =>
            angelRequest<Array<[string, number, number, number, number, number]>>(ANGEL_EP.candle, {
              method: 'POST',
              apiKey: s.apiKey,
              jwtToken: s.jwtToken,
              body: { exchange: 'NFO', symboltoken: peLeg.token, interval: 'FIVE_MINUTE', fromdate: fromStamp, todate: toStamp },
            })
          ),
        ]);
        if (!Array.isArray(ceRows) || !Array.isArray(peRows)) continue;

        const peMap = new Map<number, [number, number, number, number, number]>();
        for (const r of peRows) {
          const t = Date.parse(r[0]);
          if (Number.isFinite(t)) peMap.set(t, [Number(r[1]), Number(r[2]), Number(r[3]), Number(r[4]), Number(r[5]) || 1]);
        }

        const latestCeDate = ceRows.length ? istDateKey(Date.parse(ceRows[ceRows.length - 1][0])) : '';
        let pv = 0;
        let wSum = 0;
        const bars: Array<{ t: number; o: number; h: number; l: number; c: number; vw: number; w: number; cvTotal: number }> = [];
        for (const r of ceRows) {
          const t = Date.parse(r[0]);
          if (!Number.isFinite(t) || (latestCeDate && istDateKey(t) !== latestCeDate)) continue;
          const p = peMap.get(t);
          if (!p) continue;
          const o = Number(r[1]) + p[0];
          const c = Number(r[4]) + p[3];
          const h = Math.max(o, c, Number(r[2]) + p[1]);
          const l = Math.min(o, c, Number(r[3]) + p[2]);
          const v = Math.max(1, (Number(r[5]) || 0) + p[4]);
          pv += c * v;
          wSum += v;
          bars.push({ t, o, h, l, c, vw: wSum > 0 ? pv / wSum : c, w: v, cvTotal: v });
        }
        if (bars.length) {
          this.straddleSeries[key] = bars.slice(-120);
        }
      } catch {
        // Ignore optional historical straddle fetch error
      }
    }
    this.putKv('straddleSeries', this.straddleSeries);
  }

  private getSubscriptionCenterKey(): string {
    if (!this.master) return '';
    const nAtm = spotOf(this.master, this.quotes, 'NIFTY', this.cfg.expIdx);
    const bAtm = spotOf(this.master, this.quotes, 'BANKNIFTY', this.cfg.expIdx);
    const na = nAtm != null ? Math.round(nAtm / this.master.u.NIFTY.step) * this.master.u.NIFTY.step : 0;
    const ba = bAtm != null ? Math.round(bAtm / this.master.u.BANKNIFTY.step) * this.master.u.BANKNIFTY.step : 0;
    return `${na}|${ba}|${this.cfg.expIdx}|${this.cfg.win}`;
  }

  private getCandleFallbackSpots(): Partial<Record<UnderlyingSymbol, number>> {
    const out: Partial<Record<UnderlyingSymbol, number>> = {};
    for (const k of ['NIFTY', 'BANKNIFTY'] as UnderlyingSymbol[]) {
      const cs = this.candles[k];
      if (cs?.length) out[k] = cs[cs.length - 1].c;
    }
    return out;
  }

  private async pollRestQuotes(tokensOverride?: { nseCm?: string[]; nseFo?: string[] }): Promise<number> {
    if (!this.session || !this.master) return 0;
    let totalFetched = 0;

    if (!tokensOverride) {
      // Phase 1: Ensure underlying Spot & Futures are populated FIRST so ATM strike is never guessed!
      const nSpot = spotOf(this.master, this.quotes, 'NIFTY', this.cfg.expIdx);
      const bSpot = spotOf(this.master, this.quotes, 'BANKNIFTY', this.cfg.expIdx);
      if (nSpot == null || bSpot == null) {
        const core = buildCoreSubscriptionTokens(this.master);
        const coreEx: Record<string, string[]> = {};
        if (core.nseCm.length) coreEx.NSE = core.nseCm;
        if (core.nseFo.length) coreEx.NFO = core.nseFo;
        const coreRes = await this.runWithAuth((s) => fetchAngelQuotesFull(s, coreEx)).catch(() => null);
        if (coreRes?.fetched) {
          for (const item of coreRes.fetched) {
            this.ingestQuote(item.symbolToken, item, 'REST FULL');
            totalFetched++;
          }
        }
      }
    }

    const sub = tokensOverride
      ? { nseCm: tokensOverride.nseCm || [], nseFo: tokensOverride.nseFo || [] }
      : buildSubscriptionTokens(
          this.master,
          this.quotes,
          this.cfg.expIdx,
          this.cfg.win,
          this.getCandleFallbackSpots()
        );
    const exchangeTokens: Record<string, string[]> = {};
    if (sub.nseCm.length) exchangeTokens.NSE = sub.nseCm;
    if (sub.nseFo.length) exchangeTokens.NFO = sub.nseFo;

    const res = await this.runWithAuth((s) => fetchAngelQuotesFull(s, exchangeTokens));
    for (const item of res.fetched) {
      this.ingestQuote(item.symbolToken, item, 'REST FULL');
      totalFetched++;
    }
    this.lastPollAt = Date.now();
    this.putKv('quotes', this.quotes);
    this.putKv('oiBase', this.oiBase);
    this.putKv('volAvg', this.volAvg);
    this.putKv('straddleSeries', this.straddleSeries);

    const newKey = this.getSubscriptionCenterKey();
    if (!tokensOverride && this.outboundWs && this.wsStatus === 'open' && newKey && newKey !== this.subscribedCenterKey) {
      this.subscribeOutboundTokens(this.outboundWs);
    }

    return totalFetched;
  }

  /**
   * Opens an outbound WebSocket to Angel One SmartStream V2 directly from Cloudflare Durable Object
   * using mandatory HTTP headers (which browsers cannot attach!).
   */
  private async connectOutboundSmartStream(): Promise<boolean> {
    if (!this.session || !this.session.feedToken || !this.master) return false;
    if (this.outboundWs && (this.wsStatus === 'open' || this.wsStatus === 'connecting')) return true;

    this.closeOutboundSmartStream();
    this.wsStatus = 'connecting';

    try {
      const resp = await fetch('https://smartapisocket.angelone.in/smart-stream', {
        headers: {
          Upgrade: 'websocket',
          Authorization: this.session.jwtToken,
          'x-api-key': this.session.apiKey,
          'x-client-code': this.session.clientCode,
          'x-feed-token': this.session.feedToken,
        },
      });
      const ws = (resp as Response & { webSocket?: WebSocket }).webSocket;
      if (!ws) {
        this.wsStatus = 'error';
        return false;
      }
      ws.accept();
      this.outboundWs = ws;
      this.wsStatus = 'open';
      this.wsLastMsgAt = Date.now();

      ws.addEventListener('message', (ev) => {
        this.wsLastMsgAt = Date.now();
        if (typeof ev.data === 'string') return;
        if (ev.data instanceof ArrayBuffer) {
          const parsed = parseSmartStreamPacket(ev.data);
          if (parsed) {
            this.ingestQuote(
              parsed.token,
              {
                ltp: parsed.ltp,
                open: parsed.open,
                high: parsed.high,
                low: parsed.low,
                close: parsed.close,
                vol: parsed.vol,
                atp: parsed.atp,
                oi: parsed.oi,
                bid: parsed.bid,
                ask: parsed.ask,
                tbq: parsed.tbq,
                tsq: parsed.tsq,
              },
              'WS SNAP'
            );
          }
        }
      });

      ws.addEventListener('close', () => {
        this.wsStatus = 'closed';
        this.outboundWs = null;
        this.broadcastToClients({ type: 'status', wsStatus: 'closed' });
      });

      ws.addEventListener('error', () => {
        this.wsStatus = 'error';
        this.outboundWs = null;
      });

      this.subscribeOutboundTokens(ws);
      this.broadcastToClients({ type: 'status', wsStatus: 'open' });
      return true;
    } catch {
      this.wsStatus = 'error';
      this.outboundWs = null;
      return false;
    }
  }

  private subscribeOutboundTokens(ws: WebSocket): void {
    const sub = buildSubscriptionTokens(
      this.master,
      this.quotes,
      this.cfg.expIdx,
      this.cfg.win,
      this.getCandleFallbackSpots()
    );
    this.subscribedCenterKey = this.getSubscriptionCenterKey();
    const tokenList: Array<{ exchangeType: number; tokens: string[] }> = [];
    if (sub.nseCm.length) tokenList.push({ exchangeType: 1, tokens: sub.nseCm });
    for (let i = 0; i < sub.nseFo.length; i += 100) {
      tokenList.push({ exchangeType: 2, tokens: sub.nseFo.slice(i, i + 100) });
    }
    if (tokenList.length) {
      ws.send(
        JSON.stringify({
          correlationID: 'gg_sub',
          action: 1,
          params: { mode: 3, tokenList },
        })
      );
    }
  }

  private closeOutboundSmartStream(): void {
    if (this.outboundWs) {
      try {
        this.outboundWs.close(1000, 'closing');
      } catch {
        // ignore
      }
      this.outboundWs = null;
    }
    this.wsStatus = 'closed';
  }

  private evaluateUnderlying(k: UnderlyingSymbol, model?: AiModelState) {
    const evCfg = this.evalConfig();
    return evaluateFullUnderlying({
      k,
      master: this.master,
      quotes: this.quotes,
      volAvg: this.volAvg,
      candles: this.candles[k] || [],
      oiHist: this.oiHist[k] || [],
      straddleVwap: this.getStraddleVwap(k),
      momHist: this.momHist[k] || [],
      connected: !!this.session,
      cfg: evCfg,
      skillProbFn: model
        ? (l1, exp, mom, cons, side) => {
            const vec = buildFeatureVector(l1, exp, mom, cons, side);
            return predictWinProbability(model, vec);
          }
        : undefined,
    });
  }

  /**
   * Executes a REAL BUY_CE or BUY_PE entry order through Angel One SmartAPI.
   * Enforces: Master Arm ON + <= 10 trades/day + Daily Max Loss + Margin check + Market Hours.
   */
  private async executeBuyOptionOrder(params: {
    plan: TradePlan;
    triggerSource: 'AUTO_ARMED' | 'MANUAL_CLICK';
    model: AiModelState;
    stateVec: number[];
    skipMarketHourCheck?: boolean;
  }): Promise<{ ok: boolean; order?: unknown; error?: string }> {
    const { plan, triggerSource, model, stateVec } = params;
    const istDate = istDateKey();

    if (!this.session) return { ok: false, error: 'Angel One session not connected' };
    if (!this.cfg.armed) {
      return { ok: false, error: 'Live Trading is DISARMED. Arm the master switch first.' };
    }
    if (!plan.ok) return { ok: false, error: plan.reason || 'Invalid trade plan' };

    const phase = getNseMarketPhase();
    if (!params.skipMarketHourCheck && !phase.canEnterNewTrade) {
      return {
        ok: false,
        error: `Entry blocked outside active trading window (${phase.label} — entries allowed 09:20–15:05 IST).`,
      };
    }

    const daily = await this.getDailyCounter(istDate);
    const cap = Math.min(HARD_DAILY_TRADE_CAP, this.cfg.maxTradesPerDay);
    if (daily.tradeCount >= cap) {
      return {
        ok: false,
        error: `Daily hard limit reached (${daily.tradeCount}/${cap} trades today).`,
      };
    }

    if (daily.realizedPnl <= -Math.abs(this.cfg.maxDailyLoss)) {
      this.cfg.armed = false;
      this.cfg.autoExecute = false;
      this.putKv('cfg', this.cfg);
      return {
        ok: false,
        error: `Daily max loss circuit breaker hit (P&L ₹${Math.round(daily.realizedPnl)}). Trading auto-disarmed.`,
      };
    }

    const active = this.getActiveTrades();
    if (active.some((t) => t.underlying === plan.underlying)) {
      return { ok: false, error: `Active position already open on ${plan.underlying}` };
    }

    // Check Angel One RMS available margin
    const rms = await this.runWithAuth((s) =>
      angelRequest<{ availablecash?: string; net?: string }>(ANGEL_EP.rms, {
        method: 'GET',
        apiKey: s.apiKey,
        jwtToken: s.jwtToken,
      })
    );
    const availCash = parseFloat(rms?.availablecash || rms?.net || '0');
    const requiredPremium = plan.entry * plan.quantity * 1.03;
    if (Number.isFinite(availCash) && availCash > 0 && availCash < requiredPremium) {
      return {
        ok: false,
        error: `Insufficient margin: need ₹${Math.round(requiredPremium)}, available ₹${Math.round(availCash)}`,
      };
    }

    const limitPrice = roundTick(plan.entry * 1.005, 0.05);
    const orderPayload: PlaceOrderParams = {
      variety: 'NORMAL',
      tradingsymbol: plan.symbol,
      symboltoken: plan.token,
      transactiontype: 'BUY',
      exchange: 'NFO',
      ordertype: this.cfg.orderType,
      producttype: this.cfg.productType,
      duration: 'DAY',
      price: this.cfg.orderType === 'MARKET' ? '0' : limitPrice.toFixed(2),
      squareoff: '0',
      stoploss: '0',
      quantity: String(plan.quantity),
    };

    const orderRes = await this.runWithAuth((s) =>
      angelRequest<{ orderid?: string; uniqueorderid?: string; script?: string }>(ANGEL_EP.placeOrder, {
        method: 'POST',
        apiKey: s.apiKey,
        jwtToken: s.jwtToken,
        body: orderPayload,
      })
    );

    const id = crypto.randomUUID();
    const now = Date.now();
    const brokerOrderId = orderRes?.orderid || '';
    const uniqueOrderId = orderRes?.uniqueorderid || '';

    const activeTrade: ActiveTradeRecord = {
      id,
      istDate,
      createdAt: now,
      underlying: plan.underlying,
      tradingsymbol: plan.symbol,
      symboltoken: plan.token,
      side: plan.side,
      quantity: plan.quantity,
      lots: plan.lots,
      lotSize: plan.lotSize,
      productType: this.cfg.productType,
      strategy: plan.strategy,
      entryPrice: plan.entry,
      livePrice: plan.entry,
      slPrice: plan.sl,
      initialSl: plan.sl,
      t1Price: plan.t1,
      t2Price: plan.t2,
      trailingSl: plan.sl,
      t1Hit: false,
      brokerOrderId,
      uniqueOrderId,
      score: plan.score,
      aiProb: plan.skillProb,
      stateVec,
      reasons: plan.reasons,
      status: 'ACTIVE',
    };

    this.upsertActiveTrade(activeTrade);
    this.lastEntryAt[plan.underlying] = now;
    await this.incrementDailyEntryCount(istDate);

    try {
      await this.env.DB.prepare(
        `INSERT INTO live_orders (
          id, ist_date, created_at, updated_at, underlying, tradingsymbol, symboltoken,
          side, transaction_type, quantity, lots, lot_size, order_type, product_type,
          trigger_source, strategy, requested_price, fill_price, sl_price, t1_price,
          t2_price, trailing_sl, broker_order_id, unique_order_id, broker_status,
          status, score, ai_prob, state_vec_json, reasons_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
        .bind(
          id,
          istDate,
          now,
          now,
          plan.underlying,
          plan.symbol,
          plan.token,
          plan.side,
          'BUY',
          plan.quantity,
          plan.lots,
          plan.lotSize,
          this.cfg.orderType,
          this.cfg.productType,
          triggerSource,
          plan.strategy,
          limitPrice,
          plan.entry,
          plan.sl,
          plan.t1,
          plan.t2,
          plan.sl,
          brokerOrderId,
          uniqueOrderId,
          'PLACED',
          'ACTIVE',
          plan.score,
          plan.skillProb,
          JSON.stringify(stateVec),
          JSON.stringify(plan.reasons)
        )
        .run();
    } catch {
      // D1 log optional
    }

    this.broadcastToClients({ type: 'trade_opened', trade: activeTrade });
    return { ok: true, order: activeTrade };
  }

  private async closeLivePosition(
    trade: ActiveTradeRecord,
    exitPrice: number,
    closeStatus: 'TARGET' | 'SL' | 'EXIT',
    triggerSource: 'SL_EXIT' | 'TARGET_EXIT' | 'EOD_SQUAREOFF' | 'KILL_SWITCH' | 'MANUAL_CLICK'
  ): Promise<{ ok: boolean; error?: string }> {
    if (!this.session) return { ok: false, error: 'Session disconnected' };

    const sellRes = await this.runWithAuth((s) =>
      angelRequest<{ orderid?: string; uniqueorderid?: string }>(ANGEL_EP.placeOrder, {
        method: 'POST',
        apiKey: s.apiKey,
        jwtToken: s.jwtToken,
        body: {
          variety: 'NORMAL',
          tradingsymbol: trade.tradingsymbol,
          symboltoken: trade.symboltoken,
          transactiontype: 'SELL',
          exchange: 'NFO',
          ordertype: 'MARKET',
          producttype: trade.productType,
          duration: 'DAY',
          price: '0',
          squareoff: '0',
          stoploss: '0',
          quantity: String(trade.quantity),
        } satisfies PlaceOrderParams,
      })
    );

    const now = Date.now();
    const pnl = Math.round((exitPrice - trade.entryPrice) * trade.quantity);
    const riskTotal = Math.max(1, (trade.entryPrice - trade.initialSl) * trade.quantity);
    const rMult = +(pnl / riskTotal).toFixed(2);

    this.removeActiveTrade(trade.id);
    await this.recordClosedTradeOutcome(trade.istDate, pnl, pnl > 0);

    try {
      await this.env.DB.prepare(
        `UPDATE live_orders SET updated_at=?, status=?, exit_price=?, exit_order_id=?, pnl=?, r_multiple=?, broker_status=? WHERE id=?`
      )
        .bind(now, closeStatus, exitPrice, sellRes?.orderid || '', pnl, rMult, 'EXITED', trade.id)
        .run();
    } catch {
      // ignore
    }

    // Feed real closed trade back into Self-Learning AI
    const model = await this.loadOrCreateAiModel();
    applyOnlineUpdate(
      model,
      {
        st: trade.stateVec,
        y: rMult > 0 ? 1 : 0,
        R: clamp(rMult, -3, 4),
        at: now,
        k: trade.underlying,
        side: trade.side,
        source: 'TRADE',
        strategy: trade.strategy,
      },
      1.0
    );
    if (model.totalSamples % 5 === 0) runPurgedWalkForwardCv(model);
    if (model.totalSamples % 3 === 0) {
      const lesson = distillDailyLesson(model, trade.istDate, trade.underlying);
      if (lesson) {
        try {
          await this.env.DB.prepare(
            `INSERT INTO daily_lessons (id, ist_date, created_at, underlying, source, title, summary, win_rate, expectancy_r, sample_count)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
            .bind(
              crypto.randomUUID(),
              trade.istDate,
              now,
              trade.underlying,
              'TRADE_OUTCOME',
              lesson.title,
              lesson.summary,
              lesson.winRate,
              lesson.expectancyR,
              lesson.sampleCount
            )
            .run();
        } catch {
          // ignore
        }
      }
    }
    await this.saveAiModel(model);

    this.broadcastToClients({
      type: 'trade_closed',
      id: trade.id,
      status: closeStatus,
      exitPrice,
      pnl,
      rMult,
      triggerSource,
    });
    return { ok: true };
  }

  /**
   * Monitors active trades for SL, T1 Breakeven + Trailing SL, T2 Target, Time Stop, and 15:15 Square-Off.
   */
  private async monitorOpenPositions(): Promise<void> {
    const active = this.getActiveTrades();
    if (!active.length || !this.session) return;
    const phase = getNseMarketPhase();
    const now = Date.now();

    for (const trade of active) {
      const q = this.quotes[trade.symboltoken];
      const livePx = q?.ltp ?? trade.livePrice;
      trade.livePrice = livePx;

      if (phase.mustSquareOffIntraday) {
        await this.closeLivePosition(trade, livePx, 'EXIT', 'EOD_SQUAREOFF');
        continue;
      }

      if (livePx <= trade.slPrice) {
        await this.closeLivePosition(trade, livePx, 'SL', 'SL_EXIT');
        continue;
      }

      if (livePx >= trade.t2Price) {
        await this.closeLivePosition(trade, livePx, 'TARGET', 'TARGET_EXIT');
        continue;
      }

      if (!trade.t1Hit && livePx >= trade.t1Price) {
        trade.t1Hit = true;
        trade.status = 'T1';
        trade.slPrice = roundTick(trade.entryPrice + 0.5, 0.05); // move SL to breakeven+costs
        trade.trailingSl = trade.slPrice;
        this.upsertActiveTrade(trade);
        continue;
      }

      if (trade.t1Hit) {
        const riskPts = Math.max(1, trade.entryPrice - trade.initialSl);
        const trail = roundTick(livePx - riskPts * 0.65, 0.05);
        if (trail > trade.slPrice) {
          trade.slPrice = trail;
          trade.trailingSl = trail;
          this.upsertActiveTrade(trade);
        }
      } else if (now - trade.createdAt > 45 * 60_000 && livePx < trade.entryPrice + (trade.entryPrice - trade.initialSl) * 0.4) {
        await this.closeLivePosition(trade, livePx, 'EXIT', 'TARGET_EXIT');
      }
    }
  }

  /**
   * Scans NIFTY first, then BANKNIFTY (if enabled) when Master Arm + AutoExecute are ON.
   */
  private async runAutoTradeScan(model: AiModelState): Promise<void> {
    if (!this.cfg.armed || !this.cfg.autoExecute || !this.session || !this.master) return;
    const phase = getNseMarketPhase();
    if (!phase.canEnterNewTrade) return;

    const istDate = istDateKey();
    const daily = await this.getDailyCounter(istDate);
    const cap = Math.min(HARD_DAILY_TRADE_CAP, this.cfg.maxTradesPerDay);
    if (daily.tradeCount >= cap) return;
    if (daily.realizedPnl <= -Math.abs(this.cfg.maxDailyLoss)) return;

    const priority: UnderlyingSymbol[] =
      this.cfg.focusMode === 'NIFTY_ONLY'
        ? ['NIFTY']
        : this.cfg.focusMode === 'BANKNIFTY_ONLY'
        ? ['BANKNIFTY']
        : ['NIFTY', 'BANKNIFTY']; // First focus: NIFTY!

    const active = this.getActiveTrades();
    const now = Date.now();

    for (const k of priority) {
      if (active.some((t) => t.underlying === k)) continue;
      if (now - (this.lastEntryAt[k] || 0) < this.cfg.cooldownSec * 1000) continue;

      const evalRes = this.evaluateUnderlying(k, model);
      if (!evalRes.l1.gate.ok || !evalRes.exp.ok) continue;

      // Pick best firing playbook plan, or consensus plan
      const fired = evalRes.strats
        .filter((s) => s.state === 'FIRE' && s.plan?.ok)
        .sort((a, b) => b.score - a.score);

      const candidatePlan =
        fired[0]?.plan ||
        (evalRes.cons.side
          ? buildOptionBuyPlan(k, evalRes.l1, evalRes.exp, evalRes.mom, evalRes.cons, this.evalConfig().strategyCfg, {
              skillProb: predictWinProbability(
                model,
                buildFeatureVector(evalRes.l1, evalRes.exp, evalRes.mom, evalRes.cons, evalRes.cons.side)
              ),
              consecLoss: model.consecLoss,
            })
          : null);

      if (!candidatePlan || !candidatePlan.ok) continue;
      if (candidatePlan.score < this.cfg.minConf) continue;

      const stateVec = buildFeatureVector(evalRes.l1, evalRes.exp, evalRes.mom, evalRes.cons, candidatePlan.side);
      const aiProb = predictWinProbability(model, stateVec);
      if (model.cvReady && aiProb < this.cfg.minAiProb) continue;

      await this.executeBuyOptionOrder({
        plan: candidatePlan,
        triggerSource: 'AUTO_ARMED',
        model,
        stateVec,
      });

      // NIFTY-first: break after placing 1 entry per scan cycle
      break;
    }
  }

  /**
   * Self-learning live market loop:
   * 1. Records live feature observations every 5 minutes during NSE session.
   * 2. Evaluates matured 15-minute observations using REAL live spot & option moves,
   *    teaching the AI daily directly from live market behavior.
   */
  public async runLiveLearningStep(): Promise<{ observed: number; evaluated: number }> {
    if (!this.session || !this.master) return { observed: 0, evaluated: 0 };
    const phase = getNseMarketPhase();
    const now = Date.now();
    const istDate = istDateKey(now);
    const model = await this.loadOrCreateAiModel();

    let observed = 0;
    let evaluated = 0;

    if (phase.open && now - this.lastAiSampleAt >= 5 * 60_000) {
      this.lastAiSampleAt = now;
      for (const k of ['NIFTY', 'BANKNIFTY'] as UnderlyingSymbol[]) {
        const res = this.evaluateUnderlying(k, model);
        if (!res.l1.gate.ok || !res.exp.ok || !(res.exp.spot > 0)) continue;
        const side: OptionBuySide = res.cons.side || (res.mom.score >= 50 ? 'BUY_CE' : 'BUY_PE');
        const vec = buildFeatureVector(res.l1, res.exp, res.mom, res.cons, side, now);
        const atmRow = res.l1.rows.find((r) => r.k === res.l1.atm);

        try {
          await this.env.DB.prepare(
            `INSERT INTO market_observations (
              id, ist_date, observed_at, underlying, spot, futures, atm_strike,
              ce_ltp, pe_ltp, net_gex_cr, net_dex_cr, gamma_flip, momentum_score,
              regime, candidate_side, state_vec_json, horizon_min, evaluated
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 15, 0)`
          )
            .bind(
              crypto.randomUUID(),
              istDate,
              now,
              k,
              res.exp.spot,
              res.l1.px || res.exp.spot,
              res.l1.atm || Math.round(res.exp.spot),
              atmRow?.ce?.ltp ?? null,
              atmRow?.pe?.ltp ?? null,
              +(res.exp.netGex / 1e7).toFixed(3),
              +(res.exp.netDex / 1e7).toFixed(3),
              res.exp.flip,
              res.mom.score,
              res.l1.regime,
              side,
              JSON.stringify(vec)
            )
            .run();
          observed++;
        } catch {
          // ignore
        }
      }
    }

    // Evaluate matured 15-minute observations using REAL current spot price
    try {
      const due = await this.env.DB.prepare(
        `SELECT * FROM market_observations WHERE evaluated = 0 AND observed_at <= ? ORDER BY observed_at ASC LIMIT 20`
      )
        .bind(now - 15 * 60_000)
        .all<{
          id: string;
          ist_date: string;
          underlying: UnderlyingSymbol;
          spot: number;
          candidate_side: OptionBuySide;
          state_vec_json: string;
        }>();

      for (const obs of due.results || []) {
        const u = this.master.u[obs.underlying];
        const curSpot = u ? this.quotes[u.indexToken]?.ltp : null;
        if (!(curSpot != null && curSpot > 0)) continue;

        const dir = obs.candidate_side === 'BUY_CE' ? 1 : -1;
        const pctMove = ((curSpot - obs.spot) / obs.spot) * 100 * dir;
        // Option buyer hurdle: needs > 0.08% directional index move over 15m to overcome spread + theta
        const rEst = clamp((pctMove - 0.08) / 0.16, -1.5, 2.5);
        const win = rEst > 0 ? 1 : 0;

        await this.env.DB.prepare(
          `UPDATE market_observations SET evaluated = 1, spot_after = ?, option_return_r = ?, label_win = ?, evaluated_at = ? WHERE id = ?`
        )
          .bind(curSpot, +rEst.toFixed(3), win, now, obs.id)
          .run();

        const vec = JSON.parse(obs.state_vec_json) as number[];
        applyOnlineUpdate(
          model,
          {
            st: vec,
            y: win,
            R: rEst,
            at: now,
            k: obs.underlying,
            side: obs.candidate_side,
            source: 'LIVE_MARKET',
            strategy: 'LIVE_15M_HORIZON',
          },
          0.55
        );
        evaluated++;
      }

      if (evaluated > 0) {
        if (model.totalSamples >= 12) runPurgedWalkForwardCv(model);
        if (model.marketSamples % 6 === 0) {
          const lesson = distillDailyLesson(model, istDate, 'NIFTY');
          if (lesson) {
            await this.env.DB.prepare(
              `INSERT INTO daily_lessons (id, ist_date, created_at, underlying, source, title, summary, win_rate, expectancy_r, sample_count)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
            )
              .bind(
                crypto.randomUUID(),
                istDate,
                now,
                'NIFTY',
                'LIVE_MARKET',
                lesson.title,
                lesson.summary,
                lesson.winRate,
                lesson.expectancyR,
                lesson.sampleCount
              )
              .run();
          }
        }
        await this.saveAiModel(model);
      }
    } catch {
      // ignore if D1 unmigrated
    }

    // Periodically auto-capture D1 chain snapshots & bootstrap real historical candles if sample count is low
    if (model.totalSamples < 16) {
      const boot = await this.bootstrapAiFromCandles(model);
      evaluated += boot.added;
    }
    if (now - this.lastSnapshotAt >= 5 * 60_000) {
      await this.captureSnapshotsInternal();
    }

    return { observed, evaluated };
  }

  private async bootstrapAiFromCandles(model: AiModelState): Promise<{ added: number; wins: number }> {
    if (!this.session) return { added: 0, wins: 0 };
    let totalAdded = 0;
    let totalWins = 0;
    for (const k of ['NIFTY', 'BANKNIFTY'] as UnderlyingSymbol[]) {
      const cs = this.candles[k] || [];
      if (cs.length >= 30) {
        const res = bootstrapModelFromRealCandles(model, k, cs, 50);
        totalAdded += res.added;
        totalWins += res.wins;
      }
    }
    if (totalAdded > 0) {
      const lesson = distillDailyLesson(model, istDateKey(), 'NIFTY');
      if (lesson) {
        try {
          await this.env.DB.prepare(
            `INSERT INTO daily_lessons (id, ist_date, created_at, underlying, source, title, summary, win_rate, expectancy_r, sample_count)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
            .bind(
              crypto.randomUUID(),
              istDateKey(),
              Date.now(),
              'NIFTY',
              'HIST_WALK_FORWARD',
              lesson.title,
              lesson.summary,
              lesson.winRate,
              lesson.expectancyR,
              lesson.sampleCount
            )
            .run();
        } catch {
          // ignore
        }
      }
      await this.saveAiModel(model);
    }
    return { added: totalAdded, wins: totalWins };
  }

  private async captureSnapshotsInternal(): Promise<number> {
    if (!this.master) return 0;
    const now = Date.now();
    const istDate = istDateKey(now);
    let captured = 0;
    for (const k of ['NIFTY', 'BANKNIFTY'] as UnderlyingSymbol[]) {
      const res = this.evaluateUnderlying(k);
      if (!res.exp.ok) continue;
      try {
        await this.env.DB.prepare(
          `INSERT INTO chain_snapshots (
            id, ist_date, captured_at, underlying, spot, futures, contracts, coverage,
            net_gex_cr, net_dex_cr, gamma_flip, call_wall, put_wall, max_pain, momentum_score, regime, payload_json
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
          .bind(
            crypto.randomUUID(),
            istDate,
            now,
            k,
            res.exp.spot,
            res.l1.px,
            res.exp.n,
            res.l1.gate.coverage,
            +(res.exp.netGex / 1e7).toFixed(3),
            +(res.exp.netDex / 1e7).toFixed(3),
            res.exp.flip,
            res.exp.callWall,
            res.exp.putWall,
            res.exp.maxPain,
            res.mom.ok ? res.mom.score : null,
            res.exp.regime,
            JSON.stringify(
              res.exp.rows.map((r) => ({
                k: r.k,
                gex: r.gex,
                dex: r.dex,
                oiC: r.oiC,
                oiP: r.oiP,
                dC: r.deltaC,
                dP: r.deltaP,
                gC: r.gC,
                gP: r.gP,
                vegaC: r.vegaC,
                vegaP: r.vegaP,
                thetaC: r.thetaC,
                thetaP: r.thetaP,
              }))
            )
          )
          .run();
        captured++;
      } catch {
        // ignore
      }
    }
    if (captured > 0) this.lastSnapshotAt = now;
    return captured;
  }

  public async alarm(): Promise<void> {
    await this.ensureHydrated();
    if (!this.session) return;

    const phase = getNseMarketPhase();
    const now = Date.now();

    if (this.cfg.transport === 'ws' && this.outboundWs && this.wsStatus === 'open') {
      try {
        this.outboundWs.send('ping');
      } catch {
        this.closeOutboundSmartStream();
      }
    } else if (this.cfg.transport === 'rest' || this.wsStatus !== 'open') {
      try {
        await this.pollRestQuotes();
      } catch {
        // will retry on next alarm
      }
    }

    await this.monitorOpenPositions();
    const model = await this.loadOrCreateAiModel();
    await this.runAutoTradeScan(model);
    if (now - this.lastAiSampleAt >= 5 * 60_000) {
      await this.runLiveLearningStep();
    }

    // Keep polling/heartbeat active while session & connected clients or armed trading exist
    const hasClients = this.ctx.getWebSockets().length > 0;
    if (this.session && (hasClients || this.cfg.armed || phase.open)) {
      await this.ctx.storage.setAlarm(Date.now() + (this.cfg.armed ? 3000 : 5000));
    }
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (typeof message === 'string' && message === 'ping') {
      ws.send('pong');
    }
  }

  async webSocketClose(): Promise<void> {
    // Hibernation cleanup handled automatically
  }

  async fetch(request: Request): Promise<Response> {
    await this.ensureHydrated();
    const url = new URL(request.url);
    const path = url.pathname;

    // WebSocket upgrade for browser clients
    if (path === '/api/ws') {
      if (request.headers.get('Upgrade') !== 'websocket') {
        return new Response('Expected Upgrade: websocket', { status: 426 });
      }
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      this.ctx.acceptWebSocket(server);
      server.send(
        JSON.stringify({
          type: 'welcome',
          connected: !!this.session,
          wsStatus: this.wsStatus,
          armed: this.cfg.armed,
          quotesCount: Object.keys(this.quotes).length,
        })
      );
      if (this.session) {
        await this.ctx.storage.setAlarm(Date.now() + 1000);
      }
      return new Response(null, { status: 101, webSocket: client });
    }

    if (path === '/api/health') {
      return Response.json({
        ok: true,
        service: 'gamma-grid-pro-cloudflare',
        connected: !!this.session,
        clientCode: this.session?.clientCode ?? null,
        wsStatus: this.wsStatus,
        armed: this.cfg.armed,
        quotesCached: Object.keys(this.quotes).length,
        marketPhase: getNseMarketPhase(),
      });
    }

    if (path === '/api/auth/login' && request.method === 'POST') {
      const body = (await request.json()) as {
        apiKey?: string;
        clientCode?: string;
        pin?: string;
        totpSecret?: string;
        totpCode?: string;
      };
      const apiKey = (body.apiKey || this.env.ANGEL_API_KEY || '').trim();
      const clientCode = (body.clientCode || this.env.ANGEL_CLIENT_CODE || '').trim();
      const pin = (body.pin || this.env.ANGEL_PIN || '').trim();
      const totpSecret = (body.totpSecret || this.env.ANGEL_TOTP_SECRET || '').trim();
      const totpCode = (body.totpCode || '').trim();

      if (!apiKey || !clientCode || !pin) {
        return Response.json(
          { ok: false, error: 'API Key, Client Code, and PIN are required.' },
          { status: 400 }
        );
      }

      const clientIp = request.headers.get('CF-Connecting-IP') || '127.0.0.1';
      try {
        const sess = await angelLogin({ apiKey, clientCode, pin, totpSecret, totpCode }, clientIp);
        this.session = sess;
        this.putKv('session', sess);

        try {
          this.profile = await angelRequest<Record<string, unknown>>(ANGEL_EP.profile, {
            method: 'GET',
            apiKey: sess.apiKey,
            jwtToken: sess.jwtToken,
            clientIp,
          });
          this.putKv('profile', this.profile);
        } catch {
          this.profile = { clientcode: sess.clientCode };
        }

        const master = await this.ensureMasterLoaded(false);
        await this.loadInitialCandlesAndOi();
        const quoteCount = await this.pollRestQuotes();
        await this.loadInitialStraddleHistory().catch(() => {});
        const aiModel = await this.loadOrCreateAiModel();
        if (aiModel.totalSamples < 16) {
          await this.bootstrapAiFromCandles(aiModel).catch(() => {});
        }
        await this.captureSnapshotsInternal().catch(() => {});

        let wsConnected = false;
        if (this.cfg.transport === 'ws') {
          wsConnected = await this.connectOutboundSmartStream();
        }
        await this.ctx.storage.setAlarm(Date.now() + 3000);

        return Response.json({
          ok: true,
          clientCode: sess.clientCode,
          profile: this.profile,
          wsConnected,
          quoteCount,
          masterAsOf: master.asOfDate,
          niftyOpts: master.u.NIFTY.opts.length,
          bankniftyOpts: master.u.BANKNIFTY.opts.length,
        });
      } catch (err) {
        return Response.json(
          { ok: false, error: err instanceof Error ? err.message : 'Angel One login failed' },
          { status: 401 }
        );
      }
    }

    if (path === '/api/auth/logout' && request.method === 'POST') {
      this.closeOutboundSmartStream();
      this.cfg.armed = false;
      this.cfg.autoExecute = false;
      this.putKv('cfg', this.cfg);
      if (this.session) {
        try {
          await angelRequest(ANGEL_EP.logout, {
            method: 'POST',
            apiKey: this.session.apiKey,
            jwtToken: this.session.jwtToken,
            body: { clientcode: this.session.clientCode },
          });
        } catch {
          // ignore
        }
      }
      this.session = null;
      this.profile = null;
      this.deleteKv('session');
      this.deleteKv('profile');
      return Response.json({ ok: true });
    }

    if (path === '/api/master') {
      const force = url.searchParams.get('force') === '1';
      const master = await this.ensureMasterLoaded(force);
      return Response.json({ ok: true, master });
    }

    if (path === '/api/desk/state') {
      const model = await this.loadOrCreateAiModel();
      const istDate = istDateKey();
      const daily = await this.getDailyCounter(istDate);
      const nifty = this.master ? this.evaluateUnderlying('NIFTY', model) : null;
      const banknifty = this.master ? this.evaluateUnderlying('BANKNIFTY', model) : null;
      return Response.json({
        ok: true,
        connected: !!this.session,
        clientCode: this.session?.clientCode ?? null,
        profile: this.profile,
        wsStatus: this.wsStatus,
        lastPollAt: this.lastPollAt,
        marketPhase: getNseMarketPhase(),
        master: this.master,
        quotes: this.quotes,
        volAvg: this.volAvg,
        candles: this.candles,
        oiHist: this.oiHist,
        straddleSeries: this.straddleSeries,
        cfg: this.cfg,
        daily,
        hardCap: HARD_DAILY_TRADE_CAP,
        activeTrades: this.getActiveTrades(),
        evals: { NIFTY: nifty, BANKNIFTY: banknifty },
        aiModel: model,
      });
    }

    if (path === '/api/market/poll' && request.method === 'POST') {
      if (!this.session) return Response.json({ ok: false, error: 'Not logged in' }, { status: 401 });
      await this.ensureMasterLoaded(false);
      const body = (await request.json().catch(() => ({}))) as { nseCm?: string[]; nseFo?: string[] };
      const count = await this.pollRestQuotes(body.nseCm || body.nseFo ? body : undefined);
      await this.monitorOpenPositions();
      const model = await this.loadOrCreateAiModel();
      await this.runAutoTradeScan(model);
      return Response.json({
        ok: true,
        fetched: count,
        quotes: this.quotes,
        volAvg: this.volAvg,
        straddleSeries: this.straddleSeries,
        activeTrades: this.getActiveTrades(),
      });
    }

    if (path === '/api/market/surface' && request.method === 'POST') {
      if (!this.session) return Response.json({ ok: false, error: 'Not logged in' }, { status: 401 });
      const master = await this.ensureMasterLoaded(false);
      const body = (await request.json().catch(() => ({}))) as { symbol?: UnderlyingSymbol };
      const sym: UnderlyingSymbol = body.symbol === 'BANKNIFTY' ? 'BANKNIFTY' : 'NIFTY';
      const u = master.u[sym];
      const spot = this.quotes[u.indexToken]?.ltp || this.quotes[u.futs[0]?.token]?.ltp;
      if (!spot) return Response.json({ ok: false, error: 'Spot unavailable' }, { status: 400 });

      const atm = Math.round(spot / u.step) * u.step;
      const tokens: string[] = [];
      for (const exp of u.exps.slice(0, 4)) {
        for (const o of u.opts) {
          if (o.expMs === exp && Math.abs(o.k - atm) <= 8 * u.step) {
            tokens.push(o.token);
          }
        }
      }
      const fetched = await this.pollRestQuotes({ nseFo: tokens });
      return Response.json({ ok: true, fetched, quotes: this.quotes });
    }

    if (path === '/api/market/candles' && request.method === 'POST') {
      if (!this.session) return Response.json({ ok: false, error: 'Not logged in' }, { status: 401 });
      const master = await this.ensureMasterLoaded(false);
      const body = (await request.json()) as { symbol?: UnderlyingSymbol; fromdate?: string; todate?: string; interval?: string };
      const sym: UnderlyingSymbol = body.symbol === 'BANKNIFTY' ? 'BANKNIFTY' : 'NIFTY';
      const fut = master.u[sym]?.futs?.[0];
      if (!fut) return Response.json({ ok: false, error: 'Futures contract not found' }, { status: 400 });

      const rows = await this.runWithAuth((s) =>
        angelRequest<Array<[string, number, number, number, number, number]>>(ANGEL_EP.candle, {
          method: 'POST',
          apiKey: s.apiKey,
          jwtToken: s.jwtToken,
          body: {
            exchange: 'NFO',
            symboltoken: fut.token,
            interval: body.interval || 'FIVE_MINUTE',
            fromdate: body.fromdate,
            todate: body.todate,
          },
        })
      );
      const bars = (Array.isArray(rows) ? rows : [])
        .map((r) => ({ t: Date.parse(r[0]), o: Number(r[1]), h: Number(r[2]), l: Number(r[3]), c: Number(r[4]), v: Number(r[5]) || 0 }))
        .filter((b) => Number.isFinite(b.t) && b.c > 0);
      return Response.json({ ok: true, symbol: sym, bars });
    }

    if (path === '/api/trade/config' && request.method === 'POST') {
      const body = (await request.json()) as Partial<LiveTradingConfig>;
      this.cfg = {
        ...this.cfg,
        ...body,
        maxTradesPerDay: Math.max(1, Math.min(HARD_DAILY_TRADE_CAP, Number(body.maxTradesPerDay ?? this.cfg.maxTradesPerDay))),
      };
      this.putKv('cfg', this.cfg);
      if (this.session) {
        if (this.cfg.transport === 'ws' && this.wsStatus !== 'open') {
          await this.connectOutboundSmartStream();
        } else if (this.cfg.transport === 'rest') {
          this.closeOutboundSmartStream();
        }
        await this.ctx.storage.setAlarm(Date.now() + 2000);
      }
      this.broadcastToClients({ type: 'cfg', cfg: this.cfg });
      return Response.json({ ok: true, cfg: this.cfg });
    }

    if (path === '/api/trade/arm' && request.method === 'POST') {
      const body = (await request.json()) as { armed?: boolean; autoExecute?: boolean };
      if (body.armed && !this.session) {
        return Response.json({ ok: false, error: 'Connect Angel One first before arming live trading.' }, { status: 400 });
      }
      this.cfg.armed = !!body.armed;
      if (body.autoExecute !== undefined) this.cfg.autoExecute = this.cfg.armed && !!body.autoExecute;
      if (!this.cfg.armed) this.cfg.autoExecute = false;
      this.putKv('cfg', this.cfg);
      if (this.cfg.armed) {
        await this.ctx.storage.setAlarm(Date.now() + 1500);
      }
      this.broadcastToClients({ type: 'cfg', cfg: this.cfg });
      return Response.json({ ok: true, armed: this.cfg.armed, autoExecute: this.cfg.autoExecute });
    }

    if (path === '/api/trade/kill' && request.method === 'POST') {
      const body = (await request.json().catch(() => ({}))) as { squareOff?: boolean };
      this.cfg.armed = false;
      this.cfg.autoExecute = false;
      this.putKv('cfg', this.cfg);

      const closed: string[] = [];
      const errors: string[] = [];
      if (body.squareOff && this.session) {
        for (const t of this.getActiveTrades()) {
          const px = this.quotes[t.symboltoken]?.ltp ?? t.livePrice;
          const r = await this.closeLivePosition(t, px, 'EXIT', 'KILL_SWITCH');
          if (r.ok) closed.push(t.id);
          else if (r.error) errors.push(r.error);
        }
      }
      this.broadcastToClients({ type: 'cfg', cfg: this.cfg });
      return Response.json({ ok: true, armed: false, closed, errors });
    }

    if (path === '/api/trade/place' && request.method === 'POST') {
      if (!this.session) return Response.json({ ok: false, error: 'Not authenticated' }, { status: 401 });
      const body = (await request.json()) as {
        symbol: UnderlyingSymbol;
        side: OptionBuySide;
        strike?: number;
        strategyName?: string;
      };
      const sym: UnderlyingSymbol = body.symbol === 'BANKNIFTY' ? 'BANKNIFTY' : 'NIFTY';
      const side: OptionBuySide = body.side === 'BUY_PE' ? 'BUY_PE' : 'BUY_CE';
      const model = await this.loadOrCreateAiModel();
      const evalRes = this.evaluateUnderlying(sym, model);
      const plan = buildOptionBuyPlan(sym, evalRes.l1, evalRes.exp, evalRes.mom, evalRes.cons, this.evalConfig().strategyCfg, {
        forceSide: side,
        forceStrike: body.strike,
        strategyName: body.strategyName || 'MANUAL_LIVE',
        skillProb: predictWinProbability(
          model,
          buildFeatureVector(evalRes.l1, evalRes.exp, evalRes.mom, evalRes.cons, side)
        ),
        consecLoss: model.consecLoss,
      });
      if (!plan.ok) return Response.json({ ok: false, error: plan.reason }, { status: 400 });

      const vec = buildFeatureVector(evalRes.l1, evalRes.exp, evalRes.mom, evalRes.cons, side);
      const res = await this.executeBuyOptionOrder({
        plan,
        triggerSource: 'MANUAL_CLICK',
        model,
        stateVec: vec,
      });
      return Response.json(res, { status: res.ok ? 200 : 400 });
    }

    if (path === '/api/trade/exit' && request.method === 'POST') {
      const body = (await request.json()) as { id: string };
      const trade = this.getActiveTrades().find((t) => t.id === body.id);
      if (!trade) return Response.json({ ok: false, error: 'Active trade not found' }, { status: 404 });
      const px = this.quotes[trade.symboltoken]?.ltp ?? trade.livePrice;
      const res = await this.closeLivePosition(trade, px, 'EXIT', 'MANUAL_CLICK');
      return Response.json(res, { status: res.ok ? 200 : 400 });
    }

    if (path === '/api/trade/portfolio') {
      if (!this.session) return Response.json({ ok: false, error: 'Not authenticated' }, { status: 401 });
      const [rms, orders, trades, positions] = await Promise.all([
        this.runWithAuth((s) => angelRequest(ANGEL_EP.rms, { method: 'GET', apiKey: s.apiKey, jwtToken: s.jwtToken })).catch(() => null),
        this.runWithAuth((s) => angelRequest(ANGEL_EP.orderBook, { method: 'GET', apiKey: s.apiKey, jwtToken: s.jwtToken })).catch(() => []),
        this.runWithAuth((s) => angelRequest(ANGEL_EP.tradeBook, { method: 'GET', apiKey: s.apiKey, jwtToken: s.jwtToken })).catch(() => []),
        this.runWithAuth((s) => angelRequest(ANGEL_EP.position, { method: 'GET', apiKey: s.apiKey, jwtToken: s.jwtToken })).catch(() => []),
      ]);
      const daily = await this.getDailyCounter();
      const dbOrders = await this.env.DB.prepare(
        'SELECT * FROM live_orders ORDER BY created_at DESC LIMIT 50'
      )
        .all()
        .then((r) => r.results || [])
        .catch(() => []);
      return Response.json({
        ok: true,
        rms,
        orderBook: Array.isArray(orders) ? orders : [],
        tradeBook: Array.isArray(trades) ? trades : [],
        positions: Array.isArray(positions) ? positions : [],
        daily,
        hardCap: HARD_DAILY_TRADE_CAP,
        cfg: this.cfg,
        activeTrades: this.getActiveTrades(),
        dbOrders,
      });
    }

    if (path === '/api/ai/train' && request.method === 'POST') {
      const step = await this.runLiveLearningStep();
      const model = await this.loadOrCreateAiModel();
      if (model.totalSamples < 24) {
        const boot = await this.bootstrapAiFromCandles(model);
        step.evaluated += boot.added;
      }
      const cv = runPurgedWalkForwardCv(model);
      const lesson = distillDailyLesson(model, istDateKey(), 'NIFTY');
      if (lesson && step.evaluated > 0) {
        try {
          await this.env.DB.prepare(
            `INSERT INTO daily_lessons (id, ist_date, created_at, underlying, source, title, summary, win_rate, expectancy_r, sample_count)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
            .bind(
              crypto.randomUUID(),
              istDateKey(),
              Date.now(),
              'NIFTY',
              'MANUAL_TRAIN',
              lesson.title,
              lesson.summary,
              lesson.winRate,
              lesson.expectancyR,
              lesson.sampleCount
            )
            .run();
        } catch {
          // ignore
        }
      }
      await this.saveAiModel(model);
      return Response.json({ ok: true, step, model, cv });
    }

    if (path === '/api/ai/context') {
      const model = await this.loadOrCreateAiModel();
      const istDate = istDateKey();
      const daily = await this.getDailyCounter(istDate);
      const nifty = this.master ? this.evaluateUnderlying('NIFTY', model) : null;
      const banknifty = this.master ? this.evaluateUnderlying('BANKNIFTY', model) : null;
      const [lessons, observations, snapshots, dbOrders] = await Promise.all([
        this.env.DB.prepare('SELECT * FROM daily_lessons ORDER BY created_at DESC LIMIT 12')
          .all()
          .then((r) => r.results || [])
          .catch(() => []),
        this.env.DB.prepare('SELECT ist_date, underlying, spot, spot_after, candidate_side, momentum_score, option_return_r, evaluated FROM market_observations ORDER BY observed_at DESC LIMIT 25')
          .all()
          .then((r) => r.results || [])
          .catch(() => []),
        this.env.DB.prepare('SELECT ist_date, captured_at, underlying, spot, contracts, coverage, net_gex_cr, net_dex_cr, gamma_flip, call_wall, put_wall, max_pain, momentum_score, regime FROM chain_snapshots ORDER BY captured_at DESC LIMIT 20')
          .all()
          .then((r) => r.results || [])
          .catch(() => []),
        this.env.DB.prepare('SELECT created_at, underlying, tradingsymbol, side, status, pnl, r_multiple, strategy FROM live_orders ORDER BY created_at DESC LIMIT 20')
          .all()
          .then((r) => r.results || [])
          .catch(() => []),
      ]);
      return Response.json({
        ok: true,
        connected: !!this.session,
        clientCode: this.session?.clientCode ?? null,
        wsStatus: this.wsStatus,
        quotesCount: Object.keys(this.quotes).length,
        marketPhase: getNseMarketPhase(),
        cfg: this.cfg,
        daily,
        hardCap: HARD_DAILY_TRADE_CAP,
        activeTrades: this.getActiveTrades(),
        evals: { NIFTY: nifty, BANKNIFTY: banknifty },
        straddleSeries: this.straddleSeries,
        aiModel: model,
        lessons,
        observations,
        snapshots,
        dbOrders,
        candlesCount: { NIFTY: this.candles.NIFTY.length, BANKNIFTY: this.candles.BANKNIFTY.length },
      });
    }

    if (path === '/api/ai/status') {
      const model = await this.loadOrCreateAiModel();
      const lessons = await this.env.DB.prepare('SELECT * FROM daily_lessons ORDER BY created_at DESC LIMIT 30')
        .all()
        .then((r) => r.results || [])
        .catch(() => []);
      const observations = await this.env.DB.prepare(
        'SELECT ist_date, underlying, spot, spot_after, candidate_side, momentum_score, option_return_r, evaluated FROM market_observations ORDER BY observed_at DESC LIMIT 40'
      )
        .all()
        .then((r) => r.results || [])
        .catch(() => []);
      return Response.json({ ok: true, model, lessons, observations });
    }

    if (path === '/api/snapshots/capture' && request.method === 'POST') {
      if (!this.master) return Response.json({ ok: false, error: 'Master not loaded' }, { status: 400 });
      const captured = await this.captureSnapshotsInternal();
      return Response.json({ ok: true, captured });
    }

    if (path === '/api/snapshots') {
      const sym = url.searchParams.get('symbol');
      const limit = Math.max(1, Math.min(100, Number(url.searchParams.get('limit')) || 40));
      const rows = await this.env.DB.prepare(
        sym
          ? 'SELECT * FROM chain_snapshots WHERE underlying = ? ORDER BY captured_at DESC LIMIT ?'
          : 'SELECT * FROM chain_snapshots ORDER BY captured_at DESC LIMIT ?'
      )
        .bind(...(sym ? [sym, limit] : [limit]))
        .all()
        .then((r) => r.results || [])
        .catch(() => []);
      return Response.json({ ok: true, snapshots: rows });
    }

    return Response.json({ ok: false, error: `Unknown DO route: ${path}` }, { status: 404 });
  }
}
