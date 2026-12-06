/**
 * Strategy Engine (10 Playbooks + NIFTY-First Option Buying Execution Engine)
 * Strictly operates on real market data and enforces Indian NSE F&O option buying risk rules.
 */

import { bsmGreeks, solveImpliedVol } from './bsm';
import type { ChainStrikeRow, ExposureSummary, OptionLegQuote } from './exposure';
import { type Candle, clamp, roundTick } from './indicators';
import type { MomentumResult } from './momentum';

export type UnderlyingSymbol = 'NIFTY' | 'BANKNIFTY';
export type OptionBuySide = 'BUY_CE' | 'BUY_PE';
export type PlaybookState = 'FIRE' | 'ARMED' | 'WATCH' | 'BLOCKED';

export interface BreadthItem {
  sym: string;
  live: boolean;
  px?: number;
  chg?: number;
  up?: boolean;
}

export interface DataGateStatus {
  ok: boolean;
  reasons: string[];
  ageSec: number | null;
  coverage: number;
  oiOk: boolean;
  rows: number;
  snapshot: boolean;
  closed: boolean;
}

export interface Layer1Snapshot {
  gate: DataGateStatus;
  px: number | null;       // Futures LTP
  spot: number | null;     // Index spot LTP
  e20: number | null;
  e50: number | null;
  atr: number | null;
  rsi: number | null;
  vwap: number | null;
  superTrend: { direction: 'BULL' | 'BEAR'; value: number } | null;
  orbH: number | null;
  orbL: number | null;
  regime: 'BULL' | 'BEAR' | 'CHOPPY';
  buildup: 'LONG BUILDUP' | 'SHORT BUILDUP' | 'SHORT COVERING' | 'LONG UNWINDING' | 'NEUTRAL';
  oiChg: number | null;
  futOi: number | null;
  pcr: number | null;
  ceOi: number;
  peOi: number;
  ceD: number;
  peD: number;
  callWall: number | null;
  putWall: number | null;
  atm: number | null;
  straddle: number | null;
  straddleVwap: number | null;
  breadth: BreadthItem[];
  above: number;
  rows: ChainStrikeRow[];
  candles: Candle[];
  at: number;
}

export interface ConsensusVote {
  k: UnderlyingSymbol;
  l1: { v: number; ok: boolean; parts: Array<[string, string, number]> };
  ex: { v: number; ok: boolean; parts: Array<[string, string, number]> };
  comb: number;
  agree: number;
  both: boolean;
  conflicts: string[];
  side: OptionBuySide | null;
  why: string[];
  at: number;
}

export interface TradePlan {
  ok: boolean;
  reason?: string;
  underlying: UnderlyingSymbol;
  side: OptionBuySide;
  strike: number;
  optionType: 'CE' | 'PE';
  symbol: string;
  token: string;
  lotSize: number;
  lots: number;
  quantity: number;
  entry: number;
  entryLo: number;
  entryHi: number;
  sl: number;
  t1: number;
  t2: number;
  underlyingSL: number;
  strategy: string;
  score: number;
  agree: number;
  comb: number;
  delta: number;
  ivPct: number;
  spreadPct: number;
  atr: number;
  spot: number;
  gexNet: number;
  gexFlip: number | null;
  dexNet: number;
  momScore: number | null;
  skillProb: number | null;
  reasons: Array<{ k: string; v: string; w: number }>;
  src: string;
}

export interface StrategyEvaluation {
  id: string;
  name: string;
  desc: string;
  state: PlaybookState;
  score: number;
  conds: Array<{ t: string; ok: boolean; v: string }>;
  side: OptionBuySide | null;
  plan: TradePlan | null;
}

export interface StrategyConfig {
  minConf: number;
  riskPerTrade: number;
  maxLotsPerTrade: number;
  slMult: number;
  tpR: number;
  momGate: boolean;
  exGate: boolean;
  breadthGate: boolean;
  oiGate: boolean;
  minOptionPremium: number;
  maxSpreadPct: number;
}

export const PLAYBOOKS: Array<{ id: string; name: string; desc: string }> = [
  { id: 'FLIP_REVERT', name: 'Gamma Flip Reversion', desc: 'Positive γ me spot flip ke neeche + oversold RSI → CE bounce.' },
  { id: 'NEG_BREAK', name: 'Negative γ ORB Breakout', desc: 'Negative γ + 15m ORB breakout + SuperTrend → fast CE/PE trend.' },
  { id: 'WALL_FADE', name: 'Call Wall Rejection', desc: 'Call wall paas rejection + red candle + high RSI → BUY PE.' },
  { id: 'PUT_BOUNCE', name: 'Put Wall Support Bounce', desc: 'Put wall hold + green candle + low RSI → BUY CE.' },
  { id: 'PIN_PLAY', name: 'Max Pain Pin Drift', desc: 'Expiry day positive γ me max pain ki taraf directional option buy.' },
  { id: 'DEX_FLOW', name: 'DEX Flow Momentum', desc: 'Net DEX one-sided + ΔOI confirmation + VWAP aligned.' },
  { id: 'VANNA_SQUEEZE', name: 'Vanna Squeeze', desc: 'Positive VEX + low IV + bullish tape → dealers delta buyback.' },
  { id: 'CHARM_DRIFT', name: 'Charm Drift', desc: 'DTE < 1.5 + dominant CHEX flow → expiry decay drift.' },
  { id: 'MOM_SURGE', name: 'Momentum Surge', desc: 'Composite > 65 + bullish flow + gamma squeeze > 55.' },
  { id: 'SKEW_REVERSAL', name: 'IV Skew Exhaustion', desc: 'Extreme put/call skew + RSI extreme → mean-reversion buy.' },
];

export function voteLayer1(k: UnderlyingSymbol, l1: Layer1Snapshot): ConsensusVote['l1'] {
  if (!l1.gate.ok) return { v: 0, ok: false, parts: [] };
  let v = 0;
  const parts: Array<[string, string, number]> = [];

  if (l1.regime === 'BULL') {
    v += 30;
    parts.push(['Regime', 'BULL', 30]);
  } else if (l1.regime === 'BEAR') {
    v -= 30;
    parts.push(['Regime', 'BEAR', -30]);
  } else {
    parts.push(['Regime', 'CHOPPY', 0]);
  }

  if (l1.superTrend) {
    const stW = l1.superTrend.direction === 'BULL' ? 12 : -12;
    v += stW;
    parts.push(['SuperTrend', l1.superTrend.direction, stW]);
  }

  if (l1.buildup === 'LONG BUILDUP' || l1.buildup === 'SHORT COVERING') {
    v += 20;
    parts.push(['Fut OI', l1.buildup, 20]);
  } else if (l1.buildup === 'SHORT BUILDUP' || l1.buildup === 'LONG UNWINDING') {
    v -= 20;
    parts.push(['Fut OI', l1.buildup, -20]);
  } else {
    parts.push(['Fut OI', 'NEUTRAL', 0]);
  }

  const n = l1.breadth.length;
  if (n > 0) {
    const r = l1.above / n;
    if (r >= 0.65) {
      v += 18;
      parts.push(['Breadth', `${l1.above}/${n}`, 18]);
    } else if (r <= 0.35) {
      v -= 18;
      parts.push(['Breadth', `${l1.above}/${n}`, -18]);
    } else {
      parts.push(['Breadth', `${l1.above}/${n}`, 0]);
    }
  }

  if (l1.pcr != null) {
    if (l1.pcr > 1.1) {
      v += 10;
      parts.push(['PCR', l1.pcr.toFixed(2), 10]);
    } else if (l1.pcr < 0.9) {
      v -= 10;
      parts.push(['PCR', l1.pcr.toFixed(2), -10]);
    }
  }

  if (l1.vwap != null && l1.px != null) {
    const d = l1.px > l1.vwap ? 10 : -10;
    v += d;
    parts.push(['VWAP', l1.px > l1.vwap ? 'above' : 'below', d]);
  }

  return { v: clamp(v, -100, 100), ok: true, parts };
}

export function voteExposure(exp: ExposureSummary, l1: Layer1Snapshot): ConsensusVote['ex'] {
  if (!exp.ok || !exp.rows.length) return { v: 0, ok: false, parts: [] };
  let v = 0;
  const parts: Array<[string, string, number]> = [];
  const sp = exp.spot;
  const top = exp.scored[0];

  if (top) {
    const tv = Math.round(clamp(top.flow, -1, 1) * 24);
    v += tv;
    parts.push(['Strike flow', `${top.k} ${top.flow > 0 ? 'put-heavy' : 'call-heavy'}`, tv]);
  }

  if (exp.callWall && exp.putWall) {
    const du = (exp.callWall - sp) / sp;
    const dd = (sp - exp.putWall) / sp;
    const wv = Math.round(clamp((dd - du) * 2200, -24, 24));
    v += wv;
    parts.push(['Wall room', dd > du ? 'upside' : 'downside', wv]);
  }

  if (exp.flip != null) {
    const fv = sp > exp.flip ? 12 : -12;
    v += fv;
    parts.push(['Gamma flip', sp > exp.flip ? 'above' : 'below', fv]);
  }

  if (l1.pcr != null) {
    const pv = l1.pcr > 1.1 ? 14 : l1.pcr < 0.9 ? -14 : 0;
    v += pv;
    parts.push(['PCR', l1.pcr.toFixed(2), pv]);
  }

  const totalDeltaAbs = Math.max(1, Math.abs(exp.callDex) + Math.abs(exp.putDex));
  const dv = Math.round(clamp(exp.netDex / totalDeltaAbs, -1, 1) * 18);
  v += dv;
  parts.push(['DEX bias', exp.dexBias, dv]);

  const vv = exp.netVex > 0 ? 6 : -6;
  v += vv;
  parts.push(['VEX', exp.netVex > 0 ? 'vol-up support' : 'vol-down drag', vv]);

  return { v: clamp(v, -100, 100), ok: true, parts };
}

export function computeConsensus(
  k: UnderlyingSymbol,
  l1: Layer1Snapshot,
  exp: ExposureSummary,
  mom: MomentumResult,
  cfg: StrategyConfig
): ConsensusVote {
  const a = voteLayer1(k, l1);
  const b = voteExposure(exp, l1);
  const both = a.ok && b.ok;
  const momDelta = mom.ok ? (mom.score - 50) * 2 : 0;
  const comb = both ? a.v * 0.5 + b.v * 0.35 + momDelta * 0.15 : a.ok ? a.v : b.ok ? b.v : 0;
  const agree = both ? clamp(100 - Math.abs(a.v - b.v) / 1.6, 0, 100) : 0;
  const conflicts: string[] = [];

  if (both) {
    if (a.v > 18 && b.v < -18) conflicts.push('Price/OI bullish par exposure bearish');
    if (a.v < -18 && b.v > 18) conflicts.push('Price/OI bearish par positioning bullish');
    if (l1.regime === 'CHOPPY' && Math.abs(b.v) > 35) conflicts.push('Choppy price tape — option buying theta risk');
    if (mom.ok && ((comb > 25 && mom.score < 42) || (comb < -25 && mom.score > 58))) {
      conflicts.push('Momentum opposite direction');
    }
  }

  let side: OptionBuySide | null = null;
  const why: string[] = [];

  if (!l1.gate.ok) {
    why.push(l1.gate.reasons.join(', ') || 'Data gate fail');
  } else if (cfg.exGate && !exp.ok) {
    why.push(exp.reason || 'Exposure gate fail');
  } else if (!both || agree < 52) {
    why.push(`Layer agreement ${Math.round(agree)}% < 52%`);
  } else if (Math.abs(comb) < 34) {
    why.push(`Conviction ${Math.round(Math.abs(comb))} < 34`);
  } else if (cfg.momGate && mom.ok && mom.score >= 42 && mom.score <= 58 && Math.abs(comb) < 55) {
    why.push(`Momentum neutral (${mom.score})`);
  } else if (cfg.breadthGate && l1.breadth.length >= 4) {
    const ratio = l1.above / l1.breadth.length;
    if (comb > 0 && ratio < 0.4) why.push(`Breadth weak (${l1.above}/${l1.breadth.length}) for CE buy`);
    else if (comb < 0 && ratio > 0.6) why.push(`Breadth strong (${l1.above}/${l1.breadth.length}) against PE buy`);
    else {
      side = comb > 0 ? 'BUY_CE' : 'BUY_PE';
      why.push(`Aligned ${Math.round(agree)}%`);
    }
  } else {
    side = comb > 0 ? 'BUY_CE' : 'BUY_PE';
    why.push(`Aligned ${Math.round(agree)}%`);
  }

  return { k, l1: a, ex: b, comb, agree, both, conflicts, side, why, at: Date.now() };
}

/**
 * Selects the optimal liquid option strike for BUY CE or BUY PE based on delta band and spread.
 */
export function selectOptionBuyStrike(
  rows: ChainStrikeRow[],
  spot: number,
  forward: number,
  T: number,
  side: OptionBuySide,
  ivMed: number,
  cfg: StrategyConfig,
  forcedStrike?: number
): { strike: number; leg: OptionLegQuote; delta: number; iv: number; spreadPct: number } | { error: string } {
  const optType = side === 'BUY_CE' ? 'CE' : 'PE';
  const dte = T * 365;
  // On expiry day (< 0.4 DTE), prefer slightly ITM delta (~0.58) to minimize gamma/theta wipeout
  const targetDelta = dte < 0.4 ? 0.58 : 0.52;

  const candidates: Array<{
    strike: number;
    leg: OptionLegQuote;
    delta: number;
    iv: number;
    spreadPct: number;
    fitScore: number;
  }> = [];

  for (const r of rows) {
    if (forcedStrike != null && r.k !== forcedStrike) continue;
    const leg = optType === 'CE' ? r.ce : r.pe;
    if (!leg || !(leg.ltp != null && leg.ltp > 0)) continue;
    if (leg.ltp < cfg.minOptionPremium) continue;

    let spreadPct = 0;
    if (leg.bid != null && leg.bid > 0 && leg.ask != null && leg.ask > 0 && leg.ask >= leg.bid) {
      spreadPct = ((leg.ask - leg.bid) / leg.ltp) * 100;
      if (spreadPct > cfg.maxSpreadPct) continue;
    }

    const iv = solveImpliedVol(leg.ltp, spot, forward, r.k, T, optType) ?? ivMed;
    const g = bsmGreeks(spot, forward, r.k, T, iv, optType);
    const absDelta = g ? Math.abs(g.delta) : 0.5;

    if (forcedStrike == null && (absDelta < 0.38 || absDelta > 0.72)) continue;

    const liqBonus = (leg.vol ?? 0) > 0 && (leg.oi ?? 0) > 0 ? 0 : 1;
    const fitScore = Math.abs(absDelta - targetDelta) + spreadPct * 0.03 + liqBonus * 0.25;
    candidates.push({ strike: r.k, leg, delta: absDelta, iv, spreadPct, fitScore });
  }

  if (!candidates.length) {
    return {
      error:
        forcedStrike != null
          ? `Strike ${forcedStrike} ${optType} quote/liquidity insufficient (min ₹${cfg.minOptionPremium}, max spread ${cfg.maxSpreadPct}%)`
          : `No liquid ${optType} strike found in target delta band`,
    };
  }

  candidates.sort((a, b) => a.fitScore - b.fitScore);
  return candidates[0];
}

export function buildOptionBuyPlan(
  k: UnderlyingSymbol,
  l1: Layer1Snapshot,
  exp: ExposureSummary,
  mom: MomentumResult,
  cons: ConsensusVote,
  cfg: StrategyConfig,
  opts?: {
    forceSide?: OptionBuySide;
    forceStrike?: number;
    strategyName?: string;
    skillProb?: number | null;
    consecLoss?: number;
  }
): TradePlan {
  const emptyPlan = (reason: string, side: OptionBuySide = 'BUY_CE'): TradePlan => ({
    ok: false,
    reason,
    underlying: k,
    side,
    strike: 0,
    optionType: side === 'BUY_CE' ? 'CE' : 'PE',
    symbol: '',
    token: '',
    lotSize: exp.lot || 65,
    lots: 0,
    quantity: 0,
    entry: 0,
    entryLo: 0,
    entryHi: 0,
    sl: 0,
    t1: 0,
    t2: 0,
    underlyingSL: 0,
    strategy: opts?.strategyName || 'CONFLUENCE',
    score: 0,
    agree: cons.agree,
    comb: cons.comb,
    delta: 0.5,
    ivPct: 14,
    spreadPct: 0,
    atr: l1.atr || 0,
    spot: l1.spot || 0,
    gexNet: exp.netGex || 0,
    gexFlip: exp.flip,
    dexNet: exp.netDex || 0,
    momScore: mom.ok ? mom.score : null,
    skillProb: opts?.skillProb ?? null,
    reasons: [],
    src: 'LIVE',
  });

  const side = opts?.forceSide || cons.side;
  if (!side) return emptyPlan(cons.why.join(' · ') || 'No directional consensus');

  const spot = exp.spot || l1.spot || 0;
  if (!(spot > 0) || !exp.ok) return emptyPlan('Exposure / spot unavailable', side);

  // Wall clearance check: avoid buying straight into heavy opposing wall without squeeze
  const sq = mom.ok && mom.parts ? mom.parts.squeeze.v : 0;
  if (opts?.forceStrike == null && sq < 68) {
    if (side === 'BUY_CE' && exp.callWall && exp.callWall > spot && (exp.callWall - spot) / spot < 0.0015) {
      return emptyPlan(`Spot right under Call Wall ${exp.callWall} (<0.15%) without squeeze`, side);
    }
    if (side === 'BUY_PE' && exp.putWall && exp.putWall < spot && (spot - exp.putWall) / spot < 0.0015) {
      return emptyPlan(`Spot right on Put Wall ${exp.putWall} (<0.15%) without breakdown squeeze`, side);
    }
  }

  const picked = selectOptionBuyStrike(
    l1.rows,
    spot,
    exp.forward,
    exp.T,
    side,
    exp.ivMed,
    cfg,
    opts?.forceStrike
  );
  if ('error' in picked) return emptyPlan(picked.error, side);

  const { strike, leg, delta, iv, spreadPct } = picked;
  const rawEntry = leg.ask != null && leg.ask > 0 && leg.ask <= (leg.ltp || leg.ask) * 1.03 ? leg.ask : (leg.ltp as number);
  const entry = roundTick(rawEntry, 0.05);

  const atr = l1.atr || spot * 0.0016;
  const uPts = clamp(cfg.slMult * atr, spot * 0.0012, spot * 0.0045);
  const slDist = Math.max(3, Math.min(entry * 0.28, uPts * delta));
  const sl = Math.max(0.5, roundTick(entry - slDist, 0.05));
  const riskPts = Math.max(0.5, entry - sl);
  const t1 = roundTick(entry + riskPts * 1.0, 0.05);
  const t2 = roundTick(entry + riskPts * cfg.tpR, 0.05);

  const lotSize = leg.lot || exp.lot || 65;
  const singleLotRisk = riskPts * lotSize;
  if (singleLotRisk > cfg.riskPerTrade * 1.35) {
    return emptyPlan(
      `1-lot SL risk ₹${Math.round(singleLotRisk)} exceeds risk limit ₹${cfg.riskPerTrade}`,
      side
    );
  }

  let lots = Math.max(1, Math.min(cfg.maxLotsPerTrade, Math.floor(cfg.riskPerTrade / Math.max(1, singleLotRisk))));
  if ((opts?.consecLoss ?? 0) > 0) {
    lots = Math.max(1, Math.floor(lots * Math.max(0.4, 1 - 0.25 * (opts?.consecLoss ?? 0))));
  }

  const skillAdj = opts?.skillProb != null ? Math.round((opts.skillProb - 0.5) * 20) : 0;
  const score = Math.round(clamp(Math.abs(cons.comb) * 0.55 + cons.agree * 0.45 + skillAdj, 0, 100));

  const reasons: TradePlan['reasons'] = [];
  for (const p of cons.l1.parts) if (p[2]) reasons.push({ k: `L1 · ${p[0]}`, v: p[1], w: p[2] });
  for (const p of cons.ex.parts) if (p[2]) reasons.push({ k: `EX · ${p[0]}`, v: p[1], w: p[2] });
  if (mom.ok) reasons.push({ k: 'MOM', v: `${mom.score} ${mom.label}`, w: Math.round((mom.score - 50) / 4) });
  if (opts?.skillProb != null) {
    reasons.push({ k: 'AI SKILL', v: `p=${Math.round(opts.skillProb * 100)}%`, w: skillAdj });
  }

  return {
    ok: true,
    underlying: k,
    side,
    strike,
    optionType: side === 'BUY_CE' ? 'CE' : 'PE',
    symbol: leg.symbol,
    token: leg.token,
    lotSize,
    lots,
    quantity: lots * lotSize,
    entry,
    entryLo: roundTick(entry * 0.995, 0.05),
    entryHi: roundTick(entry * 1.012, 0.05),
    sl,
    t1,
    t2,
    underlyingSL: roundTick(side === 'BUY_CE' ? spot - uPts : spot + uPts, 0.05),
    strategy: opts?.strategyName || 'CONFLUENCE',
    score,
    agree: cons.agree,
    comb: cons.comb,
    delta: +delta.toFixed(3),
    ivPct: +(iv * 100).toFixed(2),
    spreadPct: +spreadPct.toFixed(2),
    atr,
    spot,
    gexNet: exp.netGex,
    gexFlip: exp.flip,
    dexNet: exp.netDex,
    momScore: mom.ok ? mom.score : null,
    skillProb: opts?.skillProb ?? null,
    reasons,
    src: leg.src || 'LIVE',
  };
}

export function evaluatePlaybooks(
  k: UnderlyingSymbol,
  l1: Layer1Snapshot,
  exp: ExposureSummary,
  mom: MomentumResult,
  cons: ConsensusVote,
  cfg: StrategyConfig,
  skillProbFn?: (side: OptionBuySide) => number | null
): StrategyEvaluation[] {
  if (!l1.gate.ok || !exp.ok || !(exp.spot > 0)) {
    return PLAYBOOKS.map((s) => ({
      id: s.id,
      name: s.name,
      desc: s.desc,
      state: 'BLOCKED',
      score: 0,
      conds: [{ t: 'Data gate', ok: false, v: l1.gate.reasons.join(', ') || exp.reason || 'no exposure' }],
      side: null,
      plan: null,
    }));
  }

  const spot = exp.spot;
  const fut = l1.px ?? spot;
  const dte = exp.dte;
  const atm = l1.atm ?? Math.round(spot / 50) * 50;
  const lb = l1.candles.length ? l1.candles[l1.candles.length - 1] : null;
  const totalDexAbs = Math.max(1, Math.abs(exp.callDex) + Math.abs(exp.putDex));
  const dn = exp.netDex / totalDexAbs;
  const mp = mom.ok ? mom.parts : null;

  const mk = (
    s: { id: string; name: string; desc: string },
    state: PlaybookState,
    score: number,
    conds: Array<{ t: string; ok: boolean; v: string }>,
    side: OptionBuySide | null,
    forceStrike?: number
  ): StrategyEvaluation => {
    const plan =
      state === 'FIRE' && side
        ? buildOptionBuyPlan(k, l1, exp, mom, cons, cfg, {
            forceSide: side,
            forceStrike,
            strategyName: s.name,
            skillProb: skillProbFn ? skillProbFn(side) : null,
          })
        : null;
    return { id: s.id, name: s.name, desc: s.desc, state, score, conds, side, plan };
  };

  return PLAYBOOKS.map((s) => {
    const c: Array<{ t: string; ok: boolean; v: string }> = [];
    if (s.id === 'FLIP_REVERT') {
      const a1 = exp.netGex > 0;
      const a2 = exp.flip != null && spot < exp.flip;
      const a3 = l1.vwap != null && fut < l1.vwap;
      const a4 = l1.rsi != null && l1.rsi < 45;
      const a5 = !!lb && lb.c >= lb.o;
      c.push(
        { t: 'Positive γ', ok: a1, v: `${(exp.netGex / 1e7).toFixed(1)}Cr` },
        { t: 'Below γ flip', ok: a2, v: exp.flip != null ? `${Math.round(spot)} vs ${exp.flip}` : '—' },
        { t: 'Below VWAP', ok: a3, v: l1.vwap != null ? l1.vwap.toFixed(1) : '—' },
        { t: 'RSI < 45 & Hold', ok: a4 && a5, v: `${l1.rsi != null ? l1.rsi.toFixed(1) : '—'} · ${lb ? (lb.c >= lb.o ? 'green' : 'red') : '—'}` }
      );
      const score = (a1 ? 30 : 0) + (a2 ? 30 : 0) + (a3 ? 15 : 0) + (a4 ? 15 : 0) + (a5 ? 10 : 0);
      return mk(s, a1 && a2 && score >= 70 ? 'FIRE' : a1 && a2 ? 'ARMED' : 'WATCH', score, c, 'BUY_CE');
    }

    if (s.id === 'NEG_BREAK') {
      const b1 = exp.netGex < 0;
      const b2 = l1.orbH != null && fut > l1.orbH;
      const b3 = l1.orbL != null && fut < l1.orbL;
      const side: OptionBuySide = b3 ? 'BUY_PE' : 'BUY_CE';
      const stAlign = l1.superTrend ? (side === 'BUY_CE' ? l1.superTrend.direction === 'BULL' : l1.superTrend.direction === 'BEAR') : false;
      const b4 = l1.regime !== 'CHOPPY' || stAlign;
      const b5 = l1.buildup === 'LONG BUILDUP' || l1.buildup === 'SHORT BUILDUP' || l1.buildup === 'SHORT COVERING' || (l1.vwap != null && (side === 'BUY_CE' ? fut > l1.vwap : fut < l1.vwap));
      c.push(
        { t: 'Negative γ', ok: b1, v: `${(exp.netGex / 1e7).toFixed(1)}Cr` },
        { t: 'ORB break', ok: b2 || b3, v: b2 ? 'above' : b3 ? 'below' : 'inside' },
        { t: 'Trend / SuperTrend', ok: b4 && stAlign, v: `${l1.regime} · ${l1.superTrend?.direction ?? '—'}` },
        { t: 'VWAP / OI aligns', ok: b5, v: l1.buildup }
      );
      const score = (b1 ? 30 : 0) + (b2 || b3 ? 35 : 0) + (stAlign ? 20 : 0) + (b5 ? 15 : 0);
      return mk(s, b1 && (b2 || b3) && stAlign && score >= 70 ? 'FIRE' : b2 || b3 ? 'ARMED' : 'WATCH', score, c, side);
    }

    if (s.id === 'WALL_FADE') {
      const w1 = exp.callWall != null;
      const w2 = exp.callWall != null && Math.abs(spot - exp.callWall) / spot < 0.0025;
      const w3 = !!lb && lb.c < lb.o;
      const w4 = exp.netGex > 0;
      const w5 = (l1.rsi != null && l1.rsi > 60) || (l1.vwap != null && fut < l1.vwap);
      c.push(
        { t: 'Call wall', ok: w1, v: exp.callWall != null ? String(exp.callWall) : '—' },
        { t: 'At wall < 0.25%', ok: w2, v: exp.callWall != null ? `${(Math.abs(spot - exp.callWall) / spot * 100).toFixed(2)}%` : '—' },
        { t: 'Red 5m candle', ok: w3, v: lb ? (lb.c < lb.o ? 'red' : 'green') : '—' },
        { t: 'Positive γ', ok: w4, v: exp.regime },
        { t: 'RSI > 60 or < VWAP', ok: w5, v: l1.rsi != null ? l1.rsi.toFixed(1) : '—' }
      );
      const score = (w1 ? 15 : 0) + (w2 ? 35 : 0) + (w3 ? 20 : 0) + (w4 ? 15 : 0) + (w5 ? 15 : 0);
      return mk(s, w1 && w2 && w3 && score >= 70 ? 'FIRE' : w1 && w2 ? 'ARMED' : 'WATCH', score, c, 'BUY_PE');
    }

    if (s.id === 'PUT_BOUNCE') {
      const p1 = exp.putWall != null;
      const p2 = exp.putWall != null && Math.abs(spot - exp.putWall) / spot < 0.0025;
      const p3 = !!lb && lb.c > lb.o;
      const p4 = exp.netGex > 0;
      const p5 = (l1.rsi != null && l1.rsi < 40) || (l1.vwap != null && fut > l1.vwap);
      c.push(
        { t: 'Put wall', ok: p1, v: exp.putWall != null ? String(exp.putWall) : '—' },
        { t: 'At wall < 0.25%', ok: p2, v: exp.putWall != null ? `${(Math.abs(spot - exp.putWall) / spot * 100).toFixed(2)}%` : '—' },
        { t: 'Green 5m candle', ok: p3, v: lb ? (lb.c > lb.o ? 'green' : 'red') : '—' },
        { t: 'Positive γ', ok: p4, v: exp.regime },
        { t: 'RSI < 40 or > VWAP', ok: p5, v: l1.rsi != null ? l1.rsi.toFixed(1) : '—' }
      );
      const score = (p1 ? 15 : 0) + (p2 ? 35 : 0) + (p3 ? 20 : 0) + (p4 ? 15 : 0) + (p5 ? 15 : 0);
      return mk(s, p1 && p2 && p3 && score >= 70 ? 'FIRE' : p1 && p2 ? 'ARMED' : 'WATCH', score, c, 'BUY_CE');
    }

    if (s.id === 'PIN_PLAY') {
      const q1 = dte < 1.3;
      const q2 = exp.netGex > 0;
      const distPain = exp.maxPain != null ? Math.abs(spot - exp.maxPain) / spot : 0;
      const q3 = exp.maxPain != null && distPain > 0.0015 && distPain < 0.012;
      const toPain: OptionBuySide = exp.maxPain != null && spot < exp.maxPain ? 'BUY_CE' : 'BUY_PE';
      const q4 = l1.vwap != null && (toPain === 'BUY_CE' ? fut > l1.vwap : fut < l1.vwap);
      c.push(
        { t: 'DTE < 1.3d', ok: q1, v: `${dte.toFixed(2)}d` },
        { t: 'Positive γ', ok: q2, v: exp.regime },
        { t: 'Pull toward Max Pain', ok: q3, v: exp.maxPain != null ? `${exp.maxPain} (${(distPain * 100).toFixed(2)}%)` : '—' },
        { t: 'VWAP supports drift', ok: q4, v: toPain }
      );
      const score = (q1 ? 30 : 0) + (q2 ? 25 : 0) + (q3 ? 25 : 0) + (q4 ? 20 : 0);
      return mk(s, q1 && q2 && q3 && q4 && score >= 70 ? 'FIRE' : q1 && q2 ? 'ARMED' : 'WATCH', score, c, toPain);
    }

    if (s.id === 'DEX_FLOW') {
      const d1 = Math.abs(dn) > 0.18;
      const hasDoi = Math.abs(l1.peD) + Math.abs(l1.ceD) > 0;
      const d2 = hasDoi
        ? dn > 0
          ? l1.peD > l1.ceD
          : l1.ceD > l1.peD
        : l1.pcr != null && (dn > 0 ? l1.pcr > 1.02 : l1.pcr < 0.98);
      const d3 = l1.regime !== 'CHOPPY' || l1.superTrend?.direction === (dn > 0 ? 'BULL' : 'BEAR');
      const d4 = l1.vwap != null && (dn > 0 ? fut > l1.vwap : fut < l1.vwap);
      c.push(
        { t: '|DEX| > 18%', ok: d1, v: `${(dn * 100).toFixed(1)}%` },
        { t: hasDoi ? 'ΔOI confirms' : 'PCR confirms', ok: d2, v: hasDoi ? `C ${Math.round(l1.ceD)} / P ${Math.round(l1.peD)}` : `PCR ${l1.pcr?.toFixed(2) ?? '—'}` },
        { t: 'Trend / SuperTrend', ok: d3, v: `${l1.regime} · ${l1.superTrend?.direction ?? '—'}` },
        { t: 'VWAP aligned', ok: d4, v: l1.vwap != null ? l1.vwap.toFixed(1) : '—' }
      );
      const score = (d1 ? 35 : 0) + (d2 ? 25 : 0) + (d3 ? 20 : 0) + (d4 ? 20 : 0);
      return mk(s, d1 && d2 && d4 && score >= 70 ? 'FIRE' : d1 ? 'ARMED' : 'WATCH', score, c, dn > 0 ? 'BUY_CE' : 'BUY_PE');
    }

    if (s.id === 'VANNA_SQUEEZE') {
      const v1 = exp.netVex > 0;
      const v2 = exp.ivMed < 0.19;
      const v3 = l1.regime === 'BULL' || l1.superTrend?.direction === 'BULL' || (l1.rsi != null && l1.rsi > 55);
      const v4 = exp.netGex < 0;
      c.push(
        { t: 'Positive VEX', ok: v1, v: `${(exp.netVex / 1e7).toFixed(2)}Cr` },
        { t: 'IV < 19%', ok: v2, v: `${(exp.ivMed * 100).toFixed(1)}%` },
        { t: 'Bullish tape', ok: v3, v: `${l1.regime} · ${l1.superTrend?.direction ?? '—'}` },
        { t: 'Negative γ', ok: v4, v: exp.regime }
      );
      const score = (v1 ? 30 : 0) + (v2 ? 25 : 0) + (v3 ? 30 : 0) + (v4 ? 15 : 0);
      return mk(s, v1 && v2 && v3 && score >= 70 ? 'FIRE' : v1 ? 'ARMED' : 'WATCH', score, c, 'BUY_CE');
    }

    if (s.id === 'CHARM_DRIFT') {
      const h1 = dte < 1.5;
      const h2 = Math.abs(exp.netChex) > Math.abs(exp.netVex) * 0.45;
      const h3 = exp.netChex >= 0;
      const stAlign = l1.superTrend ? (h3 ? l1.superTrend.direction === 'BULL' : l1.superTrend.direction === 'BEAR') : false;
      const h4 = l1.vwap != null && (h3 ? fut >= l1.vwap : fut <= l1.vwap);
      c.push(
        { t: 'DTE < 1.5d', ok: h1, v: `${dte.toFixed(2)}d` },
        { t: 'CHEX dominant', ok: h2, v: `${(exp.netChex / 1e7).toFixed(2)}Cr` },
        { t: 'SuperTrend agrees', ok: stAlign, v: `${h3 ? 'up' : 'down'} · ${l1.superTrend?.direction ?? '—'}` },
        { t: 'VWAP aligned', ok: h4, v: l1.vwap != null ? l1.vwap.toFixed(1) : '—' }
      );
      const score = (h1 ? 30 : 0) + (h2 ? 25 : 0) + (stAlign ? 20 : 0) + (h4 ? 25 : 0);
      return mk(s, h1 && h2 && stAlign && h4 && score >= 70 ? 'FIRE' : h1 ? 'ARMED' : 'WATCH', score, c, h3 ? 'BUY_CE' : 'BUY_PE');
    }

    if (s.id === 'MOM_SURGE') {
      const m1 = mom.ok && (mom.score > 62 || mom.score < 38);
      const bullSurge = mom.score >= 50;
      const m2 = !!mp && (bullSurge ? mp.flow.v > 56 : mp.flow.v < 44);
      const m3 = !!mp && mp.squeeze.v > 48;
      const m4 = l1.superTrend ? (bullSurge ? l1.superTrend.direction === 'BULL' : l1.superTrend.direction === 'BEAR') : false;
      c.push(
        { t: 'Composite >62 / <38', ok: m1, v: mom.ok ? String(mom.score) : '—' },
        { t: 'Delta flow aligns', ok: m2, v: mp ? String(mp.flow.v) : '—' },
        { t: 'Squeeze > 48', ok: m3, v: mp ? String(mp.squeeze.v) : '—' },
        { t: 'SuperTrend aligns', ok: m4, v: l1.superTrend?.direction ?? '—' }
      );
      const score = (m1 ? 35 : 0) + (m2 ? 25 : 0) + (m3 ? 20 : 0) + (m4 ? 20 : 0);
      return mk(s, m1 && m2 && m4 && score >= 70 ? 'FIRE' : m1 ? 'ARMED' : 'WATCH', score, c, bullSurge ? 'BUY_CE' : 'BUY_PE');
    }

    // SKEW_REVERSAL
    const sk = mp ? mp.skew.raw : 0;
    const k1 = Math.abs(sk) > 0.05;
    const k2 = sk > 0;
    const k3 = l1.rsi != null && (k2 ? l1.rsi < 44 : l1.rsi > 56);
    const k4 = !!lb && (k2 ? lb.c > lb.o : lb.c < lb.o);
    c.push(
      { t: '|Skew| > 5%', ok: k1, v: `${(sk * 100).toFixed(1)}%` },
      { t: 'Extreme bias', ok: k1 && k3, v: k2 ? 'put fear → CE' : 'call greed → PE' },
      { t: 'RSI extreme', ok: k3, v: l1.rsi != null ? l1.rsi.toFixed(1) : '—' },
      { t: 'Reversal candle', ok: k4, v: lb ? (lb.c > lb.o ? 'green' : 'red') : '—' }
    );
    const score = (k1 ? 35 : 0) + (k3 ? 35 : 0) + (k4 ? 30 : 0);
    return mk(s, k1 && k3 && k4 && score >= 70 ? 'FIRE' : k1 && k3 ? 'ARMED' : 'WATCH', score, c, k2 ? 'BUY_CE' : 'BUY_PE');
  });
}
