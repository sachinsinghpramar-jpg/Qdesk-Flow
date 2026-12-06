/**
 * GAMMA GRID PRO — Browser Client (Cloudflare Edge + Angel One SmartAPI)
 * Zero fake/simulated data. Real APIs only. Same-origin /api/* + wss://.../api/ws.
 */

import { generateTotp } from '../angel/client';
import type { ParsedMasterUniverse } from '../angel/master';
import { bsmGreeks, solveImpliedVol } from '../quant/bsm';
import {
  activeExpiryMs,
  type DeskEvaluationConfig,
  evaluateFullUnderlying,
  type LiveQuoteRecord,
} from '../quant/deskEngine';
import {
  computeExposureSummary,
  type ExposureMetric,
  type ExposureSummary,
  scenarioSweep,
} from '../quant/exposure';
import { type Candle, clamp, ema, openingRange, sessionVwap, wilderAtr, wilderRsi } from '../quant/indicators';
import { AI_FEATURE_LABELS, type AiModelState, buildFeatureVector, predictWinProbability } from '../quant/learning';
import type { MomentumHistoryPoint } from '../quant/momentum';
import {
  buildOptionBuyPlan,
  type ConsensusVote,
  type Layer1Snapshot,
  type OptionBuySide,
  type StrategyEvaluation,
  type TradePlan,
  type UnderlyingSymbol,
} from '../quant/strategies';
import {
  expiryIsoIst,
  getIstParts,
  getNseMarketPhase,
  istDateKey,
  istDateTimeToUtcMs,
  yearsToExpiry,
} from '../quant/time';
import {
  drawCandlesChart,
  drawExpiryBarChart,
  drawExposureChart,
  drawGreekDecompChart,
  drawLineSeriesChart,
  drawOIChart,
  drawScenarioChart,
  drawStraddleChart,
} from './charts';

const KEYS: UnderlyingSymbol[] = ['NIFTY', 'BANKNIFTY'];

const $ = <T extends HTMLElement = HTMLElement>(s: string, r?: ParentNode | null): T | null =>
  (r || document).querySelector(s) as T | null;
const $$ = <T extends HTMLElement = HTMLElement>(s: string, r?: ParentNode | null): T[] =>
  Array.prototype.slice.call((r || document).querySelectorAll(s)) as T[];

function esc(s: unknown): string {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function renderMd(raw: string): string {
  return esc(raw)
    .replace(/^###\s+(.+)$/gm, '<div style="font-weight:700;color:#00F5D0;font-size:13px;margin:4px 0 6px">$1</div>')
    .replace(/\*\*(.+?)\*\*/g, '<b style="color:#EEF5FF">$1</b>')
    .replace(/\*(.+?)\*/g, '<em style="color:#C084FC">$1</em>')
    .replace(/`([^`]+)`/g, '<code style="background:#0A1424;padding:1px 5px;border-radius:5px;color:#4FE8FF">$1</code>')
    .replace(/\n/g, '<br>');
}

function lastTradingWeekdayIst(nowMs: number = Date.now()): string {
  let d = nowMs - 86400 * 1000;
  for (let i = 0; i < 5; i++) {
    const day = new Date(d + 19800 * 1000).getUTCDay(); // 0=Sun, 6=Sat in IST
    if (day !== 0 && day !== 6) break;
    d -= 86400 * 1000;
  }
  return istDateKey(d);
}

function fmt(n: number | null | undefined, d = 2): string {
  if (n == null || !Number.isFinite(n)) return '—';
  return Number(n).toLocaleString('en-IN', { minimumFractionDigits: d, maximumFractionDigits: d });
}

function sgn(n: number | null | undefined, d = 2): string {
  if (n == null || !Number.isFinite(n)) return '—';
  return `${n >= 0 ? '+' : ''}${fmt(n, d)}`;
}

function inr(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return '—';
  return `${n < 0 ? '-₹' : '₹'}${fmt(Math.abs(n), 0)}`;
}

function kk(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return '—';
  const a = Math.abs(n);
  if (a >= 1e7) return `${(n / 1e7).toFixed(2)}Cr`;
  if (a >= 1e5) return `${(n / 1e5).toFixed(2)}L`;
  if (a >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(Math.round(n));
}

function statCard(l: string, v: string, c: string, sm = false): string {
  return `<div class="st"><i>${esc(l)}</i><b class="mono" style="color:${c};${sm ? 'font-size:13.5px;' : ''}word-break:break-word">${esc(v)}</b></div>`;
}

// Local UI state synced with server DO state
const S = {
  connected: false,
  clientCode: null as string | null,
  wsStatus: 'closed',
  master: null as ParsedMasterUniverse | null,
  quotes: {} as Record<string, LiveQuoteRecord>,
  volAvg: {} as Record<string, number>,
  candles: { NIFTY: [] as Candle[], BANKNIFTY: [] as Candle[] },
  oiHist: { NIFTY: [] as Array<{ t: number; oi: number }>, BANKNIFTY: [] as Array<{ t: number; oi: number }> },
  momHist: { NIFTY: [] as MomentumHistoryPoint[], BANKNIFTY: [] as MomentumHistoryPoint[] },
  straddleSeries: {} as Record<string, Array<{ t: number; o: number; h: number; l: number; c: number; vw: number; w: number; cvTotal: number }>>,
  surfaceFetched: { NIFTY: false, BANKNIFTY: false } as Record<UnderlyingSymbol, boolean>,
  histSnapIdx: 0,
  histStrikeSel: null as number | null,
  evals: { NIFTY: null, BANKNIFTY: null } as Record<UnderlyingSymbol, { l1: Layer1Snapshot; exp: ExposureSummary; mom: any; cons: ConsensusVote; strats: StrategyEvaluation[] } | null>,
  cfg: {
    armed: false,
    autoExecute: false,
    focusMode: 'NIFTY_FIRST' as 'NIFTY_FIRST' | 'NIFTY_ONLY' | 'BANKNIFTY_ONLY',
    maxTradesPerDay: 10,
    riskPerTrade: 1500,
    maxLotsPerTrade: 2,
    maxDailyLoss: 4500,
    productType: 'INTRADAY' as 'INTRADAY' | 'CARRYFORWARD',
    orderType: 'LIMIT' as 'LIMIT' | 'MARKET',
    cooldownSec: 180,
    minConf: 68,
    minAiProb: 0.5,
    transport: 'ws' as 'ws' | 'rest',
    expIdx: 0,
    win: 12,
    pollSec: 3,
    staleSec: 12,
    covPct: 70,
    slMult: 1.2,
    tpR: 2.0,
    flowWeight: 0.35,
    focus: 1.0,
    signMode: 'flow' as 'flow' | 'classic' | 'both',
    scenarioSpanPct: 10,
    momWeights: { gex: 0.3, flow: 0.25, squeeze: 0.2, vanna: 0.15, skew: 0.1 },
    scGex: 0,
    scVol: 0,
    scDoi: 0,
    scIv: 80,
    scSide: 'all',
    scSort: 'gex',
    sound: false,
    cooldown: 60,
    tgAuto: false,
    push: false,
    rules: { entry: true, exit: true, flip: true, wall: true, regime: true, strat: true, mom: true, squeeze: true },
  },
  daily: { istDate: istDateKey(), tradeCount: 0, realizedPnl: 0, wins: 0, losses: 0 },
  hardCap: 10,
  activeTrades: [] as any[],
  portfolio: { rms: null as any, orderBook: [] as any[], tradeBook: [] as any[], positions: [] as any[], dbOrders: [] as any[] },
  aiModel: null as AiModelState | null,
  lessons: [] as any[],
  observations: [] as any[],
  snapshots: [] as any[],
  surface: {} as Record<UnderlyingSymbol, { byExp: any[]; strikes: number[]; matrix: Array<{ exp: number; rows: Record<number, number> }>; total: number; spot: number } | null>,
  alerts: [] as Array<{ t: number; kind: string; msg: string; tg: string; push: string }>,
  tape: [] as Array<{ t: number; kind: string; msg: string }>,
  clog: [] as Array<{ t: number; m: string; k: string }>,
  chat: [] as Array<{ r: 'u' | 'a'; t: string }>,
  mcpTools: [] as Array<{ name: string; description: string; defaultArgs: string }>,
  sym: 'NIFTY' as UnderlyingSymbol,
  pcSym: 'NIFTY' as UnderlyingSymbol,
  gxSym: 'NIFTY' as UnderlyingSymbol,
  exSym: 'NIFTY' as UnderlyingSymbol,
  exMetric: 'GEX' as ExposureMetric,
  momSym: 'NIFTY' as UnderlyingSymbol,
  sfSym: 'NIFTY' as UnderlyingSymbol,
  stSym: 'NIFTY' as UnderlyingSymbol,
  chSym: 'NIFTY' as UnderlyingSymbol,
  scSym: 'NIFTY' as UnderlyingSymbol,
  hSym: 'NIFTY' as UnderlyingSymbol,
  chF: 'all',
  chQ: '',
  hist: {
    date: '',
    sym: 'NIFTY' as UnderlyingSymbol,
    bars: [] as Candle[],
    cur: 0,
    playing: false,
    timer: null as number | null,
    trades: [] as any[],
    cost: 60,
    slip: 1,
    speed: 8,
  },
  notify: { tgToken: '', tgChat: '', waNum: '' },
  creds: { apiKey: '', clientCode: '', pin: '', totpSecret: '', remember: true },
  ws: null as WebSocket | null,
  pollTimer: null as number | null,
  tickCount: 0,
};

// Restore non-sensitive settings & optional credentials
try {
  const cRaw = localStorage.getItem('ggp_cf_creds');
  if (cRaw) {
    const p = JSON.parse(cRaw);
    if (p.creds) S.creds = { ...S.creds, ...p.creds };
    if (p.notify) S.notify = { ...S.notify, ...p.notify };
  }
} catch {}

function saveLocalCreds() {
  try {
    if (S.creds.remember) {
      localStorage.setItem('ggp_cf_creds', JSON.stringify({ creds: S.creds, notify: S.notify }));
    } else {
      localStorage.removeItem('ggp_cf_creds');
    }
  } catch {}
}

let audioCtx: AudioContext | null = null;
function beep(freq: number, dur = 0.12) {
  if (!S.cfg.sound) return;
  try {
    audioCtx = audioCtx || new (window.AudioContext || (window as any).webkitAudioContext)();
    if (audioCtx.state === 'suspended') audioCtx.resume();
    const o = audioCtx.createOscillator();
    const g = audioCtx.createGain();
    o.type = 'triangle';
    o.frequency.value = freq;
    g.gain.setValueAtTime(0.0001, audioCtx.currentTime);
    g.gain.exponentialRampToValueAtTime(0.07, audioCtx.currentTime + 0.01);
    g.gain.exponentialRampToValueAtTime(0.0001, audioCtx.currentTime + dur);
    o.connect(g);
    g.connect(audioCtx.destination);
    o.start();
    o.stop(audioCtx.currentTime + dur + 0.02);
  } catch {}
}

function clog(m: string, k: 'i' | 'o' | 'w' | 'e' = 'i') {
  S.clog.unshift({ t: Date.now(), m, k });
  if (S.clog.length > 150) S.clog.pop();
  const el = $('#cLog');
  if (el) {
    el.innerHTML = S.clog
      .slice(0, 40)
      .map((l) => `<div class="ll"><s>${getIstParts(l.t).hms}</s><span class="l${l.k}">${esc(l.m)}</span></div>`)
      .join('');
  }
}

function addTape(kind: string, msg: string) {
  S.tape.unshift({ t: Date.now(), kind, msg });
  if (S.tape.length > 60) S.tape.pop();
  const el = $('#tape');
  if (!el) return;
  el.innerHTML = S.tape.length
    ? S.tape
        .slice(0, 20)
        .map(
          (t) =>
            `<div style="border-left:2px solid #00F5D0;padding:5px 8px;background:#091322;border-radius:8px"><div style="display:flex;justify-content:space-between;font-size:9.5px;color:var(--ink3)"><b style="color:#00F5D0">${esc(t.kind)}</b><span class="mono">${getIstParts(t.t).hms}</span></div><div style="font-size:10.5px;color:var(--ink2);margin-top:2px">${esc(t.msg)}</div></div>`
        )
        .join('')
    : '<div class="empty" style="padding:12px">No alerts yet.</div>';
}

function toast(msg: string, kind: 'g' | 'e' | 'w' | '' = '') {
  const host = $('#toasts');
  if (!host) return;
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.textContent = msg;
  host.appendChild(el);
  setTimeout(() => {
    el.style.transition = '.25s';
    el.style.opacity = '0';
    setTimeout(() => el.remove(), 260);
  }, 4200);
  while (host.children.length > 4) host.firstElementChild?.remove();
}

async function apiJson<T = any>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...(init?.headers || {}) },
  });
  const data = (await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }))) as any;
  if (!res.ok || data.ok === false) {
    throw new Error(data.error || `HTTP ${res.status}`);
  }
  return data as T;
}

function getActiveStraddleSeries(k: UnderlyingSymbol) {
  const u = S.master?.u?.[k];
  if (!u || !u.exps.length) return [];
  const exp = activeExpiryMs(S.master, k, S.cfg.expIdx);
  const spot = S.quotes[u.indexToken]?.ltp || S.quotes[u.futs[0]?.token]?.ltp;
  if (!exp || !spot) return [];
  const atm = Math.round(spot / u.step) * u.step;
  return S.straddleSeries[`${k}|${exp}|${atm}`] || [];
}

function getLocalStraddleVwap(k: UnderlyingSymbol): number | null {
  const series = getActiveStraddleSeries(k);
  if (!series.length) return null;
  let pv = 0;
  let w = 0;
  for (const s of series) {
    pv += (s.vw || s.c) * (s.w || 1);
    w += s.w || 1;
  }
  return w > 0 ? pv / w : series[series.length - 1].vw || series[series.length - 1].c;
}

function recomputeLocalEvaluations() {
  if (!S.master) return;
  const evCfg: DeskEvaluationConfig = {
    expIdx: S.cfg.expIdx,
    win: S.cfg.win,
    staleSec: S.cfg.staleSec,
    covPct: S.cfg.covPct,
    allowSnapshotClosed: true,
    allowOffHoursSignals: false,
    flowWeight: S.cfg.flowWeight,
    focus: S.cfg.focus,
    signMode: S.cfg.signMode,
    scenarioSpanPct: S.cfg.scenarioSpanPct,
    momWeights: S.cfg.momWeights,
    strategyCfg: {
      minConf: S.cfg.minConf,
      riskPerTrade: S.cfg.riskPerTrade,
      maxLotsPerTrade: S.cfg.maxLotsPerTrade,
      slMult: S.cfg.slMult,
      tpR: S.cfg.tpR,
      momGate: true,
      exGate: true,
      breadthGate: true,
      oiGate: true,
      minOptionPremium: 12,
      maxSpreadPct: 2.5,
    },
  };

  for (const k of KEYS) {
    const res = evaluateFullUnderlying({
      k,
      master: S.master,
      quotes: S.quotes,
      volAvg: S.volAvg,
      candles: S.candles[k] || [],
      oiHist: S.oiHist[k] || [],
      straddleVwap: getLocalStraddleVwap(k),
      momHist: S.momHist[k] || [],
      connected: S.connected,
      cfg: evCfg,
      skillProbFn: S.aiModel
        ? (l1, exp, mom, cons, side) => {
            const vec = buildFeatureVector(l1, exp, mom, cons, side);
            return predictWinProbability(S.aiModel!, vec);
          }
        : undefined,
    });
    S.evals[k] = res;
    if (res.mom.ok && res.exp.ok) {
      const mh = S.momHist[k];
      const last = mh[mh.length - 1];
      if (!last || Date.now() - last.t > 5000) {
        mh.push({
          t: Date.now(),
          score: res.mom.score,
          gex: res.mom.parts!.gex.v,
          flow: res.mom.parts!.flow.v,
          sq: res.mom.parts!.squeeze.v,
          gexRaw: res.exp.netGex,
          iv: res.exp.ivMed,
        });
        if (mh.length > 200) mh.shift();
      }
    }
  }
}

function updateHeaderPills() {
  const fDot = $('#feedDot');
  const fTxt = $('#feedTxt');
  if (fDot && fTxt) {
    if (!S.connected) {
      fDot.className = 'dot o';
      fTxt.textContent = 'OFFLINE';
    } else if (S.wsStatus === 'open') {
      fDot.className = 'dot l';
      fTxt.textContent = `WS LIVE (${S.clientCode || ''})`;
    } else {
      fDot.className = 'dot l';
      fTxt.textContent = `REST LIVE (${S.clientCode || ''})`;
    }
  }

  const aDot = $('#armDot');
  const aTxt = $('#armTxt');
  if (aDot && aTxt) {
    aDot.className = S.cfg.armed ? 'dot l' : 'dot o';
    aTxt.textContent = S.cfg.armed
      ? `ARMED · ${S.daily.tradeCount}/${S.hardCap}`
      : `DISARMED · ${S.daily.tradeCount}/${S.hardCap}`;
  }
}

function connectClientWebSocket() {
  if (S.ws) {
    try {
      S.ws.close();
    } catch {}
    S.ws = null;
  }
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const ws = new WebSocket(`${proto}//${location.host}/api/ws`);
  S.ws = ws;

  ws.onmessage = (ev) => {
    try {
      const msg = JSON.parse(String(ev.data));
      if (msg.type === 'tick' && msg.token && msg.quote) {
        S.quotes[msg.token] = msg.quote;
        S.tickCount++;
        recomputeLocalEvaluations();
        renderActiveView();
        updateHeaderPills();
      } else if (msg.type === 'cfg' && msg.cfg) {
        S.cfg = { ...S.cfg, ...msg.cfg };
        renderTradeTab();
        updateHeaderPills();
      } else if (msg.type === 'trade_opened' || msg.type === 'trade_closed') {
        refreshDeskState();
        refreshPortfolio();
        beep(msg.type === 'trade_opened' ? 880 : 660);
      }
    } catch {}
  };

  ws.onclose = () => {
    S.ws = null;
    if (S.connected) {
      setTimeout(connectClientWebSocket, 4000);
    }
  };
}

function startPollingLoop() {
  if (S.pollTimer) clearInterval(S.pollTimer);
  S.pollTimer = window.setInterval(async () => {
    if (!S.connected) return;
    if (S.cfg.transport === 'ws' && S.wsStatus === 'open') return;
    try {
      const res = await apiJson<{
        quotes: Record<string, LiveQuoteRecord>;
        volAvg?: Record<string, number>;
        straddleSeries?: typeof S.straddleSeries;
        activeTrades: any[];
      }>('/api/market/poll', { method: 'POST', body: '{}' });
      S.quotes = res.quotes;
      if (res.volAvg) S.volAvg = res.volAvg;
      if (res.straddleSeries) S.straddleSeries = res.straddleSeries;
      S.activeTrades = res.activeTrades || [];
      S.tickCount++;
      recomputeLocalEvaluations();
      renderActiveView();
    } catch {}
  }, Math.max(1500, S.cfg.pollSec * 1000));
}

async function refreshDeskState() {
  try {
    const st = await apiJson<any>('/api/desk/state');
    S.connected = !!st.connected;
    S.clientCode = st.clientCode;
    S.wsStatus = st.wsStatus || 'closed';
    if (st.master) S.master = st.master;
    if (st.quotes) S.quotes = st.quotes;
    if (st.volAvg) S.volAvg = st.volAvg;
    if (st.candles) S.candles = st.candles;
    if (st.oiHist) S.oiHist = st.oiHist;
    if (st.straddleSeries) S.straddleSeries = st.straddleSeries;
    if (st.cfg) S.cfg = { ...S.cfg, ...st.cfg };
    if (st.daily) S.daily = st.daily;
    if (st.hardCap) S.hardCap = st.hardCap;
    if (st.activeTrades) S.activeTrades = st.activeTrades;
    if (st.aiModel) S.aiModel = st.aiModel;
    refreshExpSelect();
    recomputeLocalEvaluations();
    renderAllViews();
    if (S.connected) {
      $('#setup')?.classList.add('hide');
      if (!S.ws) connectClientWebSocket();
      startPollingLoop();
    }
  } catch (e) {
    clog(`State sync: ${e instanceof Error ? e.message : String(e)}`, 'w');
  }
}

async function refreshPortfolio() {
  if (!S.connected) return;
  try {
    const p = await apiJson<any>('/api/trade/portfolio');
    S.portfolio = {
      rms: p.rms,
      orderBook: p.orderBook || [],
      tradeBook: p.tradeBook || [],
      positions: p.positions || [],
      dbOrders: p.dbOrders || [],
    };
    if (p.daily) S.daily = p.daily;
    if (p.activeTrades) S.activeTrades = p.activeTrades;
    renderTradeTab();
  } catch {}
}

async function refreshAiStatus() {
  try {
    const r = await apiJson<any>('/api/ai/status');
    if (r.model) S.aiModel = r.model;
    S.lessons = r.lessons || [];
    S.observations = r.observations || [];
    renderLearnTab();
  } catch {}
}

async function refreshSnapshots() {
  try {
    const r = await apiJson<any>('/api/snapshots?limit=40');
    S.snapshots = r.snapshots || [];
    renderHistoryTab();
  } catch {}
}

function refreshExpSelect() {
  const sel = $<HTMLSelectElement>('#cExp');
  if (!sel) return;
  const exps = S.master?.u?.NIFTY?.exps || [];
  if (!exps.length) {
    sel.innerHTML = '<option value="0">Nearest Expiry</option>';
    return;
  }
  sel.innerHTML = exps
    .slice(0, 5)
    .map((e, i) => `<option value="${i}">${expiryIsoIst(e)}${i === 0 ? ' · Nearest' : ''}</option>`)
    .join('');
  sel.value = String(Math.min(S.cfg.expIdx, Math.max(0, exps.length - 1)));
}

/* ── RENDERERS ── */

function renderTradeSetupCard(k: UnderlyingSymbol, boxId: string, gateId: string) {
  const box = $(boxId);
  const gatePill = $(gateId);
  if (!box || !gatePill) return;
  const ev = S.evals[k];
  const l1 = ev?.l1;
  const exp = ev?.exp;
  const mom = ev?.mom;
  const cons = ev?.cons;

  if (!S.connected || !ev || !l1 || !exp || !mom || !cons) {
    gatePill.textContent = 'OFFLINE';
    box.innerHTML = '<div class="empty">Angel One connect karne par real-time setup dikhega.</div>';
    return;
  }

  gatePill.textContent = l1.gate.ok ? (l1.gate.snapshot ? 'CLOSED SNAPSHOT' : 'GATE PASS') : l1.gate.reasons[0] || 'BLOCKED';

  const fired = ev.strats.filter((s) => s.state === 'FIRE' && s.plan?.ok).sort((a, b) => b.score - a.score);
  const stratCfg = {
    minConf: S.cfg.minConf,
    riskPerTrade: S.cfg.riskPerTrade,
    maxLotsPerTrade: S.cfg.maxLotsPerTrade,
    slMult: S.cfg.slMult,
    tpR: S.cfg.tpR,
    momGate: true,
    exGate: true,
    breadthGate: true,
    oiGate: true,
    minOptionPremium: 12,
    maxSpreadPct: 2.5,
  };

  const cePlan = buildOptionBuyPlan(k, l1, exp, mom, cons, stratCfg, { forceSide: 'BUY_CE', strategyName: 'MANUAL_CE' });
  const pePlan = buildOptionBuyPlan(k, l1, exp, mom, cons, stratCfg, { forceSide: 'BUY_PE', strategyName: 'MANUAL_PE' });
  const recPlan = fired[0]?.plan || (cons.side ? (cons.side === 'BUY_CE' ? cePlan : pePlan) : null);

  const canPlace = S.cfg.armed && S.daily.tradeCount < S.hardCap;

  box.innerHTML = `
    <div class="mets" style="margin-top:0">
      <div class="met"><i>Spot / Fut</i><b class="mono">${fmt(l1.spot, 1)} / ${fmt(l1.px, 1)}</b></div>
      <div class="met"><i>Regime / ST</i><b style="color:${l1.regime === 'BULL' ? '#19E68C' : l1.regime === 'BEAR' ? '#FF4757' : '#FFB020'}">${l1.regime} · ${l1.superTrend?.direction || '—'}</b></div>
      <div class="met"><i>Momentum</i><b class="mono">${mom.ok ? `${mom.score}/100` : '—'}</b></div>
      <div class="met"><i>Net GEX</i><b class="mono">${exp.ok ? `${(exp.netGex / 1e7).toFixed(2)}Cr` : '—'}</b></div>
      <div class="met"><i>γ Flip</i><b class="mono">${exp.flip ?? '—'}</b></div>
      <div class="met"><i>Walls P/C</i><b class="mono">${exp.putWall ?? '—'} / ${exp.callWall ?? '—'}</b></div>
    </div>
    ${
      recPlan?.ok
        ? `<div class="plan" style="margin-top:10px">
            <div class="planhd">
              <div><b style="color:#00F5D0">${esc(recPlan.side.replace('_', ' '))} ${esc(recPlan.symbol)}</b><div class="mono" style="font-size:10.5px;color:var(--ink3)">${esc(recPlan.strategy)} · Δ ${recPlan.delta} · IV ${recPlan.ivPct}% · Spread ${recPlan.spreadPct}%</div></div>
              <span class="pill mono">Score ${recPlan.score}</span>
            </div>
            <div class="lvl">
              <div><i>Entry</i><b class="mono">${fmt(recPlan.entry, 2)}</b></div>
              <div><i>SL</i><b class="mono" style="color:#FF4757">${fmt(recPlan.sl, 2)}</b></div>
              <div><i>T1 (BE)</i><b class="mono" style="color:#CCFF33">${fmt(recPlan.t1, 2)}</b></div>
              <div><i>T2</i><b class="mono" style="color:#00F5D0">${fmt(recPlan.t2, 2)}</b></div>
            </div>
          </div>`
        : `<div class="note" style="margin-top:10px">Auto Consensus: ${esc(cons.why.join(' · '))}</div>`
    }
    <div class="g2e" style="margin-top:10px;gap:8px">
      <button class="btn ok" data-buy-opt="${k}|BUY_CE" ${canPlace && cePlan.ok ? '' : 'disabled'}>
        ▲ BUY CE ${cePlan.ok ? `(${cePlan.strike} @ ₹${fmt(cePlan.entry, 1)})` : ''}
      </button>
      <button class="btn dg" data-buy-opt="${k}|BUY_PE" ${canPlace && pePlan.ok ? '' : 'disabled'}>
        ▼ BUY PE ${pePlan.ok ? `(${pePlan.strike} @ ₹${fmt(pePlan.entry, 1)})` : ''}
      </button>
    </div>
    ${!S.cfg.armed ? '<div class="mini" style="color:var(--ink3);margin-top:6px">Buttons unlock jab aap <b>ARM LIVE TRADING</b> ON karenge.</div>' : ''}
  `;
}

function renderTradeTab() {
  const phase = getNseMarketPhase();
  const tag = $('#tradeStatusTag');
  if (tag) {
    tag.textContent = S.cfg.armed
      ? S.cfg.autoExecute
        ? 'ARMED · AUTO-EXECUTE ON'
        : 'ARMED · MANUAL 1-CLICK'
      : 'DISARMED (SAFE)';
    tag.className = `tag ${S.cfg.armed ? 'ob' : 'rq'}`;
  }
  const armBtn = $('#btnArmLive');
  if (armBtn) {
    armBtn.textContent = S.cfg.armed ? '🔒 DISARM LIVE TRADING' : '🔓 ARM LIVE TRADING';
    armBtn.className = `btn sm ${S.cfg.armed ? 'dg' : 'ok'}`;
  }
  $('#tAutoExecute')?.classList.toggle('on', S.cfg.autoExecute);

  const statsEl = $('#tradeStats');
  if (statsEl) {
    const rem = Math.max(0, Math.min(S.hardCap, S.cfg.maxTradesPerDay) - S.daily.tradeCount);
    statsEl.innerHTML = [
      statCard('Trades Today', `${S.daily.tradeCount} / ${Math.min(S.hardCap, S.cfg.maxTradesPerDay)}`, rem > 0 ? '#00F5D0' : '#FF4757'),
      statCard('Remaining', String(rem), rem > 0 ? '#19E68C' : '#FF4757'),
      statCard('Realized P&L', inr(S.daily.realizedPnl), S.daily.realizedPnl >= 0 ? '#19E68C' : '#FF4757'),
      statCard('W / L Today', `${S.daily.wins} / ${S.daily.losses}`, '#FFB020'),
      statCard('Active Open', String(S.activeTrades.length), '#3B9EFF'),
      statCard('Market Phase', phase.label, phase.open ? '#19E68C' : '#FFB020', true),
    ].join('');
  }

  renderTradeSetupCard('NIFTY', '#trNiftyBox', '#trNiftyGate');
  renderTradeSetupCard('BANKNIFTY', '#trBnfBox', '#trBnfGate');

  const actCount = $('#trActiveCount');
  if (actCount) actCount.textContent = String(S.activeTrades.length);
  const actBox = $('#trActiveBox');
  if (actBox) {
    actBox.innerHTML = S.activeTrades.length
      ? S.activeTrades
          .map((t) => {
            const live = S.quotes[t.symboltoken]?.ltp ?? t.livePrice;
            const pnl = Math.round((live - t.entryPrice) * t.quantity);
            return `<div class="sig act">
              <div class="sh">
                <span class="dir" style="color:#19E68C">${esc(t.side.replace('_', ' '))} · ${esc(t.tradingsymbol)}</span>
                <span class="pill">${t.status} · ${t.lots} lot (${t.quantity} qty)</span>
              </div>
              <div class="lvl">
                <div><i>Entry</i><b class="mono">${fmt(t.entryPrice, 2)}</b></div>
                <div><i>Live</i><b class="mono">${fmt(live, 2)}</b></div>
                <div><i>SL (Trail)</i><b class="mono" style="color:#FF4757">${fmt(t.slPrice, 2)}</b></div>
                <div><i>T2</i><b class="mono" style="color:#00F5D0">${fmt(t.t2Price, 2)}</b></div>
              </div>
              <div style="display:flex;justify-content:space-between;align-items:center;margin-top:9px">
                <span class="mono" style="font-size:13px;color:${pnl >= 0 ? '#19E68C' : '#FF4757'}">Live P&L: ${inr(pnl)}</span>
                <button class="btn sm dg" data-close-live="${esc(t.id)}">⏹ Square-Off Exit</button>
              </div>
            </div>`;
          })
          .join('')
      : '<div class="empty">Koi open intraday option position nahi hai.</div>';
  }

  const rmsBox = $('#trRmsBox');
  if (rmsBox) {
    const r = S.portfolio.rms;
    rmsBox.innerHTML = r
      ? `<div class="kv">
          <span>Available Cash</span><b class="mono" style="color:#19E68C">₹${fmt(parseFloat(r.availablecash || 0), 2)}</b>
          <span>Available Limit Margin</span><b class="mono">₹${fmt(parseFloat(r.availablelimitmargin || 0), 2)}</b>
          <span>Collateral</span><b class="mono">₹${fmt(parseFloat(r.collateral || 0), 2)}</b>
          <span>M2M Realized</span><b class="mono">₹${fmt(parseFloat(r.m2mrealized || 0), 2)}</b>
          <span>M2M Unrealized</span><b class="mono">₹${fmt(parseFloat(r.m2munrealized || 0), 2)}</b>
        </div>`
      : '<div class="empty">Angel One connect karne ke baad "Refresh Broker" dabayein.</div>';
  }

  const orders = S.portfolio.dbOrders.length ? S.portfolio.dbOrders : S.portfolio.orderBook;
  const bookCount = $('#trBookCount');
  if (bookCount) bookCount.textContent = `${orders.length} records`;
  const tb = $('#trOrderTable tbody');
  if (tb) {
    tb.innerHTML = orders.length
      ? orders
          .map((o: any) => {
            const sym = o.tradingsymbol || '—';
            const side = o.side || o.transactiontype || '—';
            const qty = o.quantity || '—';
            const px = o.fill_price ?? o.averageprice ?? o.requested_price ?? o.price;
            const slT2 = o.sl_price ? `${fmt(o.sl_price, 1)} / ${fmt(o.t2_price, 1)}` : '—';
            const bSt = o.broker_status || o.orderstatus || '—';
            const st = o.status || o.orderstatus || '—';
            const pnl = o.pnl != null ? inr(o.pnl) : '—';
            return `<tr>
              <td class="mono">${o.created_at ? getIstParts(o.created_at).hms : esc(o.updatetime || '—')}</td>
              <td class="mono">${esc(sym)}</td>
              <td style="color:#19E68C">${esc(side)}</td>
              <td class="mono">${esc(qty)}</td>
              <td class="mono">${px != null ? fmt(Number(px), 2) : '—'}</td>
              <td class="mono">${slT2}</td>
              <td><span class="pill">${esc(bSt)}</span></td>
              <td><span class="pill">${esc(st)}</span></td>
              <td class="mono" style="color:${(o.pnl || 0) >= 0 ? '#19E68C' : '#FF4757'}">${pnl}</td>
              <td class="mono" style="font-size:10px">${esc(o.broker_order_id || o.orderid || '')}</td>
            </tr>`;
          })
          .join('')
      : '<tr><td colspan="10" class="empty">Aaj abhi tak koi order place nahi hua.</td></tr>';
  }
}

function renderDeskTab() {
  const host = $('#regimes');
  if (host) {
    host.innerHTML = KEYS.map((k) => {
      const ev = S.evals[k];
      const l1 = ev?.l1;
      const exp = ev?.exp;
      const mom = ev?.mom;
      const u = S.master?.u?.[k];
      const iq = u ? S.quotes[u.indexToken] : null;
      const sp = iq?.ltp;
      const prev = iq?.close;
      const chg = sp && prev ? (sp / prev - 1) * 100 : null;
      return `<div class="card reg">
        <div class="rh">
          <div><div class="rn">${k}</div><div class="px mono">${fmt(sp, 2)}</div>
          <div class="cg mono ${chg == null ? 'fl' : chg >= 0 ? 'up' : 'dn'}">${chg == null ? 'DATA REQUIRED' : `${sgn(chg, 2)}% (${sgn(sp! - prev!, 2)})`}</div></div>
          <div style="text-align:right"><span class="pill"><i class="dot ${S.connected && l1?.gate?.ok ? 'l' : 'o'}"></i>${S.connected ? (l1?.gate?.snapshot ? 'SNAPSHOT' : l1?.gate?.ok ? 'LIVE OK' : 'GATE FAIL') : 'OFFLINE'}</span>
          <div class="mono" style="font-size:10px;color:var(--ink3);margin-top:6px">${l1?.gate?.ageSec != null ? `tick ${Math.round(l1.gate.ageSec)}s` : 'no tick'}</div></div>
        </div>
        <div class="mets">
          <div class="met"><i>Fut LTP</i><b class="mono">${fmt(l1?.px, 2)}</b></div>
          <div class="met"><i>VWAP</i><b class="mono">${fmt(l1?.vwap, 2)}</b></div>
          <div class="met"><i>Momentum</i><b class="mono">${mom?.ok ? `${mom.score}/100` : '—'}</b></div>
          <div class="met"><i>Regime</i><b style="color:${l1?.regime === 'BULL' ? '#19E68C' : l1?.regime === 'BEAR' ? '#FF4757' : '#FFB020'}">${l1?.regime || '—'}</b></div>
          <div class="met"><i>Net GEX</i><b class="mono">${exp?.ok ? `${(exp.netGex / 1e7).toFixed(2)}Cr` : '—'}</b></div>
          <div class="met"><i>Net DEX</i><b class="mono">${exp?.ok ? `${(exp.netDex / 1e7).toFixed(2)}Cr` : '—'}</b></div>
        </div>
        <div class="gate ${!S.connected ? 'id' : l1?.gate?.snapshot ? 'sn' : l1?.gate?.ok ? 'ok' : 'no'}">
          ${!S.connected ? 'Offline — Angel One connect karein.' : l1?.gate?.ok ? `✓ Gate pass · Chain ${Math.round(l1.gate.coverage * 100)}%` : `⚠ ${l1?.gate?.reasons?.join(' · ') || 'No data'}`}
        </div>
      </div>`;
    }).join('');
  }

  const ev = S.evals[S.sym];
  const planBox = $('#planBox');
  const planTag = $('#planTag');
  if (planBox && planTag) {
    if (!ev || !ev.l1.gate.ok) {
      planTag.textContent = 'DATA REQUIRED';
      planTag.className = 'tag rq';
      planBox.innerHTML = `<div class="empty">${S.connected ? esc(ev?.l1?.gate?.reasons?.join(' · ') || 'Waiting quotes…') : 'Angel One connect karein.'}</div>`;
    } else {
      const fired = ev.strats.filter((s) => s.state === 'FIRE' && s.plan?.ok).sort((a, b) => b.score - a.score);
      const plan =
        fired[0]?.plan ||
        (ev.cons.side
          ? buildOptionBuyPlan(S.sym, ev.l1, ev.exp, ev.mom, ev.cons, {
              minConf: S.cfg.minConf,
              riskPerTrade: S.cfg.riskPerTrade,
              maxLotsPerTrade: S.cfg.maxLotsPerTrade,
              slMult: S.cfg.slMult,
              tpR: S.cfg.tpR,
              momGate: true,
              exGate: true,
              breadthGate: true,
              oiGate: true,
              minOptionPremium: 12,
              maxSpreadPct: 2.5,
            })
          : null);
      planTag.textContent = plan?.ok ? `${plan.strategy} · READY` : 'NO SETUP';
      planTag.className = `tag ${plan?.ok ? 'ob' : 'de'}`;
      planBox.innerHTML = `
        <div class="plan">
          <div class="planhd">
            <div><div class="bigside" style="color:${plan?.ok ? '#19E68C' : '#A2BCD8'}">${plan?.ok ? `${plan.side.replace('_', ' ')} ${S.sym} ${plan.strike}` : `WAIT · ${S.sym}`}</div>
            <div class="mono" style="font-size:11px;color:var(--ink3)">${ev.l1.regime} · ${ev.exp.regime} · Mom ${ev.mom.ok ? ev.mom.score : '—'} · Agree ${Math.round(ev.cons.agree)}%</div></div>
            <div style="text-align:right"><div class="mono" style="font-size:26px;font-weight:700;color:#00F5D0">${plan?.ok ? plan.score : '—'}</div><div style="font-size:9px;color:var(--ink3)">SCORE</div></div>
          </div>
          ${
            plan?.ok
              ? `<div class="lvl">
                  <div><i>Entry</i><b class="mono">${fmt(plan.entryLo, 1)}–${fmt(plan.entryHi, 1)}</b></div>
                  <div><i>SL</i><b class="mono" style="color:#FF4757">${fmt(plan.sl, 2)}</b></div>
                  <div><i>T1</i><b class="mono" style="color:#CCFF33">${fmt(plan.t1, 2)}</b></div>
                  <div><i>T2</i><b class="mono" style="color:#00F5D0">${fmt(plan.t2, 2)}</b></div>
                </div>`
              : `<div class="note" style="margin-top:10px">${esc(ev.cons.why.join(' · '))}</div>`
          }
        </div>
      `;
    }
  }

  const whyBox = $('#whyBox');
  const whyTag = $('#whyTag');
  if (whyBox && whyTag && ev) {
    const items: Array<{ t: string; d: string; sev: 'good' | 'warn' | 'bad' }> = [];
    if (!S.connected) items.push({ t: 'Offline', d: 'Angel One session disconnected.', sev: 'bad' });
    else if (!ev.l1.gate.ok) items.push({ t: 'Data Gate', d: ev.l1.gate.reasons.join(' · '), sev: 'bad' });
    if (ev.cons.why.length) items.push({ t: 'Consensus', d: ev.cons.why.join(' · '), sev: ev.cons.side ? 'good' : 'warn' });
    ev.cons.conflicts.forEach((c) => items.push({ t: 'Conflict', d: c, sev: 'warn' }));
    whyTag.textContent = items.some((x) => x.sev === 'bad') ? 'BLOCKED' : items.some((x) => x.sev === 'warn') ? 'CAUTION' : 'CLEAR';
    whyBox.innerHTML = items.map((r) => `<div class="diag ${r.sev}" style="margin-bottom:8px"><b>${esc(r.t)}</b><span>${esc(r.d)}</span></div>`).join('');
  }

  const brEl = $('#breadth');
  const brPill = $('#brPill');
  const pcEv = S.evals[S.pcSym];
  if (brEl && brPill) {
    const br = pcEv?.l1?.breadth || [];
    const above = pcEv?.l1?.above || 0;
    brPill.textContent = br.length ? `${above}/${br.length} above VWAP` : 'DATA REQUIRED';
    brEl.innerHTML = br.length
      ? br
          .map((b) => {
            const col = (b.chg ?? 0) >= 0 ? '#19E68C' : '#FF4757';
            return `<div class="bs"><b>${esc(b.sym)}</b><em class="mono" style="color:${col}">${sgn(b.chg, 2)}%</em><div class="mono" style="font-size:10px;color:var(--ink3)">${fmt(b.px, 2)}</div><u style="width:${clamp(Math.abs(b.chg ?? 0) * 28, 6, 100)}%;background:${col}"></u></div>`;
          })
          .join('')
      : '<div class="empty">Quotes load hone par constituent breadth dikhega.</div>';
  }

  const vcBox = $('#vcBox');
  const vcTag = $('#vcTag');
  if (vcBox && vcTag) {
    const phase = getNseMarketPhase();
    const cov = ev?.l1?.gate?.coverage ?? 0;
    vcTag.textContent = phase.open ? (cov >= 0.9 ? 'LIVE HIGH-COV' : 'LIVE PARTIAL') : phase.label;
    vcBox.innerHTML = `<div class="sg" style="grid-template-columns:1fr 1fr">
      ${statCard('Market Phase', phase.label, phase.open ? '#19E68C' : '#FFB020', true)}
      ${statCard('Chain Coverage', `${(cov * 100).toFixed(1)}%`, cov >= 0.9 ? '#19E68C' : '#FFB020')}
      ${statCard('Entry Window', phase.canEnterNewTrade ? 'OPEN (09:20-15:05)' : 'CLOSED', phase.canEnterNewTrade ? '#19E68C' : '#6E88A6', true)}
      ${statCard('Live Ticks', String(S.tickCount), '#00F5D0')}
    </div>`;
  }

  const sigCount = $('#sigCount');
  const liveSig = $('#liveSig');
  if (sigCount && liveSig) {
    sigCount.textContent = String(S.activeTrades.length);
    liveSig.innerHTML = S.activeTrades.length
      ? S.activeTrades.map((t) => `<div class="sig act"><b>${esc(t.side)} ${esc(t.tradingsymbol)}</b> · Entry ${fmt(t.entryPrice, 2)} · SL ${fmt(t.slPrice, 2)} · T2 ${fmt(t.t2Price, 2)}</div>`).join('')
      : '<div class="empty">Live Trade tab me ARM karke trades monitor karein.</div>';
  }

  drawExposureChart($<HTMLCanvasElement>('#cvGex'), S.evals[S.gxSym]?.exp, 'GEX');
  drawCandlesChart($<HTMLCanvasElement>('#cvPrice'), S.candles[S.pcSym].slice(-70), { flip: S.evals[S.pcSym]?.exp?.flip ?? null });
}

function renderMomentumTab() {
  const ev = S.evals[S.momSym];
  const mom = ev?.mom;
  const exp = ev?.exp;
  const tag = $('#momTag');
  if (tag) tag.textContent = mom?.ok ? mom.label : 'DATA REQUIRED';

  const statsEl = $('#momStats');
  const gridEl = $('#momGrid');
  const sqBox = $('#squeezeBox');
  const skewTb = $('#skewTable tbody');
  if (!statsEl || !gridEl || !sqBox || !skewTb) return;

  if (!mom?.ok || !mom.parts) {
    statsEl.innerHTML = statCard('Status', 'DATA REQUIRED', '#FF4757', true);
    gridEl.innerHTML = '<div class="empty">Angel One connect karne ke baad momentum calculate hoga.</div>';
    sqBox.innerHTML = '<div class="empty">Data required</div>';
    skewTb.innerHTML = '<tr><td colspan="6" class="empty">Data required</td></tr>';
    return;
  }

  const p = mom.parts;
  statsEl.innerHTML = [
    statCard('Composite', `${mom.score}/100`, mom.score > 60 ? '#19E68C' : mom.score < 40 ? '#FF4757' : '#FFB020'),
    statCard('Signal', mom.label, mom.score > 60 ? '#19E68C' : mom.score < 40 ? '#FF4757' : '#FFB020', true),
    statCard('GEX/DEX', String(p.gex.v), '#3B9EFF'),
    statCard('Delta Flow', String(p.flow.v), '#CCFF33'),
    statCard('Squeeze', String(p.squeeze.v), '#FF2E88'),
    statCard('Vanna', String(p.vanna.v), '#C084FC'),
    statCard('IV Skew', String(p.skew.v), '#FFB020'),
  ].join('');

  const items = [
    { n: '1 · Net GEX/DEX', v: p.gex.v, c: '#3B9EFF', d: `${(p.gex.raw / 1e7).toFixed(2)} Cr` },
    { n: '2 · Delta Flow', v: p.flow.v, c: '#CCFF33', d: `Bias ${sgn(p.flow.norm * 100, 1)}%` },
    { n: '3 · Gamma Squeeze', v: p.squeeze.v, c: '#FF2E88', d: `Max OI ${p.squeeze.maxOi ?? '—'}` },
    { n: '4 · Vanna', v: p.vanna.v, c: '#C084FC', d: p.vanna.ivRising ? 'IV Rising' : 'IV Flat/Down' },
    { n: '5 · IV Skew', v: p.skew.v, c: '#FFB020', d: `Skew ${sgn(p.skew.raw * 100, 2)}%` },
    { n: '6 · Composite', v: mom.score, c: '#00F5D0', d: mom.label },
  ];
  gridEl.innerHTML = items
    .map(
      (it) => `<div class="momcard"><h4><span>${esc(it.n)}</span></h4><div class="val mono" style="color:${it.c}">${it.v}</div><div class="gauge"><div style="width:${clamp(it.v, 0, 100)}%;background:${it.c}"></div></div><div class="sub">${esc(it.d)}</div></div>`
    )
    .join('');

  sqBox.innerHTML = `<div class="sg" style="grid-template-columns:1fr 1fr">${statCard('Squeeze', `${p.squeeze.v}/100`, '#FF2E88')}${statCard('Max Call OI', String(p.squeeze.maxOi ?? '—'), '#FFB020')}</div>
    <div style="margin-top:10px">${[
      ['Call OI Conc', p.squeeze.comps[0], 30],
      ['Gamma Trend', p.squeeze.comps[1], 30],
      ['PCR Delta', p.squeeze.comps[2], 20],
      ['Wall Proximity', p.squeeze.comps[3], 20],
    ]
      .map(
        (x) => `<div style="margin-bottom:8px"><div style="display:flex;justify-content:space-between;font-size:11px"><span>${x[0]}</span><span class="mono">${Number(x[1]).toFixed(1)}/${x[2]}</span></div><div class="sbar"><div style="width:${clamp((Number(x[1]) / Number(x[2])) * 100, 2, 100)}%"></div></div></div>`
      )
      .join('')}</div>`;

  const rows = exp?.ok ? exp.rows : [];
  skewTb.innerHTML = rows.length
    ? rows
        .map((r) => {
          const sk = r.ivC > 0 ? (r.ivP - r.ivC) / ((r.ivP + r.ivC) / 2) : 0;
          const col = sk > 0.05 ? '#FF4757' : sk < -0.05 ? '#19E68C' : '#6E88A6';
          return `<tr><td class="stk mono">${r.k}</td><td class="mono">${(r.ivC * 100).toFixed(1)}</td><td class="mono">${(r.ivP * 100).toFixed(1)}</td><td class="mono" style="color:${col}">${sgn(sk * 100, 2)}%</td><td class="mono">${((r.ivP - r.ivC) * 100).toFixed(2)}</td><td style="color:${col}">${sk > 0.05 ? 'Put Fear' : sk < -0.05 ? 'Call Greed' : 'Balanced'}</td></tr>`;
        })
        .join('')
    : '<tr><td colspan="6" class="empty">No data</td></tr>';

  const mh = S.momHist[S.momSym];
  drawLineSeriesChart(
    $<HTMLCanvasElement>('#cvMom'),
    [
      { label: 'Composite', color: '#00F5D0', values: mh.map((x) => x.score) },
      { label: 'GEX', color: '#3B9EFF', values: mh.map((x) => x.gex) },
      { label: 'Flow', color: '#CCFF33', values: mh.map((x) => x.flow) },
      { label: 'Squeeze', color: '#FF2E88', values: mh.map((x) => x.sq) },
    ],
    'Momentum history build ho raha hai…',
    { min: 0, max: 100 }
  );
}

function renderExpoTab() {
  const ev = S.evals[S.exSym];
  const g = ev?.exp;
  const stats = $('#exStats');
  const tb = $('#exTable tbody');
  if (!stats || !tb) return;

  if (!g?.ok) {
    stats.innerHTML = statCard('Status', 'DATA REQUIRED', '#FF4757', true);
    tb.innerHTML = '<tr><td colspan="11" class="empty">DATA REQUIRED</td></tr>';
    drawExposureChart($<HTMLCanvasElement>('#cvExpo'), null, S.exMetric);
    drawScenarioChart($<HTMLCanvasElement>('#cvScen'), [], 0);
    return;
  }

  stats.innerHTML = [
    statCard('Net GEX', `${(g.netGex / 1e7).toFixed(2)} Cr`, g.netGex >= 0 ? '#19E68C' : '#FF4757'),
    statCard('Net DEX (1%)', `${(g.netDex / 1e7).toFixed(2)} Cr`, g.netDex >= 0 ? '#19E68C' : '#FF4757'),
    statCard('Net VEX', `${(g.netVex / 1e7).toFixed(3)} Cr`, '#C084FC'),
    statCard('Net CHEX', `${(g.netChex / 1e7).toFixed(3)} Cr`, '#CCFF33'),
    statCard('γ Flip', String(g.flip ?? '—'), '#FF2E88'),
    statCard('Max Pain', String(g.maxPain ?? '—'), '#FFB020'),
    statCard('Forward (Parity)', fmt(g.forward, 2), '#4FE8FF', true),
    statCard('Lot / DTE', `${g.lot} / ${g.dte.toFixed(1)}d`, '#3B9EFF', true),
  ].join('');

  $('#exPcr')!.textContent = `PCR ${ev?.l1?.pcr != null ? ev.l1.pcr.toFixed(3) : '—'}`;
  tb.innerHTML = g.scored
    .slice(0, 26)
    .map(
      (r) => `<tr><td class="stk mono">${r.k}</td><td class="mono" style="color:#00F5D0">${r.score}</td><td class="mono" style="color:${r.gex >= 0 ? '#19E68C' : '#FF4757'}">${(r.gex / 1e7).toFixed(2)}</td><td class="mono">${(r.dex / 1e7).toFixed(2)}</td><td class="mono" style="color:#C084FC">${(r.vex / 1e7).toFixed(3)}</td><td class="mono" style="color:#CCFF33">${(r.chex / 1e7).toFixed(3)}</td><td class="mono">${r.gC.toFixed(5)}</td><td class="mono">${r.gP.toFixed(5)}</td><td class="mono">${(r.ivC * 100).toFixed(1)}/${(r.ivP * 100).toFixed(1)}</td><td class="mono">${sgn(r.flow * 100, 0)}%</td><td>${r.role}</td></tr>`
    )
    .join('');

  drawExposureChart($<HTMLCanvasElement>('#cvExpo'), g, S.exMetric);
  const pts = scenarioSweep(g, S.exMetric, S.cfg.scenarioSpanPct, 41);
  drawScenarioChart($<HTMLCanvasElement>('#cvScen'), pts, g.spot);
}

function buildLocalSurface(k: UnderlyingSymbol) {
  const u = S.master?.u?.[k];
  if (!u) return null;
  const spot = S.quotes[u.indexToken]?.ltp || S.quotes[u.futs[0]?.token]?.ltp;
  if (!spot) return null;
  const futLtp = S.quotes[u.futs[0]?.token]?.ltp ?? null;
  const atm = Math.round(spot / u.step) * u.step;

  const byExp: any[] = [];
  const matrix: Array<{ exp: number; rows: Record<number, number> }> = [];
  const strikesSet = new Set<number>();

  for (const exp of u.exps.slice(0, 4)) {
    const T = yearsToExpiry(exp);
    const pool = u.opts.filter((o) => o.expMs === exp && Math.abs(o.k - atm) <= 8 * u.step);
    const map = new Map<number, { k: number; ce: any; pe: any }>();
    for (const o of pool) {
      let row = map.get(o.k);
      if (!row) {
        row = { k: o.k, ce: null, pe: null };
        map.set(o.k, row);
      }
      const q = S.quotes[o.token];
      if (!q || !(q.ltp > 0)) continue;
      const leg = {
        token: o.token,
        symbol: o.symbol,
        strike: o.k,
        type: o.type,
        lot: o.lot,
        ltp: q.ltp,
        close: q.close,
        oi: q.oi,
        doi: q.oi != null && q.oiPrev != null ? q.oi - q.oiPrev : null,
        vol: q.vol,
        atp: q.atp,
        bid: q.bid,
        ask: q.ask,
        tbq: q.tbq,
        tsq: q.tsq,
        volAvg: null,
        ageMs: Date.now() - q.at,
        src: q.src,
      };
      if (o.type === 'CE') row.ce = leg;
      else row.pe = leg;
    }

    const rows = Array.from(map.values());
    const expSum = computeExposureSummary(rows, spot, T, u.lot, futLtp, null, {
      flowWeight: S.cfg.flowWeight,
      focus: S.cfg.focus,
      signMode: S.cfg.signMode,
      scenarioSpanPct: S.cfg.scenarioSpanPct,
    });
    const rm: Record<number, number> = {};
    let oiC = 0;
    let oiP = 0;
    for (const r of expSum.rows) {
      rm[r.k] = r.gex;
      oiC += r.oiC;
      oiP += r.oiP;
      strikesSet.add(r.k);
    }
    byExp.push({
      exp,
      dte: T * 365,
      n: expSum.n,
      cg: expSum.callGex,
      pg: expSum.putGex,
      net: expSum.netGex,
      oiC,
      oiP,
      pcr: oiC > 0 ? oiP / oiC : null,
      regime: expSum.netGex >= 0 ? 'POSITIVE' : 'NEGATIVE',
    });
    matrix.push({ exp, rows: rm });
  }

  return {
    byExp,
    matrix,
    strikes: Array.from(strikesSet).sort((a, b) => a - b),
    total: byExp.reduce((a, e) => a + e.net, 0),
    spot,
  };
}

function renderSurfaceTab() {
  const sf = buildLocalSurface(S.sfSym);
  S.surface[S.sfSym] = sf;
  const stats = $('#sfStats');
  const tb = $('#sfTable tbody');
  const hm = $('#hmBox');
  const cvExp = $<HTMLCanvasElement>('#cvExp');
  if (!stats || !tb || !hm) return;

  if (!sf || !sf.byExp.length) {
    stats.innerHTML = statCard('Status', S.connected ? 'Building / Click Fetch' : 'Connect Angel One', '#FFB020', true);
    tb.innerHTML = '<tr><td colspan="9" class="empty">Fetch &amp; Build Surface dabayein (multi-expiry quotes fetch honge).</td></tr>';
    hm.innerHTML = '<div class="empty">Data required</div>';
    if (cvExp) drawExpiryBarChart(cvExp, [], expiryIsoIst);
    return;
  }

  stats.innerHTML = [
    statCard('Expiries', String(sf.byExp.length), '#3B9EFF'),
    statCard('Total Net GEX', `${(sf.total / 1e7).toFixed(2)} Cr`, sf.total >= 0 ? '#19E68C' : '#FF4757'),
    statCard('Spot', fmt(sf.spot, 2), '#C084FC'),
    statCard('Strikes', String(sf.strikes.length), '#FFB020'),
  ].join('');

  $('#sfTot')!.textContent = `Total ${(sf.total / 1e7).toFixed(2)} Cr`;
  tb.innerHTML = sf.byExp
    .map(
      (e) => `<tr><td class="mono">${expiryIsoIst(e.exp)}</td><td class="mono">${e.dte.toFixed(1)}</td><td class="mono">${e.n}</td><td class="mono" style="color:#19E68C">${(e.cg / 1e7).toFixed(2)}</td><td class="mono" style="color:#FF4757">${(e.pg / 1e7).toFixed(2)}</td><td class="mono">${(e.net / 1e7).toFixed(2)}</td><td class="mono">${kk(e.oiC)}/${kk(e.oiP)}</td><td class="mono">${e.pcr != null ? e.pcr.toFixed(2) : '—'}</td><td>${e.regime}</td></tr>`
    )
    .join('');

  if (cvExp) drawExpiryBarChart(cvExp, sf.byExp, expiryIsoIst);

  if (sf.strikes.length) {
    const mxAbs = Math.max(1, ...sf.matrix.flatMap((m) => Object.values(m.rows).map(Math.abs)));
    let html = `<div class="hm" style="grid-template-columns:64px repeat(${sf.strikes.length},minmax(18px,1fr))"><div></div>`;
    sf.strikes.forEach((s, i) => {
      html += `<div style="font-size:8px;color:var(--ink3);text-align:center">${i % 2 === 0 ? String(s).slice(-3) : ''}</div>`;
    });
    for (const m of sf.matrix) {
      html += `<div style="font-size:9px;color:var(--ink2);display:flex;align-items:center">${expiryIsoIst(m.exp).slice(5)}</div>`;
      for (const s of sf.strikes) {
        const v = m.rows[s] || 0;
        const norm = v / mxAbs;
        const col =
          v > 0
            ? `rgba(25,230,140,${0.15 + Math.abs(norm) * 0.75})`
            : v < 0
            ? `rgba(255,71,87,${0.15 + Math.abs(norm) * 0.75})`
            : 'rgba(30,48,80,.4)';
        html += `<div class="hmcell" style="background:${col}" title="${s} · ${expiryIsoIst(m.exp)} · ${(v / 1e7).toFixed(2)} Cr">${Math.abs(norm) > 0.35 ? (v / 1e7).toFixed(1) : ''}</div>`;
      }
    }
    hm.innerHTML = html + '</div>';
  }
}

function renderStratTab() {
  const ev = S.evals[S.stSym];
  const strats = ev?.strats || [];
  const fired = strats.filter((s) => s.state === 'FIRE');
  const armed = strats.filter((s) => s.state === 'ARMED');
  $('#stratTag')!.textContent = fired.length ? `${fired.length} FIRING` : armed.length ? `${armed.length} ARMED` : 'WATCHING';
  $('#stStats')!.innerHTML = [
    statCard('Firing', String(fired.length), fired.length ? '#CCFF33' : '#6E88A6'),
    statCard('Armed', String(armed.length), '#FFB020'),
    statCard('Regime', ev?.l1?.regime || '—', '#19E68C', true),
    statCard('Momentum', ev?.mom?.ok ? String(ev.mom.score) : '—', '#00F5D0'),
  ].join('');
  $('#stratGrid')!.innerHTML = strats.length
    ? strats
        .map((x) => {
          const col = x.state === 'FIRE' ? '#CCFF33' : x.state === 'ARMED' ? '#FFB020' : x.state === 'BLOCKED' ? '#FF4757' : '#6E88A6';
          return `<div class="stratcard ${x.state === 'FIRE' ? 'fire' : x.state === 'ARMED' ? 'pass' : ''}">
            <h4><span style="color:${col}">●</span> ${esc(x.name)}<span class="pill" style="margin-left:auto;color:${col}">${x.state} ${x.score}</span></h4>
            <p>${esc(x.desc)}</p>
            <div style="margin-top:8px">${x.conds
              .map(
                (c) => `<div class="cond"><s style="background:${c.ok ? '#19E68C' : '#4A5D74'}"></s><span>${esc(c.t)}</span><em class="mono" style="margin-left:auto;color:var(--ink3)">${esc(c.v)}</em></div>`
              )
              .join('')}</div>
            ${
              x.plan?.ok
                ? `<div style="margin-top:9px;display:flex;gap:6px;flex-wrap:wrap"><span class="pill mono">${x.plan.side.replace('_', ' ')} ${x.plan.strike} @ ₹${fmt(x.plan.entry, 1)}</span><button class="btn sm pri" data-buy-strat="${S.stSym}|${x.id}">⚡ Live Execute</button></div>`
                : ''
            }
          </div>`;
        })
        .join('')
    : '<div class="empty">Angel One connect karein.</div>';
  $('#fireN')!.textContent = String(fired.length);
  $('#fireList')!.innerHTML = fired.length
    ? fired
        .map(
          (x) => `<div class="sig act"><b>${esc(x.name)}</b> · ${x.plan?.side} ${x.plan?.strike} @ ₹${fmt(x.plan?.entry, 2)} · SL ${fmt(x.plan?.sl, 2)} · T2 ${fmt(x.plan?.t2, 2)}</div>`
        )
        .join('')
    : '<div class="empty">Abhi koi strategy FIRE state me nahi hai.</div>';
}

function renderChainTab() {
  const k = S.chSym;
  const ev = S.evals[k];
  const l1 = ev?.l1;
  const exp = ev?.exp;
  const expMs = activeExpiryMs(S.master, k, S.cfg.expIdx);
  $('#expPill')!.textContent = `EXP ${expMs ? expiryIsoIst(expMs) : '—'}`;
  $('#chAge')!.textContent = l1?.gate?.ageSec != null ? `age ${Math.round(l1.gate.ageSec)}s` : 'no tick';
  $('#chTag')!.textContent = l1?.gate?.ok ? (l1.gate.snapshot ? 'CLOSED SNAPSHOT' : 'OBSERVED LIVE') : 'DATA REQUIRED';

  let rows = (l1?.rows || []).slice();
  const atm = l1?.atm;
  const step = S.master?.u?.[k]?.step || 50;
  if (S.chF === 'near' && atm != null) rows = rows.filter((r) => Math.abs(r.k - atm) <= step * 5);
  if (S.chF === 'walls' && exp?.ok) rows = rows.filter((r) => r.k === exp.callWall || r.k === exp.putWall || r.k === atm);
  if (S.chF === 'doi') {
    rows = rows
      .sort((a, b) => Math.abs(b.ce?.doi ?? 0) + Math.abs(b.pe?.doi ?? 0) - (Math.abs(a.ce?.doi ?? 0) + Math.abs(a.pe?.doi ?? 0)))
      .slice(0, 14);
  }
  if (S.chQ) rows = rows.filter((r) => String(r.k).includes(S.chQ));

  const tb = $('#chTable tbody')!;
  if (!rows.length) {
    tb.innerHTML = '<tr><td colspan="15" class="empty">DATA REQUIRED</td></tr>';
  } else {
    const mx = Math.max(1, ...rows.map((r) => Math.max(r.ce?.oi ?? 0, r.pe?.oi ?? 0)));
    const T = exp?.T || 2 / 365;
    const F = exp?.forward || l1?.px || l1?.spot || 0;
    const sp = l1?.spot || F;
    const cell = (l: any, side: 'CE' | 'PE') => {
      if (!l || l.ltp == null) return '<td class="mono fl">—</td>'.repeat(6);
      const chg = l.close > 0 ? (l.ltp / l.close - 1) * 100 : null;
      const iv = sp > 0 && F > 0 ? solveImpliedVol(l.ltp, sp, F, l.strike, T, side) : null;
      return `<td class="mono">${fmt(l.ltp, 2)}</td>
        <td class="mono ${chg == null ? 'fl' : chg >= 0 ? 'up' : 'dn'}">${chg == null ? '—' : sgn(chg, 1)}</td>
        <td class="mono rel"><span class="bar" style="right:0;width:${((l.oi || 0) / mx) * 70}%;background:${side === 'CE' ? '#FF4757' : '#19E68C'}"></span>${kk(l.oi)}</td>
        <td class="mono">${l.doi != null ? kk(l.doi) : '—'}</td>
        <td class="mono">${kk(l.vol)}</td>
        <td class="mono" style="color:#C084FC">${iv ? (iv * 100).toFixed(1) : '—'}</td>`;
    };
    tb.innerHTML = rows
      .map((r) => {
        const strd = r.ce?.ltp != null && r.pe?.ltp != null ? r.ce.ltp + r.pe.ltp : null;
        return `<tr class="${r.k === atm ? 'atm' : ''}" data-strike="${r.k}"><td class="stk mono">${r.k}</td>${cell(r.ce, 'CE')}${cell(r.pe, 'PE')}<td class="mono" style="color:#00F5D0">${fmt(strd, 2)}</td><td>${r.k === exp?.callWall ? 'CALL WALL' : r.k === exp?.putWall ? 'PUT WALL' : '—'}</td></tr>`;
      })
      .join('');
  }

  const rangeBox = $('#rangeBox');
  if (rangeBox) {
    if (l1?.spot && l1?.straddle != null) {
      const prem = l1.straddle;
      const vwap = getLocalStraddleVwap(k);
      const pctMove = (prem / l1.spot) * 100;
      rangeBox.innerHTML = `<div class="sg" style="grid-template-columns:1fr 1fr">
        ${statCard('Spot', fmt(l1.spot, 2), '#C084FC')}
        ${statCard('ATM Straddle', `₹${fmt(prem, 2)}`, '#00F5D0')}
        ${statCard('Upper Band', fmt(l1.spot + prem, 1), '#19E68C')}
        ${statCard('Lower Band', fmt(l1.spot - prem, 1), '#FF4757')}
        ${statCard('Straddle VWAP', vwap != null ? `₹${fmt(vwap, 2)}` : '—', '#FFB020')}
        ${statCard('Implied Move', `±${pctMove.toFixed(2)}%`, '#3B9EFF')}
      </div>`;
    } else if (l1?.spot) {
      rangeBox.innerHTML = `<div class="kv"><span>Spot</span><b class="mono">${fmt(l1.spot, 2)}</b><span>ATM Strike</span><b class="mono">${atm ?? '—'}</b><span>Status</span><b style="color:#FFB020">Awaiting CE/PE LTP</b></div>`;
    } else {
      rangeBox.innerHTML = '<div class="empty">Angel One live connection ke baad Expected Range show hogi.</div>';
    }
  }

  const strSeries = getActiveStraddleSeries(k);
  const strVwap = getLocalStraddleVwap(k);
  const strPill = $('#strPill');
  if (strPill) {
    strPill.textContent = strSeries.length
      ? `${strSeries.length} bars · ${strVwap != null ? `VWAP ₹${fmt(strVwap, 1)}` : 'Live'} · ATM ₹${fmt(l1?.straddle, 1)}`
      : l1?.straddle != null
      ? `Spot ATM ₹${fmt(l1.straddle, 1)}`
      : 'DATA REQUIRED';
  }
  drawStraddleChart($<HTMLCanvasElement>('#cvStr'), strSeries, strVwap);

  const oiBox = $('#oiChgBox');
  if (oiBox) {
    if (l1 && (l1.rows.length || l1.ceOi || l1.peOi)) {
      const netDelta = l1.peD - l1.ceD;
      oiBox.innerHTML = `<div class="kv">
        <span>CE Total OI</span><b class="mono">${kk(l1.ceOi)}</b>
        <span>PE Total OI</span><b class="mono">${kk(l1.peOi)}</b>
        <span>Chain PCR (PE/CE)</span><b class="mono">${l1.pcr != null ? l1.pcr.toFixed(2) : '—'}</b>
        <span>Call Wall / Put Wall</span><b class="mono">${exp?.callWall ?? '—'} / ${exp?.putWall ?? '—'}</b>
        <span>Call ΔOI Total</span><b class="mono" style="color:#FF4757">${kk(l1.ceD)}</b>
        <span>Put ΔOI Total</span><b class="mono" style="color:#19E68C">${kk(l1.peD)}</b>
        <span>Net Pressure (PE−CE ΔOI)</span><b class="mono" style="color:${netDelta >= 0 ? '#19E68C' : '#FF4757'}">${kk(netDelta)}</b>
        <span>Futures OI Buildup</span><b>${esc(l1.buildup)}</b>
      </div>`;
    } else {
      oiBox.innerHTML = '<div class="empty">OI Chain Extract data awaiting quotes...</div>';
    }
  }
  drawOIChart($<HTMLCanvasElement>('#cvOI'), exp);
}

function renderScreenTab() {
  const ev = S.evals[S.scSym];
  const g = ev?.exp;
  const rows: any[] = [];
  if (g?.ok) {
    for (const r of g.rows) {
      for (const sd of ['ce', 'pe'] as const) {
        if (S.cfg.scSide !== 'all' && S.cfg.scSide !== sd.toUpperCase()) continue;
        const l = r[sd];
        if (!l || l.ltp == null) continue;
        const iv = sd === 'ce' ? r.ivC : r.ivP;
        const gex = sd === 'ce' ? r.cgex : r.pgex;
        const doi = l.doi || 0;
        const vol = l.vol || 0;
        if (Math.abs(gex) / 1e7 < S.cfg.scGex || vol < S.cfg.scVol || Math.abs(doi) < S.cfg.scDoi || iv * 100 > S.cfg.scIv) continue;
        rows.push({
          sym: l.symbol,
          side: sd.toUpperCase(),
          k: r.k,
          ltp: l.ltp,
          iv,
          delta: sd === 'ce' ? r.deltaC : r.deltaP,
          gamma: sd === 'ce' ? r.gC : r.gP,
          vega: sd === 'ce' ? r.vegaC : r.vegaP,
          theta: sd === 'ce' ? r.thetaC : r.thetaP,
          oi: l.oi || 0,
          doi,
          vol,
          gex,
        });
      }
    }
  }
  $('#scStats')!.innerHTML = [
    statCard('Matches', String(rows.length), '#00F5D0'),
    statCard('Calls', String(rows.filter((x) => x.side === 'CE').length), '#FF4757'),
    statCard('Puts', String(rows.filter((x) => x.side === 'PE').length), '#19E68C'),
  ].join('');
  $('#scTable tbody')!.innerHTML = rows.length
    ? rows
        .slice(0, 60)
        .map(
          (r) => `<tr><td class="mono" style="font-size:10px">${esc(r.sym)}</td><td>${r.side}</td><td class="stk mono">${r.k}</td><td class="mono">${fmt(r.ltp, 2)}</td><td class="mono">${(r.iv * 100).toFixed(1)}</td><td class="mono">${r.delta.toFixed(3)}</td><td class="mono">${r.gamma.toFixed(5)}</td><td class="mono">${r.vega.toFixed(2)}</td><td class="mono">${r.theta.toFixed(2)}</td><td class="mono">${kk(r.oi)}</td><td class="mono">${kk(r.doi)}</td><td class="mono">${kk(r.vol)}</td><td class="mono">${(r.gex / 1e7).toFixed(2)}</td></tr>`
        )
        .join('')
    : '<tr><td colspan="13" class="empty">No matching contracts</td></tr>';

  // Unusual Volume Activity table (uses rolling average when distinct, else chain median & Vol/OI turnover)
  const ua: Array<{ sym: string; vol: number; avg: number; rt: number; doi: number; src: string }> = [];
  if (g?.ok) {
    const vols = g.rows
      .flatMap((r) => [r.ce?.vol || 0, r.pe?.vol || 0])
      .filter((v) => v > 0)
      .sort((a, b) => a - b);
    const medVol = vols.length ? vols[Math.floor(vols.length / 2)] : 0;
    for (const r of g.rows) {
      for (const sd of ['ce', 'pe'] as const) {
        const l = r[sd];
        if (!l?.vol || l.vol <= 0) continue;
        const distinctRoll = l.volAvg && l.volAvg > 0 && Math.abs(l.volAvg - l.vol) > 1 ? l.volAvg : 0;
        const baseline = distinctRoll || medVol;
        if (!baseline) continue;
        const rt = l.vol / baseline;
        const volOi = l.oi && l.oi > 0 ? l.vol / l.oi : 0;
        if ((rt >= 1.45 && l.vol >= 1000) || (volOi >= 1.15 && l.vol >= 5000)) {
          ua.push({
            sym: l.symbol,
            vol: l.vol,
            avg: baseline,
            rt,
            doi: l.doi || 0,
            src: distinctRoll ? 'Roll Avg' : 'Chain Med',
          });
        }
      }
    }
  }
  ua.sort((a, b) => b.rt - a.rt || b.vol - a.vol);
  $('#uaTag')!.textContent = `${ua.length} flagged`;
  $('#uaTable tbody')!.innerHTML = ua.length
    ? ua
        .slice(0, 20)
        .map(
          (u) => `<tr><td class="mono" style="font-size:10px">${esc(u.sym)}</td><td class="mono">${kk(u.vol)}</td><td class="mono">${kk(u.avg)}</td><td class="mono" style="color:#FFD166;font-weight:700">${u.rt.toFixed(1)}×</td><td class="mono">${kk(u.doi)}</td><td>${u.doi > 0 ? 'Fresh OI' : u.doi < 0 ? 'Unwind' : 'Churn'} <small style="color:var(--ink3)">(${u.src})</small></td></tr>`
        )
        .join('')
    : '<tr><td colspan="6" class="empty">Abhi koi >1.45× volume spike detect nahi hua.</td></tr>';

  // Strike OI Delta + OI Baseline table
  const od = (ev?.l1?.rows || [])
    .slice()
    .sort((a, b) => {
      const da = Math.abs(a.ce?.doi ?? 0) + Math.abs(a.pe?.doi ?? 0);
      const db = Math.abs(b.ce?.doi ?? 0) + Math.abs(b.pe?.doi ?? 0);
      if (db !== da) return db - da;
      return (b.ce?.oi ?? 0) + (b.pe?.oi ?? 0) - ((a.ce?.oi ?? 0) + (a.pe?.oi ?? 0));
    })
    .slice(0, 20);
  $('#odTable tbody')!.innerHTML = od.length
    ? od
        .map((r) => {
          const cd = r.ce?.doi ?? 0;
          const pd = r.pe?.doi ?? 0;
          const co = r.ce?.oi ?? 0;
          const po = r.pe?.oi ?? 0;
          const hasDelta = cd !== 0 || pd !== 0;
          const net = hasDelta ? pd - cd : po - co;
          const lbl = net > 0 ? 'Support (PE+)' : net < 0 ? 'Resist (CE+)' : 'Balanced';
          return `<tr><td class="stk mono">${r.k}</td><td class="mono">${kk(cd)} <small style="color:var(--ink3)">(${kk(co)})</small></td><td class="mono">${kk(pd)} <small style="color:var(--ink3)">(${kk(po)})</small></td><td class="mono">${kk(net)}</td><td style="color:${net >= 0 ? '#19E68C' : '#FF4757'}">${lbl}</td></tr>`;
        })
        .join('')
    : '<tr><td colspan="5" class="empty">Data required</td></tr>';
}

function renderHistoryTab() {
  const snaps = S.snapshots;
  const idx = clamp(S.histSnapIdx, 0, Math.max(0, snaps.length - 1));
  S.histSnapIdx = idx;
  const hsCur = $<HTMLInputElement>('#hsCur');
  if (hsCur) {
    hsCur.max = String(Math.max(0, snaps.length - 1));
    hsCur.value = String(idx);
  }
  const activeSnap = snaps[idx];
  const lHsCur = $('#lHsCur');
  if (lHsCur) {
    lHsCur.textContent = activeSnap
      ? `Snap ${idx + 1}/${snaps.length} · ${activeSnap.underlying} ${fmt(activeSnap.spot, 1)} (${getIstParts(activeSnap.captured_at).hm})`
      : `${snaps.length} snapshots`;
  }

  $('#hsTag')!.textContent = `${snaps.length} snapshots`;
  $('#hsN')!.textContent = String(snaps.length);
  $('#hsStats')!.innerHTML = [
    statCard('Snapshots (D1)', String(snaps.length), '#00F5D0'),
    statCard('NIFTY', String(snaps.filter((s) => s.underlying === 'NIFTY').length), '#3B9EFF'),
    statCard('BANKNIFTY', String(snaps.filter((s) => s.underlying === 'BANKNIFTY').length), '#C084FC'),
  ].join('');
  $('#hsTable tbody')!.innerHTML = snaps.length
    ? snaps
        .map(
          (s, i) => `<tr style="${i === idx ? 'background:rgba(0,245,208,.07)' : ''}"><td class="mono">${getIstParts(s.captured_at).hms}</td><td>${esc(s.underlying)}</td><td class="mono">${fmt(s.spot, 2)}</td><td class="mono">${s.contracts}</td><td class="mono">${(s.coverage * 100).toFixed(1)}%</td><td class="mono">${s.net_gex_cr}</td><td class="mono">${s.gamma_flip ?? '—'}</td><td>${esc(s.regime)}</td><td>${i === idx ? '●' : ''}</td></tr>`
        )
        .join('')
    : '<tr><td colspan="9" class="empty">Capture Now dabayein (ya live market me auto-capture wait karein).</td></tr>';

  const niftyGex = snaps.filter((s) => s.underlying === 'NIFTY').reverse().map((s) => s.net_gex_cr);
  const bnfGex = snaps.filter((s) => s.underlying === 'BANKNIFTY').reverse().map((s) => s.net_gex_cr);
  drawLineSeriesChart(
    $<HTMLCanvasElement>('#cvHist'),
    [
      { label: 'NIFTY GEX (Cr)', color: '#00F5D0', values: niftyGex },
      { label: 'BANKNIFTY GEX (Cr)', color: '#C084FC', values: bnfGex },
    ],
    'D1 snapshots capture hone par timeline banega'
  );

  // Contract Greek Decomposition selector + canvas
  const symKey = (activeSnap?.underlying === 'BANKNIFTY' ? 'BANKNIFTY' : S.sym) as UnderlyingSymbol;
  const ev = S.evals[symKey] || S.evals.NIFTY || S.evals.BANKNIFTY;
  const gRows = ev?.exp?.ok ? ev.exp.rows : [];
  const cdSel = $<HTMLSelectElement>('#cdSel');
  if (cdSel) {
    if (gRows.length) {
      const atm = ev?.l1?.atm ?? gRows[Math.floor(gRows.length / 2)].k;
      const curVal = S.histStrikeSel != null && gRows.some((r) => r.k === S.histStrikeSel) ? S.histStrikeSel : atm;
      S.histStrikeSel = curVal;
      cdSel.innerHTML = gRows
        .map((r) => `<option value="${r.k}" ${r.k === curVal ? 'selected' : ''}>${symKey} ${r.k}${r.k === atm ? ' (ATM)' : ''}</option>`)
        .join('');
    } else {
      cdSel.innerHTML = '<option value="">No chain rows yet</option>';
    }
  }
  const selRow = gRows.find((r) => r.k === S.histStrikeSel) || gRows[Math.floor(gRows.length / 2)] || null;
  const spotPx = ev?.l1?.spot || 0;
  const decompBars = selRow
    ? [
        { label: 'GEX Cr', ce: +(selRow.cgex / 1e7).toFixed(3), pe: +(selRow.pgex / 1e7).toFixed(3), col: '#00F5D0' },
        {
          label: 'DEX/10 Cr',
          ce: +(((selRow.sC * selRow.deltaC * selRow.effC * spotPx * 0.01) / 1e8) || 0).toFixed(3),
          pe: +(((selRow.sP * Math.abs(selRow.deltaP) * selRow.effP * spotPx * 0.01) / 1e8) || 0).toFixed(3),
          col: '#3B9EFF',
        },
        {
          label: 'Vega Cr',
          ce: +(((selRow.sC * selRow.vegaC * selRow.effC) / 1e7) || 0).toFixed(3),
          pe: +(((selRow.sP * selRow.vegaP * selRow.effP) / 1e7) || 0).toFixed(3),
          col: '#C084FC',
        },
        {
          label: 'Theta Cr',
          ce: +(((selRow.sC * selRow.thetaC * selRow.effC) / 1e7) || 0).toFixed(3),
          pe: +(((selRow.sP * selRow.thetaP * selRow.effP) / 1e7) || 0).toFixed(3),
          col: '#FFB020',
        },
      ]
    : [];
  drawGreekDecompChart($<HTMLCanvasElement>('#cvDecomp'), decompBars);
}

function renderBacktestTab() {
  const H = S.hist;
  const hCur = $<HTMLInputElement>('#hCur');
  if (hCur) {
    hCur.max = String(Math.max(0, H.bars.length - 1));
    hCur.value = String(clamp(H.cur, 0, Math.max(0, H.bars.length - 1)));
  }
  $('#hTag')!.textContent = H.bars.length ? `${H.sym} ${H.date} · ${H.bars.length} real bars` : 'No day loaded';
  $('#lHCur')!.textContent = `${H.cur} / ${Math.max(0, H.bars.length - 1)}`;
  const done = H.trades.filter((t) => t.state !== 'ACTIVE');
  const wins = done.filter((t) => (t.R || 0) > 0).length;
  const sumR = done.reduce((a, t) => a + (t.R || 0), 0);
  const grossWin = done.filter((t) => (t.R || 0) > 0).reduce((a, t) => a + (t.R || 0), 0);
  const grossLoss = Math.abs(done.filter((t) => (t.R || 0) < 0).reduce((a, t) => a + (t.R || 0), 0));
  const pf = grossLoss > 0 ? (grossWin / grossLoss).toFixed(2) : grossWin > 0 ? '∞' : '—';
  let peak = 0;
  let maxDd = 0;
  let runEq = 0;
  for (const t of done.slice().reverse()) {
    runEq += t.R || 0;
    if (runEq > peak) peak = runEq;
    maxDd = Math.min(maxDd, runEq - peak);
  }
  $('#hStats')!.innerHTML = [
    statCard('Real Bars', String(H.bars.length), '#EEF5FF'),
    statCard('Trades', String(H.trades.length), '#3B9EFF'),
    statCard('Win Rate', done.length ? `${((wins / done.length) * 100).toFixed(1)}%` : '—', '#19E68C'),
    statCard('Total R', done.length ? sgn(sumR, 2) : '—', sumR >= 0 ? '#19E68C' : '#FF4757'),
    statCard('Profit Factor', pf, '#FFB020'),
    statCard('Max DD', done.length ? `${maxDd.toFixed(2)}R` : '—', '#FF4757'),
  ].join('');
  $('#hSigN')!.textContent = String(H.trades.length);
  $('#hTable tbody')!.innerHTML = H.trades.length
    ? H.trades
        .map(
          (t) => `<tr><td class="mono">${getIstParts(t.t).hm}</td><td>${esc(t.strategy)}</td><td>${t.side}</td><td class="mono">${fmt(t.entry, 2)}</td><td class="mono">${fmt(t.sl, 2)}</td><td class="mono">${t.exit != null ? fmt(t.exit, 2) : '—'}</td><td class="mono">${t.R != null ? sgn(t.R, 2) : '—'}</td><td>${t.state}</td></tr>`
        )
        .join('')
    : '<tr><td colspan="8" class="empty">Load Real Day dabayein (ya live candles loaded hone par auto-backtest chalega).</td></tr>';
  drawCandlesChart($<HTMLCanvasElement>('#cvHistPrice'), H.bars, { cursor: H.cur });

  let eq = 0;
  const eqCurve = done.slice().reverse().map((t) => {
    eq += t.R || 0;
    return eq;
  });
  drawLineSeriesChart($<HTMLCanvasElement>('#cvEquity'), [{ label: 'Equity R', color: '#00F5D0', values: eqCurve }], 'Replay trades se equity curve banega');
}

function renderLearnTab() {
  const m = S.aiModel;
  if (!m) return;
  $('#learnTag')!.textContent = m.cvReady ? 'CV VALIDATED (LIVE)' : m.totalSamples ? 'LEARNING LIVE' : 'IDLE';
  $('#learnStats')!.innerHTML = [
    statCard('Total Samples', String(m.totalSamples), '#EEF5FF'),
    statCard('Live Market 15m', String(m.marketSamples), '#00F5D0'),
    statCard('Closed Trades', String(m.tradeSamples), '#3B9EFF'),
    statCard('Win Rate', m.totalSamples ? `${((m.wins / m.totalSamples) * 100).toFixed(1)}%` : '—', '#19E68C'),
    statCard('Expectancy', m.totalSamples ? `${sgn(m.sumR / m.totalSamples, 2)}R` : '—', '#CCFF33'),
    statCard('CV Status', m.cvReady ? 'ENABLED' : `GATED (${m.cvPosFolds}/${m.cvFolds})`, m.cvReady ? '#19E68C' : '#FFB020', true),
  ].join('');

  const mxW = Math.max(0.5, ...m.weights.map(Math.abs));
  $('#wGrid')!.innerHTML = AI_FEATURE_LABELS.map((lbl, i) => {
    const w = m.weights[i] || 0;
    const pos = w >= 0;
    return `<div class="wcell"><i>${esc(lbl)}</i><b class="mono" style="color:${pos ? '#19E68C' : '#FF4757'}">${sgn(w, 3)}</b><div class="wbar"><div style="width:${clamp((Math.abs(w) / mxW) * 100, 3, 100)}%;background:${pos ? '#19E68C' : '#FF4757'}"></div></div></div>`;
  }).join('');

  const folds = m.cvSummary?.folds || [];
  $('#cvPill')!.textContent = m.cvSummary?.note || 'Not run yet';
  $('#cvTable tbody')!.innerHTML = folds.length
    ? folds
        .map(
          (f) => `<tr><td class="mono">#${f.fold}</td><td class="mono">${f.train}</td><td class="mono">${f.purge}</td><td class="mono">${f.embargo}</td><td class="mono">${f.test}</td><td class="mono">${sgn(f.exp, 2)}</td><td class="mono">${f.wr}</td><td class="mono">${f.dd}</td><td>${f.verdict}</td></tr>`
        )
        .join('')
    : '<tr><td colspan="9" class="empty">Minimum 12 real market/trade observations ke baad Walk-Forward CV chalega.</td></tr>';

  $('#obsN')!.textContent = String(S.observations.length);
  $('#obsTable tbody')!.innerHTML = S.observations.length
    ? S.observations
        .map(
          (o) => `<tr><td class="mono">${esc(o.ist_date)}</td><td>${esc(o.underlying)}</td><td>${esc(o.candidate_side)}</td><td class="mono">${fmt(o.spot, 1)} → ${o.spot_after != null ? fmt(o.spot_after, 1) : '…'}</td><td class="mono">${o.momentum_score}</td><td class="mono">${o.option_return_r != null ? sgn(o.option_return_r, 2) : '—'}</td><td>${o.evaluated ? '✓ DONE' : '⏳ WAIT 15M'}</td></tr>`
        )
        .join('')
    : '<tr><td colspan="7" class="empty">Live session me har 5 minute par observations record hongi.</td></tr>';

  $('#lessonN')!.textContent = String(S.lessons.length);
  $('#lessonList')!.innerHTML = S.lessons.length
    ? S.lessons.map((l) => `<div class="lesson"><b>${esc(l.title)} · WR ${l.win_rate}% · ${sgn(l.expectancy_r, 2)}R</b><span>${esc(l.summary)}</span></div>`).join('')
    : '<div class="empty">Live market aur trades se daily AI lessons automatically yahan save honge.</div>';

  drawLineSeriesChart(
    $<HTMLCanvasElement>('#cvSkill'),
    [
      { label: 'Expectancy R', color: '#00F5D0', values: m.curve.map((x) => x.exp) },
      { label: 'Win Rate', color: '#FFB020', values: m.curve.map((x) => x.wr) },
    ],
    'Learning samples aane par curve banega'
  );
}

function renderOpsTab() {
  const phase = getNseMarketPhase();
  $('#opStats')!.innerHTML = [
    statCard('Connection', S.connected ? 'LIVE' : 'OFFLINE', S.connected ? '#19E68C' : '#FF4757', true),
    statCard('Client Code', S.clientCode || '—', '#3B9EFF', true),
    statCard('WebSocket V2', S.wsStatus.toUpperCase(), S.wsStatus === 'open' ? '#19E68C' : '#FFB020', true),
    statCard('Quotes Cached', String(Object.keys(S.quotes).length), '#00F5D0'),
    statCard('Market Phase', phase.label, phase.open ? '#19E68C' : '#FFB020', true),
    statCard('Master As Of', S.master?.asOfDate || '—', '#C084FC', true),
  ].join('');
  $('#diagList')!.innerHTML = [
    `<div class="diag ${S.connected ? 'good' : 'bad'}"><b>Angel One SmartAPI Session</b><span>${S.connected ? `Connected as ${S.clientCode}` : 'Not logged in — Setup kholein'}</span></div>`,
    `<div class="diag ${S.wsStatus === 'open' ? 'good' : 'warn'}"><b>SmartStream V2 Durable Object Proxy</b><span>Status: ${S.wsStatus} (falls back automatically to REST FULL polling when closed)</span></div>`,
    `<div class="diag ${S.master ? 'good' : 'warn'}"><b>ScripMaster Stream Cache</b><span>${S.master ? `NIFTY ${S.master.u.NIFTY.opts.length} opts · BANKNIFTY ${S.master.u.BANKNIFTY.opts.length} opts` : 'Not loaded'}</span></div>`,
  ].join('');

  const toks: Array<{ t: string; s: string }> = [];
  for (const k of KEYS) {
    const u = S.master?.u?.[k];
    if (!u) continue;
    if (u.futs[0]) toks.push({ t: u.futs[0].token, s: u.futs[0].symbol });
    const atm = S.evals[k]?.l1?.atm;
    for (const o of u.opts) {
      if (o.expMs === u.exps[0] && (atm == null || Math.abs(o.k - atm) <= 4 * u.step)) {
        toks.push({ t: o.token, s: o.symbol });
      }
    }
  }
  $('#tokTable tbody')!.innerHTML = toks
    .slice(0, 50)
    .map((x) => {
      const q = S.quotes[x.t];
      const age = q ? (Date.now() - q.at) / 1000 : null;
      return `<tr><td class="mono">${x.t}</td><td class="mono">${esc(x.s)}</td><td class="mono">${fmt(q?.ltp, 2)}</td><td class="mono">${kk(q?.oi)}</td><td class="mono">${age != null ? `${Math.round(age)}s` : '—'}</td><td class="mono">${esc(q?.src || '—')}</td><td style="color:${q ? '#19E68C' : '#FF4757'}">${q ? 'OK' : 'MISSING'}</td></tr>`;
    })
    .join('');
}

function renderActiveView() {
  updateHeaderPills();
  const activeTab = $('#tabs button.on')?.getAttribute('data-v') || 'trade';
  if (activeTab === 'trade') renderTradeTab();
  else if (activeTab === 'desk') renderDeskTab();
  else if (activeTab === 'mom') renderMomentumTab();
  else if (activeTab === 'expo') renderExpoTab();
  else if (activeTab === 'surface') renderSurfaceTab();
  else if (activeTab === 'strat') renderStratTab();
  else if (activeTab === 'chain') renderChainTab();
  else if (activeTab === 'screen') renderScreenTab();
  else if (activeTab === 'hist') renderHistoryTab();
  else if (activeTab === 'bt') renderBacktestTab();
  else if (activeTab === 'learn') renderLearnTab();
  else if (activeTab === 'ops') renderOpsTab();
  renderGateRail();
}

function renderAllViews() {
  renderTradeTab();
  renderDeskTab();
  renderActiveView();
}

function renderGateRail() {
  const el = $('#gateRail');
  if (!el) return;
  const items = [
    ['Session', S.connected ? 'LIVE JWT' : 'OFFLINE', S.connected],
    ['SmartStream', S.wsStatus.toUpperCase(), S.wsStatus === 'open'],
    ['NIFTY Gate', S.evals.NIFTY?.l1?.gate?.ok ? 'PASS' : 'WAIT', !!S.evals.NIFTY?.l1?.gate?.ok],
    ['BNF Gate', S.evals.BANKNIFTY?.l1?.gate?.ok ? 'PASS' : 'WAIT', !!S.evals.BANKNIFTY?.l1?.gate?.ok],
    ['Live Arm', S.cfg.armed ? 'ARMED' : 'SAFE OFF', S.cfg.armed],
    ['Daily Cap', `${S.daily.tradeCount}/${S.hardCap}`, S.daily.tradeCount < S.hardCap],
  ];
  el.innerHTML = items
    .map(([a, b, ok]) => `<div class="sw"><span>${a}</span><span class="mono" style="color:${ok ? '#19E68C' : '#FFB020'}">${b}</span></div>`)
    .join('');
}

async function fetchSurfaceFor(sym: UnderlyingSymbol, notify = false) {
  if (!S.connected) return;
  try {
    S.surfaceFetched[sym] = true;
    const res = await apiJson<any>('/api/market/surface', {
      method: 'POST',
      body: JSON.stringify({ symbol: sym }),
    });
    S.quotes = res.quotes;
    recomputeLocalEvaluations();
    renderSurfaceTab();
    if (notify) toast(`Surface built (${res.fetched} multi-expiry quotes)`, 'g');
  } catch (e) {
    S.surfaceFetched[sym] = false;
    if (notify) toast(e instanceof Error ? e.message : 'Surface fetch failed', 'e');
  }
}

function seedBacktestFromLocalCandles(sym: UnderlyingSymbol) {
  const realBars = S.candles[sym];
  if (!realBars?.length) return false;
  const lastDate = getIstParts(realBars[realBars.length - 1].t).dateStr;
  S.hist.sym = sym;
  S.hist.date = lastDate;
  const dayBars = realBars.filter((b) => getIstParts(b.t).dateStr === lastDate);
  S.hist.bars = dayBars.length >= 25 ? dayBars : realBars.slice(-75);
  const hDate = $<HTMLInputElement>('#hDate');
  if (hDate) hDate.value = S.hist.date;
  evaluateFullReplay();
  return true;
}

function evaluateFullReplay() {
  const H = S.hist;
  H.cur = 0;
  H.trades = [];
  if (!H.bars.length) return;
  while (H.cur < H.bars.length - 1) {
    histStep(true);
  }
  const hCur = $<HTMLInputElement>('#hCur');
  if (hCur) {
    hCur.max = String(Math.max(0, H.bars.length - 1));
    hCur.value = String(H.cur);
  }
}

async function refreshAiContextBox() {
  const box = $('#ctxBox');
  if (!box) return;
  try {
    const ctx = await apiJson<any>('/api/ai/context');
    box.textContent = JSON.stringify(ctx, null, 2);
  } catch {
    box.textContent = JSON.stringify({ connected: S.connected, daily: S.daily, evals: S.evals }, null, 2);
  }
}

function gotoTab(v: string) {
  $$('#tabs button').forEach((b) => b.classList.toggle('on', b.dataset.v === v));
  $$('.view').forEach((el) => el.classList.toggle('on', el.id === `v-${v}`));
  $('.wrap')?.classList.toggle('no-rail', v !== 'trade');
  if (v === 'learn') refreshAiStatus();
  if (v === 'hist') refreshSnapshots();
  if (v === 'trade') refreshPortfolio();
  if (v === 'surface' && S.connected && !S.surfaceFetched[S.sfSym]) fetchSurfaceFor(S.sfSym, false);
  if (v === 'bt' && !S.hist.bars.length) seedBacktestFromLocalCandles(S.hist.sym);
  if (v === 'ai') refreshAiContextBox();
  renderActiveView();
}

function segInit(el: HTMLElement | null, cur: string, cb: (s: string) => void, items: string[] = KEYS) {
  if (!el) return;
  el.innerHTML = items.map((k) => `<button data-s="${k}" class="${k === cur ? 'on' : ''}">${k}</button>`).join('');
  el.addEventListener('click', (e) => {
    const b = (e.target as HTMLElement).closest('button');
    if (!b || !b.dataset.s) return;
    $$('button', el).forEach((x) => x.classList.toggle('on', x === b));
    cb(b.dataset.s);
  });
}

/* ── EVENT WIRING ── */

$('#tabs')?.addEventListener('click', (e) => {
  const b = (e.target as HTMLElement).closest('button');
  if (b?.dataset.v) gotoTab(b.dataset.v);
});

segInit($('#planSym'), S.sym, (s) => { S.sym = s as UnderlyingSymbol; renderDeskTab(); });
segInit($('#gxSym'), S.gxSym, (s) => { S.gxSym = s as UnderlyingSymbol; renderDeskTab(); });
segInit($('#pcSym'), S.pcSym, (s) => { S.pcSym = s as UnderlyingSymbol; renderDeskTab(); });
segInit($('#momSym'), S.momSym, (s) => { S.momSym = s as UnderlyingSymbol; renderMomentumTab(); });
segInit($('#exSym'), S.exSym, (s) => { S.exSym = s as UnderlyingSymbol; renderExpoTab(); });
segInit($('#exMetric'), S.exMetric, (s) => { S.exMetric = s as ExposureMetric; renderExpoTab(); }, ['GEX', 'DEX', 'VEX', 'CHEX']);
segInit($('#sfSym'), S.sfSym, (s) => {
  S.sfSym = s as UnderlyingSymbol;
  if (S.connected && !S.surfaceFetched[S.sfSym]) fetchSurfaceFor(S.sfSym, false);
  renderSurfaceTab();
});
segInit($('#stSym'), S.stSym, (s) => { S.stSym = s as UnderlyingSymbol; renderStratTab(); });
segInit($('#chSym'), S.chSym, (s) => { S.chSym = s as UnderlyingSymbol; renderChainTab(); });
segInit($('#scSym'), S.scSym, (s) => { S.scSym = s as UnderlyingSymbol; renderScreenTab(); });
segInit($('#hSym'), S.hSym, (s) => {
  S.hSym = s as UnderlyingSymbol;
  S.hist.sym = s as UnderlyingSymbol;
  seedBacktestFromLocalCandles(S.hSym);
  renderBacktestTab();
});

// Setup Modal
const fillSetupInputs = () => {
  ($<HTMLInputElement>('#fApi')!).value = S.creds.apiKey;
  ($<HTMLInputElement>('#fClient')!).value = S.creds.clientCode;
  ($<HTMLInputElement>('#fPin')!).value = S.creds.pin;
  ($<HTMLInputElement>('#fSecret')!).value = S.creds.totpSecret;
  $('#tRem')?.classList.toggle('on', S.creds.remember);
};
fillSetupInputs();

$('#setupBtn')?.addEventListener('click', () => $('#setup')?.classList.remove('hide'));
$('#sCloseModal')?.addEventListener('click', () => $('#setup')?.classList.add('hide'));
$('#tRem')?.addEventListener('click', () => {
  S.creds.remember = !S.creds.remember;
  $('#tRem')?.classList.toggle('on', S.creds.remember);
  saveLocalCreds();
});
$('#sForget')?.addEventListener('click', () => {
  S.creds = { apiKey: '', clientCode: '', pin: '', totpSecret: '', remember: true };
  saveLocalCreds();
  fillSetupInputs();
  toast('Credentials cleared', 'w');
});

$('#sConnect')?.addEventListener('click', async () => {
  const errEl = $('#sErr')!;
  const okEl = $('#sOk')!;
  errEl.classList.remove('on');
  okEl.classList.remove('on');

  S.creds.apiKey = ($<HTMLInputElement>('#fApi')!).value.trim();
  S.creds.clientCode = ($<HTMLInputElement>('#fClient')!).value.trim().toUpperCase();
  S.creds.pin = ($<HTMLInputElement>('#fPin')!).value.trim();
  S.creds.totpSecret = ($<HTMLInputElement>('#fSecret')!).value.trim();
  const totpCode = ($<HTMLInputElement>('#fTotp')!).value.trim();
  saveLocalCreds();

  const btn = $<HTMLButtonElement>('#sConnect')!;
  btn.disabled = true;
  clog(`POST /api/auth/login · ${S.creds.clientCode}`, 'i');

  try {
    const res = await apiJson<any>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({
        apiKey: S.creds.apiKey,
        clientCode: S.creds.clientCode,
        pin: S.creds.pin,
        totpSecret: S.creds.totpSecret,
        totpCode,
      }),
    });
    okEl.textContent = `Connected ✓ (${res.clientCode}) · ${res.quoteCount} real quotes · WS ${res.wsConnected ? 'OPEN' : 'REST'}`;
    okEl.classList.add('on');
    clog(`Connected ✓ · NIFTY ${res.niftyOpts} opts`, 'o');
    await refreshDeskState();
    await refreshPortfolio();
    toast('Angel One Live Connected ✓', 'g');
    beep(880);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    errEl.textContent = msg;
    errEl.classList.add('on');
    clog(`Login failed: ${msg}`, 'e');
    toast(msg, 'e');
  } finally {
    btn.disabled = false;
  }
});

// Live Trading Controls
$('#btnArmLive')?.addEventListener('click', async () => {
  const nextArm = !S.cfg.armed;
  if (nextArm) {
    const ok = window.confirm(
      `CONFIRM LIVE TRADING ARM:\n\n` +
        `• Broker: Angel One Real Account\n` +
        `• Allowed: BUY CE / BUY PE ONLY\n` +
        `• Priority: ${S.cfg.focusMode}\n` +
        `• Daily Limit: MAX ${Math.min(S.hardCap, S.cfg.maxTradesPerDay)} TRADES / DAY\n` +
        `• Auto-Execute: ${S.cfg.autoExecute ? 'ON' : 'OFF (Manual 1-Click)'}\n\n` +
        `Kya aap live trading ARM karna chahte hain?`
    );
    if (!ok) return;
  }
  try {
    const res = await apiJson<any>('/api/trade/arm', {
      method: 'POST',
      body: JSON.stringify({ armed: nextArm, autoExecute: nextArm ? S.cfg.autoExecute : false }),
    });
    S.cfg.armed = res.armed;
    S.cfg.autoExecute = res.autoExecute;
    renderTradeTab();
    updateHeaderPills();
    toast(S.cfg.armed ? '🔓 LIVE TRADING ARMED' : '🔒 Live Trading Disarmed', S.cfg.armed ? 'w' : 'g');
  } catch (e) {
    toast(e instanceof Error ? e.message : 'Failed to toggle arm', 'e');
  }
});

$('#btnKillSwitch')?.addEventListener('click', async () => {
  const sq = window.confirm('🛑 EMERGENCY KILL SWITCH:\nDisarm + kya sab open intraday positions abhi MARKET SELL exit karni hain?\n\nOK = Disarm + Exit All Open\nCancel = Sirf Disarm karein');
  try {
    await apiJson('/api/trade/kill', { method: 'POST', body: JSON.stringify({ squareOff: sq }) });
    S.cfg.armed = false;
    S.cfg.autoExecute = false;
    await refreshDeskState();
    await refreshPortfolio();
    toast('🛑 Kill Switch Activated — Disarmed', 'e');
  } catch (e) {
    toast(e instanceof Error ? e.message : 'Kill switch error', 'e');
  }
});

async function pushTradeConfig() {
  try {
    await apiJson('/api/trade/config', { method: 'POST', body: JSON.stringify(S.cfg) });
  } catch {}
}

$('#tAutoExecute')?.addEventListener('click', async () => {
  S.cfg.autoExecute = !S.cfg.autoExecute;
  if (S.cfg.autoExecute && !S.cfg.armed) {
    toast('Pehle ARM LIVE TRADING ON karein', 'w');
    S.cfg.autoExecute = false;
    return;
  }
  await pushTradeConfig();
  renderTradeTab();
});

['#trFocusMode', '#trMaxTrades', '#trProduct', '#trOrderType'].forEach((id) => {
  $(id)?.addEventListener('change', async () => {
    S.cfg.focusMode = ($<HTMLSelectElement>('#trFocusMode')!).value as any;
    S.cfg.maxTradesPerDay = Math.min(10, Number(($<HTMLSelectElement>('#trMaxTrades')!).value));
    S.cfg.productType = ($<HTMLSelectElement>('#trProduct')!).value as any;
    S.cfg.orderType = ($<HTMLSelectElement>('#trOrderType')!).value as any;
    await pushTradeConfig();
    renderTradeTab();
  });
});

$('#trRisk')?.addEventListener('input', (e) => {
  S.cfg.riskPerTrade = Number((e.target as HTMLInputElement).value);
  $('#lTrRisk')!.textContent = inr(S.cfg.riskPerTrade);
});
$('#trRisk')?.addEventListener('change', pushTradeConfig);
$('#trLots')?.addEventListener('input', (e) => {
  S.cfg.maxLotsPerTrade = Number((e.target as HTMLInputElement).value);
  $('#lTrLots')!.textContent = String(S.cfg.maxLotsPerTrade);
});
$('#trLots')?.addEventListener('change', pushTradeConfig);
$('#trMaxLoss')?.addEventListener('input', (e) => {
  S.cfg.maxDailyLoss = Number((e.target as HTMLInputElement).value);
  $('#lTrMaxLoss')!.textContent = inr(S.cfg.maxDailyLoss);
});
$('#trMaxLoss')?.addEventListener('change', pushTradeConfig);

document.addEventListener('click', async (e) => {
  const target = e.target as HTMLElement;
  const buyBtn = target.closest('[data-buy-opt]') as HTMLElement | null;
  if (buyBtn) {
    const [sym, side] = buyBtn.dataset.buyOpt!.split('|') as [UnderlyingSymbol, OptionBuySide];
    try {
      const res = await apiJson<any>('/api/trade/place', {
        method: 'POST',
        body: JSON.stringify({ symbol: sym, side }),
      });
      toast(`✓ Order Placed: ${res.order?.tradingsymbol}`, 'g');
      await refreshDeskState();
      await refreshPortfolio();
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Order failed', 'e');
    }
    return;
  }

  const stratBtn = target.closest('[data-buy-strat]') as HTMLElement | null;
  if (stratBtn) {
    const [sym, id] = stratBtn.dataset.buyStrat!.split('|');
    const st = S.evals[sym as UnderlyingSymbol]?.strats?.find((x) => x.id === id);
    if (!st?.plan?.ok) return;
    try {
      await apiJson('/api/trade/place', {
        method: 'POST',
        body: JSON.stringify({
          symbol: sym,
          side: st.plan.side,
          strike: st.plan.strike,
          strategyName: st.name,
        }),
      });
      toast(`✓ Strategy Order Placed: ${st.name}`, 'g');
      await refreshDeskState();
      await refreshPortfolio();
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Order failed', 'e');
    }
    return;
  }

  const exitBtn = target.closest('[data-close-live]') as HTMLElement | null;
  if (exitBtn) {
    try {
      await apiJson('/api/trade/exit', {
        method: 'POST',
        body: JSON.stringify({ id: exitBtn.dataset.closeLive }),
      });
      toast('Position Squared Off ✓', 'g');
      await refreshDeskState();
      await refreshPortfolio();
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Exit failed', 'e');
    }
    return;
  }

  const chip = target.closest('#chChips .chip') as HTMLElement | null;
  if (chip) {
    $$('#chChips .chip').forEach((x) => x.classList.toggle('on', x === chip));
    S.chF = chip.dataset.f || 'all';
    renderChainTab();
    return;
  }

  const mcpt = target.closest('[data-mcpt]') as HTMLElement | null;
  if (mcpt) {
    const tool = S.mcpTools.find((t) => t.name === mcpt.dataset.mcpt);
    if (tool) {
      ($<HTMLSelectElement>('#mcpSel')!).value = tool.name;
      ($<HTMLInputElement>('#mcpArgs')!).value = tool.defaultArgs;
    }
  }
});

$('#btnRefreshPort')?.addEventListener('click', refreshPortfolio);
$('#sfBuild')?.addEventListener('click', () => fetchSurfaceFor(S.sfSym, true));

$('#hsCur')?.addEventListener('input', (e) => {
  S.histSnapIdx = Number((e.target as HTMLInputElement).value);
  renderHistoryTab();
});
$('#cdSel')?.addEventListener('change', (e) => {
  const val = Number((e.target as HTMLSelectElement).value);
  S.histStrikeSel = Number.isFinite(val) && val > 0 ? val : null;
  renderHistoryTab();
});

$('#hsNow')?.addEventListener('click', async () => {
  try {
    const res = await apiJson<any>('/api/snapshots/capture', { method: 'POST', body: '{}' });
    await refreshSnapshots();
    toast(`Captured ${res.captured} snapshots to D1`, 'g');
  } catch (e) {
    toast(e instanceof Error ? e.message : 'Capture failed', 'e');
  }
});
$('#hsRefresh')?.addEventListener('click', refreshSnapshots);

$('#learnNow')?.addEventListener('click', async () => {
  try {
    const res = await apiJson<any>('/api/ai/train', { method: 'POST', body: '{}' });
    await refreshAiStatus();
    toast(`AI Trained · Obs +${res.step?.observed ?? 0}, Eval +${res.step?.evaluated ?? 0}`, 'g');
  } catch (e) {
    toast(e instanceof Error ? e.message : 'Train failed', 'e');
  }
});
$('#learnRefresh')?.addEventListener('click', refreshAiStatus);

// Real Historical Backtest
$('#hLoad')?.addEventListener('click', async () => {
  const dateStr = ($<HTMLInputElement>('#hDate')!).value;
  if (!dateStr) return;
  const fromUtc = istDateTimeToUtcMs(dateStr, '09:15');
  const toUtc = istDateTimeToUtcMs(dateStr, '15:30');
  const p = (ms: number) => `${getIstParts(ms).dateStr} ${getIstParts(ms).hm}`;
  try {
    const res = await apiJson<{ bars: Candle[] }>('/api/market/candles', {
      method: 'POST',
      body: JSON.stringify({ symbol: S.hist.sym, fromdate: p(fromUtc), todate: p(toUtc), interval: 'FIVE_MINUTE' }),
    });
    S.hist.date = dateStr;
    S.hist.bars = res.bars || [];
    evaluateFullReplay();
    renderBacktestTab();
    toast(`Loaded ${S.hist.bars.length} real 5m bars · ${S.hist.trades.length} signals`, 'g');
  } catch (e) {
    toast(e instanceof Error ? e.message : 'Load failed', 'e');
  }
});

$('#hCur')?.addEventListener('input', (e) => {
  S.hist.cur = Number((e.target as HTMLInputElement).value);
  renderBacktestTab();
});

function histStep(silent = false) {
  const H = S.hist;
  if (!H.bars.length || H.cur >= H.bars.length - 1) {
    if (H.timer) {
      clearInterval(H.timer);
      H.timer = null;
    }
    H.playing = false;
    const playBtn = $('#hPlay');
    if (playBtn) playBtn.textContent = '▶ Replay';
    return;
  }
  H.cur++;
  const sub = H.bars.slice(0, H.cur + 1);
  const last = sub[sub.length - 1];
  const closes = sub.map((b) => b.c);
  const e20 = ema(closes, 20);
  const e50 = ema(closes, 50);
  const atr = wilderAtr(sub, 14) || last.c * 0.0016;
  const rsi = wilderRsi(sub, 14);
  const vw = sessionVwap(sub);
  const orb = openingRange(sub, 3);

  for (const t of H.trades) {
    if (t.state !== 'ACTIVE') continue;
    const hitSl = t.side === 'BUY_CE' ? last.l <= t.sl : last.h >= t.sl;
    const hitTp = t.side === 'BUY_CE' ? last.h >= t.t1 : last.l <= t.t1;
    if (hitSl || hitTp) {
      t.state = hitSl ? 'SL' : 'TARGET';
      t.exit = hitSl ? t.sl : t.t1;
      const risk = Math.max(1, Math.abs(t.entry - t.sl));
      t.R = +((((t.side === 'BUY_CE' ? t.exit - t.entry : t.entry - t.exit) / risk) - H.cost / 2500)).toFixed(2);
    } else if (H.cur === H.bars.length - 1) {
      t.state = 'EOD';
      t.exit = last.c;
      const risk = Math.max(1, Math.abs(t.entry - t.sl));
      t.R = +((((t.side === 'BUY_CE' ? t.exit - t.entry : t.entry - t.exit) / risk) - H.cost / 2500)).toFixed(2);
    }
  }

  const openCnt = H.trades.filter((t) => t.state === 'ACTIVE').length;
  if (openCnt === 0 && sub.length > 22 && H.cur < H.bars.length - 5 && e20 && e50 && vw) {
    const bull = last.c > e20 && e20 > e50 && last.c > vw && (rsi ?? 50) > 54 && (orb.high == null || last.c > orb.high);
    const bear = last.c < e20 && e20 < e50 && last.c < vw && (rsi ?? 50) < 46 && (orb.low == null || last.c < orb.low);
    if (bull || bear) {
      const side: OptionBuySide = bull ? 'BUY_CE' : 'BUY_PE';
      const entry = bull ? last.c + H.slip : last.c - H.slip;
      const sl = bull ? entry - atr * S.cfg.slMult : entry + atr * S.cfg.slMult;
      const t1 = bull ? entry + Math.abs(entry - sl) * S.cfg.tpR : entry - Math.abs(entry - sl) * S.cfg.tpR;
      H.trades.unshift({ t: last.t, strategy: 'EMA+VWAP+ORB', side, entry, sl, t1, exit: null, R: null, state: 'ACTIVE' });
    }
  }

  if (!silent) {
    ($<HTMLInputElement>('#hCur')!).value = String(H.cur);
    renderBacktestTab();
  }
}

$('#hPlay')?.addEventListener('click', () => {
  if (!S.hist.bars.length) {
    if (!seedBacktestFromLocalCandles(S.hist.sym)) return toast('Pehle Load Real Day dabayein', 'w');
  }
  if (S.hist.playing) {
    if (S.hist.timer) clearInterval(S.hist.timer);
    S.hist.playing = false;
    $('#hPlay')!.textContent = '▶ Replay';
  } else {
    if (S.hist.cur >= S.hist.bars.length - 1) {
      S.hist.cur = 0;
      S.hist.trades = [];
    }
    S.hist.playing = true;
    $('#hPlay')!.textContent = '⏸ Playing';
    S.hist.timer = window.setInterval(() => histStep(false), Math.max(40, 1000 / S.hist.speed));
  }
});

// AI Copilot
async function askCopilot(q: string) {
  if (!q.trim()) return;
  S.chat.push({ r: 'u', t: q });
  const chatEl = $('#chat')!;
  const renderChat = () => {
    chatEl.innerHTML = S.chat
      .map((m) => `<div class="msg ${m.r === 'u' ? 'u' : 'a'}">${m.r === 'a' ? renderMd(m.t) : esc(m.t).replace(/\n/g, '<br>')}</div>`)
      .join('');
    chatEl.scrollTop = chatEl.scrollHeight;
  };
  renderChat();
  try {
    const res = await apiJson<{ answer: string }>('/api/ai/ask', {
      method: 'POST',
      body: JSON.stringify({ question: q }),
    });
    S.chat.push({ r: 'a', t: res.answer });
    renderChat();
  } catch (e) {
    S.chat.push({ r: 'a', t: `Error: ${e instanceof Error ? e.message : String(e)}` });
    renderChat();
  }
}
$('#aiSend')?.addEventListener('click', () => {
  const inp = $<HTMLInputElement>('#aiInput')!;
  const q = inp.value;
  inp.value = '';
  askCopilot(q);
});
$('#aiInput')?.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    const inp = e.target as HTMLInputElement;
    const q = inp.value;
    inp.value = '';
    askCopilot(q);
  }
});
$('#aiQuick')!.innerHTML = [
  'NIFTY outlook?',
  'Full audit findings?',
  'Unusual volume & OI?',
  'Strategy review?',
  'GEX & Zero-Gamma Flip?',
  'Live trading status?',
  'AI skill & CV?',
]
  .map((q) => `<span class="chip" data-q="${esc(q)}">${esc(q)}</span>`)
  .join('');
$('#aiQuick')?.addEventListener('click', (e) => {
  const q = (e.target as HTMLElement).closest<HTMLElement>('[data-q]')?.dataset.q;
  if (q) askCopilot(q);
});
$('#aiClear')?.addEventListener('click', () => {
  S.chat = [];
  $('#chat')!.innerHTML = '';
});

// MCP Runner
async function initMcpTools() {
  try {
    const res = await apiJson<{ tools: typeof S.mcpTools }>('/api/mcp/tools');
    S.mcpTools = res.tools || [];
    $('#mcpTools')!.innerHTML = S.mcpTools.map((t) => `<div class="mcptool" data-mcpt="${esc(t.name)}"><b>${esc(t.name)}</b><span>${esc(t.description)}</span></div>`).join('');
    $('#mcpSel')!.innerHTML = S.mcpTools.map((t) => `<option value="${esc(t.name)}">${esc(t.name)}</option>`).join('');
  } catch {}
}
$('#mcpRun')?.addEventListener('click', async () => {
  const name = ($<HTMLSelectElement>('#mcpSel')!).value;
  let args: any = {};
  try {
    args = JSON.parse(($<HTMLInputElement>('#mcpArgs')!).value || '{}');
  } catch (e) {
    $('#mcpOut')!.textContent = `Invalid JSON: ${e instanceof Error ? e.message : String(e)}`;
    return;
  }
  try {
    const res = await apiJson<any>('/api/mcp/call', { method: 'POST', body: JSON.stringify({ name, arguments: args }) });
    $('#mcpOut')!.textContent = JSON.stringify(res, null, 2);
  } catch (e) {
    $('#mcpOut')!.textContent = `Error: ${e instanceof Error ? e.message : String(e)}`;
  }
});

// Ops buttons
$('#opCheckHealth')?.addEventListener('click', async () => {
  try {
    const h = await apiJson<any>('/api/health');
    toast(`Worker OK · Connected=${h.connected} · Phase=${h.marketPhase?.label}`, 'g');
  } catch (e) {
    toast(e instanceof Error ? e.message : 'Health fail', 'e');
  }
});
$('#opMaster')?.addEventListener('click', async () => {
  try {
    const r = await apiJson<{ master: ParsedMasterUniverse }>('/api/master?force=1');
    S.master = r.master;
    refreshExpSelect();
    toast('Live ScripMaster Reloaded ✓', 'g');
  } catch (e) {
    toast(e instanceof Error ? e.message : 'Master fail', 'e');
  }
});
$('#opPoll')?.addEventListener('click', async () => {
  try {
    const r = await apiJson<{
      quotes: Record<string, LiveQuoteRecord>;
      fetched: number;
      volAvg?: Record<string, number>;
      straddleSeries?: typeof S.straddleSeries;
      aiModel?: AiModelState;
    }>('/api/market/poll', { method: 'POST', body: '{}' });
    S.quotes = r.quotes;
    if (r.volAvg) S.volAvg = r.volAvg;
    if (r.straddleSeries) S.straddleSeries = r.straddleSeries;
    if (r.aiModel) S.aiModel = r.aiModel;
    recomputeLocalEvaluations();
    renderAllViews();
    toast(`Polled ${r.fetched} real quotes`, 'g');
  } catch (e) {
    toast(e instanceof Error ? e.message : 'Poll fail', 'e');
  }
});
$('#opOff')?.addEventListener('click', async () => {
  await apiJson('/api/auth/logout', { method: 'POST', body: '{}' }).catch(() => {});
  S.connected = false;
  S.cfg.armed = false;
  S.cfg.autoExecute = false;
  renderAllViews();
  $('#setup')?.classList.remove('hide');
  toast('Logged out safely', 'w');
});

// Sidebar Sliders
function bindSlider(id: string, labId: string, get: () => number, set: (v: number) => void, fmtFn: (v: number) => string) {
  const el = $<HTMLInputElement>(id);
  const lab = $(labId);
  if (!el || !lab) return;
  el.value = String(get());
  lab.textContent = fmtFn(get());
  el.addEventListener('input', () => {
    const v = parseFloat(el.value);
    set(v);
    lab.textContent = fmtFn(v);
    recomputeLocalEvaluations();
    renderActiveView();
  });
  el.addEventListener('change', pushTradeConfig);
}
bindSlider('#cConf', '#lConf', () => S.cfg.minConf, (v) => (S.cfg.minConf = v), (v) => String(v));
bindSlider('#cSl', '#lSl', () => S.cfg.slMult, (v) => (S.cfg.slMult = v), (v) => `${v.toFixed(1)}×`);
bindSlider('#cTp', '#lTp', () => S.cfg.tpR, (v) => (S.cfg.tpR = v), (v) => `${v.toFixed(2)}R`);
bindSlider('#cWin', '#lWin', () => S.cfg.win, (v) => (S.cfg.win = v), (v) => `±${v}`);
bindSlider('#cPoll', '#lPoll', () => S.cfg.pollSec, (v) => { S.cfg.pollSec = v; startPollingLoop(); }, (v) => `${v.toFixed(1)}s`);
bindSlider('#cStale', '#lStale', () => S.cfg.staleSec, (v) => (S.cfg.staleSec = v), (v) => `${v}s`);
bindSlider('#cCov', '#lCov', () => S.cfg.covPct, (v) => (S.cfg.covPct = v), (v) => `${v}%`);
bindSlider('#cFlow', '#lFlow', () => S.cfg.flowWeight, (v) => (S.cfg.flowWeight = v), (v) => v.toFixed(2));
bindSlider('#cSpan', '#lSpan', () => S.cfg.scenarioSpanPct, (v) => (S.cfg.scenarioSpanPct = v), (v) => `±${v}%`);

$('#cExp')?.addEventListener('change', (e) => {
  S.cfg.expIdx = Number((e.target as HTMLSelectElement).value);
  pushTradeConfig();
  recomputeLocalEvaluations();
  renderActiveView();
});
$('#cTrans')?.addEventListener('change', (e) => {
  S.cfg.transport = (e.target as HTMLSelectElement).value as 'ws' | 'rest';
  pushTradeConfig();
});
$('#cSign')?.addEventListener('change', (e) => {
  S.cfg.signMode = (e.target as HTMLSelectElement).value as any;
  pushTradeConfig();
  recomputeLocalEvaluations();
  renderActiveView();
});

$('#chSearch')?.addEventListener('input', (e) => {
  S.chQ = (e.target as HTMLInputElement).value.trim();
  renderChainTab();
});

$('#soundBtn')?.addEventListener('click', () => {
  S.cfg.sound = !S.cfg.sound;
  $('#soundBtn')!.textContent = S.cfg.sound ? '🔊' : '🔇';
  $('#tSnd2')?.classList.toggle('on', S.cfg.sound);
});

// Screener controls
[
  { id: '#scGex', lab: '#lScGex', key: 'scGex', f: (v: number) => String(v) },
  { id: '#scVol', lab: '#lScVol', key: 'scVol', f: (v: number) => kk(v) },
  { id: '#scDoi', lab: '#lScDoi', key: 'scDoi', f: (v: number) => kk(v) },
  { id: '#scIv', lab: '#lScIv', key: 'scIv', f: (v: number) => String(v) },
].forEach((c) => {
  $(c.id)?.addEventListener('input', (e) => {
    const v = parseFloat((e.target as HTMLInputElement).value);
    (S.cfg as any)[c.key] = v;
    $(c.lab)!.textContent = c.f(v);
    renderScreenTab();
  });
});
$('#scSide')?.addEventListener('change', (e) => {
  S.cfg.scSide = (e.target as HTMLSelectElement).value;
  renderScreenTab();
});
$('#scSort')?.addEventListener('change', (e) => {
  S.cfg.scSort = (e.target as HTMLSelectElement).value;
  renderScreenTab();
});
$('#scRun')?.addEventListener('click', renderScreenTab);

// Extra Desk / Mom / Expo / Strat / Hist / Backtest buttons
$('#reEval')?.addEventListener('click', () => {
  recomputeLocalEvaluations();
  renderDeskTab();
  toast('Desk re-evaluated', 'g');
});
$('#aiAudit')?.addEventListener('click', () => {
  gotoTab('ai');
  askCopilot(`${S.sym} full desk audit — exposure, momentum, and setup.`);
});
$('#momRecalc')?.addEventListener('click', () => {
  recomputeLocalEvaluations();
  renderMomentumTab();
});
$('#exRecalc')?.addEventListener('click', () => {
  recomputeLocalEvaluations();
  renderExpoTab();
});
$('#stRun')?.addEventListener('click', () => {
  recomputeLocalEvaluations();
  renderStratTab();
});
$('#hsExport')?.addEventListener('click', () => {
  const blob = new Blob([JSON.stringify({ exported: new Date().toISOString(), snapshots: S.snapshots }, null, 2)], { type: 'application/json' });
  const u = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = u;
  a.download = 'gammagrid-d1-snapshots.json';
  a.click();
  setTimeout(() => URL.revokeObjectURL(u), 2000);
});
$('#hStop')?.addEventListener('click', () => {
  if (S.hist.timer) clearInterval(S.hist.timer);
  S.hist.playing = false;
  S.hist.cur = 0;
  S.hist.trades = [];
  ($<HTMLInputElement>('#hCur')!).value = '0';
  $('#hPlay')!.textContent = '▶ Replay';
  renderBacktestTab();
});
$('#hSpeed')?.addEventListener('input', (e) => {
  S.hist.speed = Number((e.target as HTMLInputElement).value);
  $('#lHSpeed')!.textContent = `${S.hist.speed} bars/s`;
});
$('#cCost')?.addEventListener('input', (e) => {
  S.hist.cost = Number((e.target as HTMLInputElement).value);
  $('#lCost')!.textContent = inr(S.hist.cost);
});
$('#cSlip')?.addEventListener('input', (e) => {
  S.hist.slip = Number((e.target as HTMLInputElement).value);
  $('#lSlip')!.textContent = S.hist.slip.toFixed(1);
});

// Alerts Tab (Telegram, WhatsApp, Push)
($<HTMLInputElement>('#tgToken')!).value = S.notify.tgToken || '';
($<HTMLInputElement>('#tgChat')!).value = S.notify.tgChat || '';
($<HTMLInputElement>('#waNum')!).value = S.notify.waNum || '';

function renderAlertsTab() {
  const ready = !!(S.notify.tgToken && S.notify.tgChat) || S.cfg.push;
  $('#alertTag')!.textContent = ready ? 'CHANNELS READY' : 'NOT CONFIGURED';
  $('#alertN')!.textContent = String(S.alerts.length);
  $('#alertTable tbody')!.innerHTML = S.alerts.length
    ? S.alerts
        .map(
          (a) => `<tr><td class="mono">${getIstParts(a.t).hms}</td><td><span class="pill">${esc(a.kind)}</span></td><td style="text-align:left">${esc(a.msg)}</td><td>${esc(a.tg)}</td><td>${esc(a.push)}</td></tr>`
        )
        .join('')
    : '<tr><td colspan="5" class="empty">No alerts dispatched yet.</td></tr>';
}

async function sendTelegramMsg(text: string): Promise<string> {
  if (!S.notify.tgToken || !S.notify.tgChat) return 'not configured';
  try {
    const url = `https://api.telegram.org/bot${encodeURIComponent(S.notify.tgToken)}/sendMessage?chat_id=${encodeURIComponent(S.notify.tgChat)}&text=${encodeURIComponent(text)}`;
    const r = await fetch(url);
    const j = (await r.json()) as { ok?: boolean; description?: string };
    return j.ok ? '✓ sent' : `✗ ${j.description || 'error'}`;
  } catch (e) {
    return `✗ ${e instanceof Error ? e.message : 'failed'}`;
  }
}

$('#alertSave')?.addEventListener('click', () => {
  S.notify.tgToken = ($<HTMLInputElement>('#tgToken')!).value.trim();
  S.notify.tgChat = ($<HTMLInputElement>('#tgChat')!).value.trim();
  S.notify.waNum = ($<HTMLInputElement>('#waNum')!).value.trim();
  saveLocalCreds();
  renderAlertsTab();
  toast('Notification settings saved', 'g');
});
$('#tgTest')?.addEventListener('click', async () => {
  S.notify.tgToken = ($<HTMLInputElement>('#tgToken')!).value.trim();
  S.notify.tgChat = ($<HTMLInputElement>('#tgChat')!).value.trim();
  saveLocalCreds();
  const status = await sendTelegramMsg('GAMMA GRID PRO Cloudflare Desk connected ✓');
  S.alerts.unshift({ t: Date.now(), kind: 'TEST', msg: 'Telegram test', tg: status, push: '—' });
  renderAlertsTab();
  toast(`Telegram: ${status}`, status.startsWith('✓') ? 'g' : 'e');
});
$('#waTest')?.addEventListener('click', () => {
  S.notify.waNum = ($<HTMLInputElement>('#waNum')!).value.trim();
  saveLocalCreds();
  const num = S.notify.waNum.replace(/\D/g, '');
  const txt = encodeURIComponent('GAMMA GRID PRO Cloudflare Desk connected ✓');
  window.open(num ? `https://wa.me/${num}?text=${txt}` : `https://wa.me/?text=${txt}`, '_blank', 'noopener');
});
$('#pushTest')?.addEventListener('click', async () => {
  if (!('Notification' in window)) return toast('Notifications unsupported in browser', 'e');
  const perm = await Notification.requestPermission();
  if (perm === 'granted') {
    S.cfg.push = true;
    $('#tPush')?.classList.add('on');
    new Notification('GAMMA GRID PRO', { body: 'Push notifications active ✓' });
    toast('Push notification shown ✓', 'g');
  } else {
    toast(`Permission: ${perm}`, 'w');
  }
});
$('#alertClear')?.addEventListener('click', () => {
  S.alerts = [];
  renderAlertsTab();
});
$('#tTgAuto')?.addEventListener('click', () => {
  S.cfg.tgAuto = !S.cfg.tgAuto;
  $('#tTgAuto')?.classList.toggle('on', S.cfg.tgAuto);
});
$('#tPush')?.addEventListener('click', () => {
  S.cfg.push = !S.cfg.push;
  $('#tPush')?.classList.toggle('on', S.cfg.push);
});
$('#tSnd2')?.addEventListener('click', () => {
  S.cfg.sound = !S.cfg.sound;
  $('#soundBtn')!.textContent = S.cfg.sound ? '🔊' : '🔇';
  $('#tSnd2')?.classList.toggle('on', S.cfg.sound);
});
$('#cCooldown')?.addEventListener('input', (e) => {
  S.cfg.cooldown = Number((e.target as HTMLInputElement).value);
  $('#lCooldown')!.textContent = `${S.cfg.cooldown}s`;
});

// Strike Contract Drawer
function closeDrawer() {
  $('#drawer')?.classList.remove('open');
  $('#scrim')?.classList.remove('on');
}
$('#dClose')?.addEventListener('click', closeDrawer);
$('#scrim')?.addEventListener('click', closeDrawer);
$('#chTable tbody')?.addEventListener('click', (e) => {
  const rowEl = (e.target as HTMLElement).closest<HTMLElement>('tr[data-strike]');
  if (!rowEl) return;
  const k = S.chSym;
  const strike = Number(rowEl.dataset.strike);
  const ev = S.evals[k];
  const r = ev?.l1?.rows?.find((x) => x.k === strike);
  const gr = ev?.exp?.rows?.find((x) => x.k === strike);
  if (!r) return;
  $('#dKind')!.textContent = `CONTRACT · ${k}`;
  $('#dTitle')!.textContent = `${k} ${strike} CE / PE`;
  const legCard = (title: string, col: string, l: any, sd: 'CE' | 'PE') => {
    if (!l || l.ltp == null) return `<div class="card" style="padding:12px"><b style="color:${col}">${title}</b><div class="empty">No quote</div></div>`;
    const F = ev?.exp?.forward || ev?.l1?.spot || 0;
    const sp = ev?.l1?.spot || F;
    const T = ev?.exp?.T || 2 / 365;
    const iv = sp > 0 && F > 0 ? solveImpliedVol(l.ltp, sp, F, strike, T, sd) : null;
    const g = iv ? bsmGreeks(sp, F, strike, T, iv, sd) : null;
    return `<div class="card" style="padding:12px"><b style="color:${col}">${title}</b><div class="kv" style="margin-top:8px">
      <span>LTP</span><b class="mono">${fmt(l.ltp, 2)}</b><span>OI</span><b class="mono">${kk(l.oi)}</b>
      <span>ΔOI</span><b class="mono">${kk(l.doi)}</b><span>Vol</span><b class="mono">${kk(l.vol)}</b>
      <span>IV</span><b class="mono">${iv ? `${(iv * 100).toFixed(2)}%` : '—'}</b>
      <span>Delta</span><b class="mono">${g ? g.delta.toFixed(3) : '—'}</b>
      <span>Gamma</span><b class="mono">${g ? g.gamma.toFixed(5) : '—'}</b>
      <span>Theta/d</span><b class="mono">${g ? g.theta.toFixed(2) : '—'}</b>
    </div></div>`;
  };
  $('#dBody')!.innerHTML = `
    <div class="g2e" style="gap:10px">${legCard('CALL', '#FF4757', r.ce, 'CE')}${legCard('PUT', '#19E68C', r.pe, 'PE')}</div>
    ${gr ? `<div class="card" style="padding:12px"><div class="kv"><span>GEX</span><b class="mono">${(gr.gex / 1e7).toFixed(3)} Cr</b><span>DEX</span><b class="mono">${(gr.dex / 1e7).toFixed(3)} Cr</b><span>Role</span><b>${gr.role}</b></div></div>` : ''}
  `;
  $('#drawer')?.classList.add('open');
  $('#scrim')?.classList.add('on');
});

// TOTP Live Preview Timer + IST Clock
setInterval(() => {
  $('#clock')!.textContent = `${getIstParts().hms} IST`;
  const tb = $('#tTimer');
  if (tb && S.creds.totpSecret) {
    tb.textContent = `${30 - (Math.floor(Date.now() / 1000) % 30)}s`;
    const inp = $<HTMLInputElement>('#fTotp')!;
    if (document.activeElement !== inp) {
      generateTotp(S.creds.totpSecret).then((c) => (inp.value = c)).catch(() => {});
    }
  }
}, 1000);

// Initial Boot
(async function boot() {
  $('.wrap')?.classList.toggle('no-rail', ($('#tabs button.on')?.getAttribute('data-v') || 'trade') !== 'trade');
  const prevDay = lastTradingWeekdayIst();
  const hDate = $<HTMLInputElement>('#hDate');
  if (hDate) hDate.value = prevDay;

  try {
    const h = await apiJson<any>('/api/health');
    $('#probeList')!.innerHTML = `
      <div class="proberow"><div class="pn"><b>Cloudflare Worker Edge</b><div>/api/health · 200 OK · Phase: ${esc(h.marketPhase?.label)}</div></div><span class="ps ok">PASS</span></div>
      <div class="proberow"><div class="pn"><b>Angel One Session</b><div>${h.connected ? `Logged in (${esc(h.clientCode)})` : 'Awaiting credentials'}</div></div><span class="ps ${h.connected ? 'ok' : 'warn'}">${h.connected ? 'LIVE' : 'READY'}</span></div>
    `;
    clog('Cloudflare Worker /api/health → 200 OK', 'o');
  } catch (e) {
    $('#probeList')!.innerHTML = `<div class="proberow"><div class="pn"><b>Worker Check</b><div>${esc(e instanceof Error ? e.message : String(e))}</div></div><span class="ps bad">FAIL</span></div>`;
  }

  await Promise.all([refreshDeskState(), initMcpTools(), refreshAiStatus()]);
  if (!S.hist.bars.length) seedBacktestFromLocalCandles(S.hist.sym);
  addTape('SYSTEM', 'QDesk Flow / GAMMA GRID PRO V2 ready · Real APIs only');
})();
