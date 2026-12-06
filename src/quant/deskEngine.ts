/**
 * Pure Market Desk Evaluation Engine
 * Shared identically by Cloudflare Durable Object (server-side auto-trading & AI)
 * and Browser UI (charts, screener, option chain).
 */

import { CONSTITUENTS, type MasterFuturesItem, type MasterOptionItem, type ParsedMasterUniverse } from '../angel/master';
import { type ChainStrikeRow, computeExposureSummary, type DealerSignMode, type ExposureSummary, type OptionLegQuote } from './exposure';
import {
  type Candle,
  ema,
  latestSessionCandles,
  openingRange,
  sessionVwap,
  superTrend,
  wilderAtr,
  wilderRsi,
} from './indicators';
import { computeMomentum, type MomentumHistoryPoint, type MomentumResult, type MomentumWeights } from './momentum';
import {
  type BreadthItem,
  computeConsensus,
  type ConsensusVote,
  type DataGateStatus,
  evaluatePlaybooks,
  type Layer1Snapshot,
  type OptionBuySide,
  type StrategyConfig,
  type StrategyEvaluation,
  type UnderlyingSymbol,
} from './strategies';
import { getNseMarketPhase, istDateKey, yearsToExpiry } from './time';

export interface LiveQuoteRecord {
  ltp: number;
  open: number | null;
  high: number | null;
  low: number | null;
  close: number | null;
  vol: number | null;
  atp: number | null;
  oi: number | null;
  oiPrev: number | null;
  bid: number | null;
  ask: number | null;
  tbq: number | null;
  tsq: number | null;
  at: number;
  src: string;
}

export interface DeskEvaluationConfig {
  expIdx: number;
  win: number;
  staleSec: number;
  covPct: number;
  allowSnapshotClosed: boolean;
  allowOffHoursSignals: boolean;
  flowWeight: number;
  focus: number;
  signMode: DealerSignMode;
  scenarioSpanPct: number;
  momWeights: MomentumWeights;
  strategyCfg: StrategyConfig;
}

export function activeExpiryMs(
  master: ParsedMasterUniverse | null,
  k: UnderlyingSymbol,
  expIdx: number
): number | null {
  const u = master?.u?.[k];
  if (!u || !u.exps.length) return null;
  const idx = Math.max(0, Math.min(expIdx, u.exps.length - 1));
  return u.exps[idx];
}

export function activeFuture(
  master: ParsedMasterUniverse | null,
  k: UnderlyingSymbol,
  expIdx: number
): { exact: MasterFuturesItem | null; monthly: MasterFuturesItem | null } {
  const u = master?.u?.[k];
  if (!u || !u.futs.length) return { exact: null, monthly: null };
  const exp = activeExpiryMs(master, k, expIdx);
  const exact = exp ? u.futs.find((f) => f.expMs === exp) ?? null : null;
  return { exact, monthly: u.futs[0] };
}

export function spotOf(
  master: ParsedMasterUniverse | null,
  quotes: Record<string, LiveQuoteRecord>,
  k: UnderlyingSymbol,
  expIdx: number
): number | null {
  const u = master?.u?.[k];
  if (!u) return null;
  const iq = quotes[u.indexToken];
  if (iq && iq.ltp > 0) return iq.ltp;
  const { exact, monthly } = activeFuture(master, k, expIdx);
  const f = exact || monthly;
  const fq = f ? quotes[f.token] : null;
  return fq && fq.ltp > 0 ? fq.ltp : null;
}

export function atmOf(
  master: ParsedMasterUniverse | null,
  quotes: Record<string, LiveQuoteRecord>,
  k: UnderlyingSymbol,
  expIdx: number
): number | null {
  const u = master?.u?.[k];
  const sp = spotOf(master, quotes, k, expIdx);
  if (!u || sp == null) return null;
  return Math.round(sp / u.step) * u.step;
}

export function chainOptionsForExpiry(
  master: ParsedMasterUniverse | null,
  k: UnderlyingSymbol,
  expIdx: number
): MasterOptionItem[] {
  const u = master?.u?.[k];
  const exp = activeExpiryMs(master, k, expIdx);
  if (!u || !exp) return [];
  return u.opts.filter((o) => o.expMs === exp);
}

export function buildChainRows(
  master: ParsedMasterUniverse | null,
  quotes: Record<string, LiveQuoteRecord>,
  volAvg: Record<string, number>,
  k: UnderlyingSymbol,
  expIdx: number,
  win: number,
  nowMs: number = Date.now()
): ChainStrikeRow[] {
  const u = master?.u?.[k];
  if (!u) return [];
  const pool = chainOptionsForExpiry(master, k, expIdx);
  if (!pool.length) return [];

  let atm = atmOf(master, quotes, k, expIdx);
  if (atm == null) {
    const ks = Array.from(new Set(pool.map((o) => o.k))).sort((a, b) => a - b);
    atm = ks[Math.floor(ks.length / 2)];
  }

  const map = new Map<number, ChainStrikeRow>();
  for (const o of pool) {
    if (Math.abs(o.k - atm) > win * u.step) continue;
    let row = map.get(o.k);
    if (!row) {
      row = { k: o.k, ce: null, pe: null };
      map.set(o.k, row);
    }
    const q = quotes[o.token];
    const leg: OptionLegQuote = {
      token: o.token,
      symbol: o.symbol,
      strike: o.k,
      type: o.type,
      lot: o.lot,
      ltp: q ? q.ltp : null,
      close: q ? q.close : null,
      oi: q ? q.oi : null,
      doi: q && q.oi != null && q.oiPrev != null ? q.oi - q.oiPrev : null,
      vol: q ? q.vol : null,
      atp: q ? q.atp : null,
      bid: q ? q.bid : null,
      ask: q ? q.ask : null,
      tbq: q ? q.tbq : null,
      tsq: q ? q.tsq : null,
      volAvg: volAvg[o.token] ?? null,
      ageMs: q ? nowMs - q.at : null,
      src: q ? q.src : null,
    };
    if (o.type === 'CE') row.ce = leg;
    else row.pe = leg;
  }

  return Array.from(map.values()).sort((a, b) => a.k - b.k);
}

export function evaluateDataGate(
  master: ParsedMasterUniverse | null,
  quotes: Record<string, LiveQuoteRecord>,
  rows: ChainStrikeRow[],
  k: UnderlyingSymbol,
  connected: boolean,
  cfg: DeskEvaluationConfig,
  nowMs: number = Date.now()
): DataGateStatus {
  if (!connected) {
    return {
      ok: false,
      reasons: ['NOT CONNECTED'],
      ageSec: null,
      coverage: 0,
      oiOk: false,
      rows: 0,
      snapshot: false,
      closed: true,
    };
  }
  const u = master?.u?.[k];
  if (!u) {
    return {
      ok: false,
      reasons: ['NO MASTER'],
      ageSec: null,
      coverage: 0,
      oiOk: false,
      rows: 0,
      snapshot: false,
      closed: true,
    };
  }

  const reasons: string[] = [];
  const iq = quotes[u.indexToken];
  const ageSec = iq ? (nowMs - iq.at) / 1000 : null;
  const phase = getNseMarketPhase(nowMs);
  const closed = !phase.open;
  const staleLimit = closed && cfg.allowSnapshotClosed ? 7 * 86400 : cfg.staleSec;

  if (ageSec == null) reasons.push('NO SPOT TICK');
  else if (ageSec > staleLimit) reasons.push(`STALE ${ageSec.toFixed(0)}s`);

  let tot = 0;
  let fresh = 0;
  let oiCount = 0;
  for (const r of rows) {
    for (const leg of [r.ce, r.pe]) {
      if (!leg) continue;
      tot++;
      if (leg.ltp != null && leg.ltp > 0 && leg.ageMs != null && leg.ageMs < staleLimit * 1000) {
        fresh++;
      }
      if (leg.oi != null && leg.oi > 0) oiCount++;
    }
  }

  const cov = tot > 0 ? fresh / tot : 0;
  if (!tot) reasons.push('NO CHAIN');
  else if (cov * 100 < cfg.covPct) reasons.push(`CHAIN ${Math.round(cov * 100)}%`);

  const oiOk = tot > 0 && oiCount / tot >= 0.5;
  if (tot > 0 && !oiOk) reasons.push('OI MISSING');

  const snapshot = closed && cfg.allowSnapshotClosed && reasons.length === 0;
  if (closed && !cfg.allowOffHoursSignals && !snapshot) {
    reasons.push(`MARKET ${phase.label}`);
  }

  return {
    ok: reasons.length === 0,
    reasons,
    ageSec,
    coverage: cov,
    oiOk,
    rows: tot,
    snapshot,
    closed,
  };
}

export function computeBreadth(
  master: ParsedMasterUniverse | null,
  quotes: Record<string, LiveQuoteRecord>,
  k: UnderlyingSymbol
): BreadthItem[] {
  const u = master?.u?.[k];
  if (!u) return [];
  return (CONSTITUENTS[k] || []).map((sym) => {
    const tok = u.cons[sym];
    const q = tok ? quotes[tok] : null;
    if (!q || !(q.ltp > 0) || !(q.close != null && q.close > 0)) {
      return { sym, live: false };
    }
    const chg = (q.ltp / q.close - 1) * 100;
    const up = q.atp != null && q.atp > 0 ? q.ltp > q.atp : chg > 0;
    return { sym, live: true, px: q.ltp, chg, up };
  });
}

export function evaluateFullUnderlying(params: {
  k: UnderlyingSymbol;
  master: ParsedMasterUniverse | null;
  quotes: Record<string, LiveQuoteRecord>;
  volAvg: Record<string, number>;
  candles: Candle[];
  oiHist: Array<{ t: number; oi: number }>;
  straddleVwap: number | null;
  momHist: MomentumHistoryPoint[];
  connected: boolean;
  cfg: DeskEvaluationConfig;
  skillProbFn?: (l1: Layer1Snapshot, exp: ExposureSummary, mom: MomentumResult, cons: ConsensusVote, side: OptionBuySide) => number | null;
  nowMs?: number;
}): {
  l1: Layer1Snapshot;
  exp: ExposureSummary;
  mom: MomentumResult;
  cons: ConsensusVote;
  strats: StrategyEvaluation[];
} {
  const { k, master, quotes, volAvg, candles, oiHist, straddleVwap, momHist, connected, cfg, skillProbFn } = params;
  const nowMs = params.nowMs ?? Date.now();
  const u = master?.u?.[k];
  const rows = buildChainRows(master, quotes, volAvg, k, cfg.expIdx, cfg.win, nowMs);
  const gate = evaluateDataGate(master, quotes, rows, k, connected, cfg, nowMs);

  const { exact, monthly } = activeFuture(master, k, cfg.expIdx);
  const futItem = exact || monthly;
  const fq = futItem ? quotes[futItem.token] : null;
  const spot = spotOf(master, quotes, k, cfg.expIdx);

  const sessCs = latestSessionCandles(candles);
  const closes = candles.map((c) => c.c);
  const e20 = ema(closes, 20);
  const e50 = ema(closes, 50);
  const atr = wilderAtr(candles, 14);
  const rsi = wilderRsi(candles, 14);
  const st = superTrend(candles, 10, 3);
  const vwap = sessionVwap(sessCs) ?? (fq && fq.atp != null && fq.atp > 0 ? fq.atp : null);
  const px = fq ? fq.ltp : closes.length ? closes[closes.length - 1] : null;
  const orb = openingRange(sessCs, 3);

  let ceOi = 0;
  let peOi = 0;
  let ceD = 0;
  let peD = 0;
  let rc: { k: number; oi: number } | null = null;
  let rp: { k: number; oi: number } | null = null;

  for (const r of rows) {
    if (r.ce?.oi != null) {
      ceOi += r.ce.oi;
      if (!rc || r.ce.oi > rc.oi) rc = { k: r.k, oi: r.ce.oi };
    }
    if (r.pe?.oi != null) {
      peOi += r.pe.oi;
      if (!rp || r.pe.oi > rp.oi) rp = { k: r.k, oi: r.pe.oi };
    }
    if (r.ce?.doi != null) ceD += r.ce.doi;
    if (r.pe?.doi != null) peD += r.pe.doi;
  }

  let oiChg: number | null = null;
  if (fq && fq.oi != null) {
    if (oiHist.length && oiHist[0].oi > 0) {
      oiChg = (fq.oi / oiHist[0].oi - 1) * 100;
    } else if (fq.oiPrev != null && fq.oiPrev > 0) {
      oiChg = (fq.oi / fq.oiPrev - 1) * 100;
    }
  }

  const breadth = computeBreadth(master, quotes, k).filter((b) => b.live);
  const above = breadth.filter((b) => b.up).length;
  const atm = atmOf(master, quotes, k, cfg.expIdx);
  const arow = atm != null ? rows.find((r) => r.k === atm) : undefined;
  const straddle =
    arow?.ce?.ltp != null && arow?.pe?.ltp != null ? arow.ce.ltp + arow.pe.ltp : null;

  let regime: Layer1Snapshot['regime'] = 'CHOPPY';
  if (px != null && e20 != null && e50 != null && vwap != null) {
    if (px > e20 && e20 > e50 && px > vwap && (rsi == null || rsi >= 52)) regime = 'BULL';
    else if (px < e20 && e20 < e50 && px < vwap && (rsi == null || rsi <= 48)) regime = 'BEAR';
  }

  let buildup: Layer1Snapshot['buildup'] = 'NEUTRAL';
  if (oiChg != null && candles.length > 0) {
    const lastBar = candles[candles.length - 1];
    const pc = lastBar.c - lastBar.o;
    if (oiChg > 0.3 && pc > 0) buildup = 'LONG BUILDUP';
    else if (oiChg > 0.3 && pc < 0) buildup = 'SHORT BUILDUP';
    else if (oiChg < -0.3 && pc > 0) buildup = 'SHORT COVERING';
    else if (oiChg < -0.3 && pc < 0) buildup = 'LONG UNWINDING';
  }

  const l1: Layer1Snapshot = {
    gate,
    px,
    spot,
    e20,
    e50,
    atr,
    rsi,
    vwap,
    superTrend: st,
    orbH: orb.high,
    orbL: orb.low,
    regime,
    buildup,
    oiChg,
    futOi: fq?.oi ?? null,
    pcr: ceOi > 0 ? peOi / ceOi : null,
    ceOi,
    peOi,
    ceD,
    peD,
    callWall: rc?.k ?? null,
    putWall: rp?.k ?? null,
    atm,
    straddle,
    straddleVwap,
    breadth,
    above,
    rows,
    candles,
    at: nowMs,
  };

  const expMs = activeExpiryMs(master, k, cfg.expIdx);
  const T = expMs ? yearsToExpiry(expMs, nowMs) : 2 / 365;
  const lot = u?.lot ?? (k === 'NIFTY' ? 65 : 30);
  const exactFutLtp = exact ? quotes[exact.token]?.ltp ?? null : null;
  const monFutInfo =
    monthly && quotes[monthly.token]?.ltp
      ? { ltp: quotes[monthly.token].ltp, T: yearsToExpiry(monthly.expMs, nowMs) }
      : null;

  const exp = computeExposureSummary(
    rows,
    spot || 0,
    T,
    lot,
    exactFutLtp,
    monFutInfo,
    {
      flowWeight: cfg.flowWeight,
      focus: cfg.focus,
      signMode: cfg.signMode,
      scenarioSpanPct: cfg.scenarioSpanPct,
    }
  );

  const mom = computeMomentum(exp, l1.pcr, cfg.momWeights, momHist);
  const cons = computeConsensus(k, l1, exp, mom, cfg.strategyCfg);
  const strats = evaluatePlaybooks(
    k,
    l1,
    exp,
    mom,
    cons,
    cfg.strategyCfg,
    skillProbFn ? (side) => skillProbFn(l1, exp, mom, cons, side) : undefined
  );

  return { l1, exp, mom, cons, strats };
}

export function buildCoreSubscriptionTokens(
  master: ParsedMasterUniverse | null
): { nseCm: string[]; nseFo: string[] } {
  const cm = new Set<string>();
  const fo = new Set<string>();
  if (!master) return { nseCm: [], nseFo: [] };

  for (const k of ['NIFTY', 'BANKNIFTY'] as UnderlyingSymbol[]) {
    const u = master.u[k];
    if (!u) continue;
    if (u.indexToken) cm.add(u.indexToken);
    for (const f of u.futs) fo.add(f.token);
    for (const sym of CONSTITUENTS[k] || []) {
      if (u.cons[sym]) cm.add(u.cons[sym]);
    }
  }
  return { nseCm: Array.from(cm), nseFo: Array.from(fo) };
}

export function buildSubscriptionTokens(
  master: ParsedMasterUniverse | null,
  quotes: Record<string, LiveQuoteRecord>,
  expIdx: number,
  win: number,
  candleFallbackSpots?: Partial<Record<UnderlyingSymbol, number>>
): { nseCm: string[]; nseFo: string[]; spotsResolved: boolean } {
  const core = buildCoreSubscriptionTokens(master);
  const cm = new Set<string>(core.nseCm);
  const fo = new Set<string>(core.nseFo);
  if (!master) return { nseCm: [], nseFo: [], spotsResolved: false };

  let spotsResolved = true;
  for (const k of ['NIFTY', 'BANKNIFTY'] as UnderlyingSymbol[]) {
    const u = master.u[k];
    if (!u) continue;
    const quoteSpot = spotOf(master, quotes, k, expIdx);
    const estSpot = quoteSpot ?? candleFallbackSpots?.[k] ?? null;
    if (estSpot == null) spotsResolved = false;

    const atm = estSpot != null ? Math.round(estSpot / u.step) * u.step : null;
    const pool = chainOptionsForExpiry(master, k, expIdx);
    if (!pool.length) continue;

    let center = atm;
    if (center == null) {
      const ks = Array.from(new Set(pool.map((o) => o.k))).sort((a, b) => a - b);
      center = ks[Math.floor(ks.length / 2)];
    }

    for (const o of pool) {
      if (Math.abs(o.k - center) <= win * u.step) {
        fo.add(o.token);
      }
    }
  }

  return { nseCm: Array.from(cm), nseFo: Array.from(fo), spotsResolved };
}

export function todayDateIst(nowMs: number = Date.now()): string {
  return istDateKey(nowMs);
}
