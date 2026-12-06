/**
 * Self-Learning Trading AI Engine
 * Learns daily from BOTH:
 * 1. Closed live trades (actual P&L / R-multiple reward)
 * 2. Live intraday market observations (real 15-minute forward market returns net of option drag)
 *
 * Uses 16 normalized Indian F&O features, L2-regularized online logistic gradient,
 * strategy-level contextual bandit scoring, and Purged + Embargoed Walk-Forward CV
 * so weights never activate position sizing boosts until proven out-of-sample.
 */

import type { ExposureSummary } from './exposure';
import {
  type Candle,
  clamp,
  ema,
  latestSessionCandles,
  openingRange,
  sessionVwap,
  superTrend,
  wilderAtr,
  wilderRsi,
} from './indicators';
import type { MomentumResult } from './momentum';
import type { ConsensusVote, Layer1Snapshot, OptionBuySide, UnderlyingSymbol } from './strategies';
import { istDateKey, sessionBucket } from './time';

export const AI_FEATURES = [
  'regimeAlign',
  'superTrendAlign',
  'gexNegative',
  'flipAlign',
  'wallClearance',
  'pcrBias',
  'breadthAlign',
  'rsiZone',
  'vwapDist',
  'oiBuildup',
  'dexFlow',
  'momScore',
  'squeezeScore',
  'skewBias',
  'sessionWindow',
  'conviction',
] as const;

export const AI_FEATURE_LABELS = [
  'Regime align',
  'SuperTrend',
  'Negative γ',
  'Above/Below Flip',
  'Wall clearance',
  'PCR bias',
  'Breadth',
  'RSI zone',
  'VWAP distance',
  'OI build-up',
  'DEX flow',
  'Momentum',
  'Squeeze',
  'IV skew',
  'Session window',
  'Conviction',
] as const;

export interface ReplaySample {
  st: number[];
  y: number;       // 1 = profitable, 0 = loss
  R: number;       // realized R-multiple
  at: number;
  k: string;
  side: OptionBuySide;
  source: 'TRADE' | 'LIVE_MARKET';
  strategy: string;
}

export interface StrategyBanditStat {
  n: number;
  wins: number;
  sumR: number;
}

export interface SkillCurvePoint {
  n: number;
  exp: number;
  wr: number;
  eps: number;
}

export interface CvFold {
  fold: number;
  train: number;
  purge: number;
  embargo: number;
  test: number;
  exp: number;
  wr: number;
  dd: number;
  verdict: 'PASS' | 'FLAT' | 'FAIL';
}

export interface CvResult {
  folds: CvFold[];
  ready: boolean;
  note: string;
}

export interface AiModelState {
  version: number;
  weights: number[];
  bias: number;
  strategyStats: Record<string, StrategyBanditStat>;
  totalSamples: number;
  tradeSamples: number;
  marketSamples: number;
  wins: number;
  losses: number;
  sumR: number;
  consecLoss: number;
  epsilon: number;
  lr: number;
  cvReady: boolean;
  cvFolds: number;
  cvPosFolds: number;
  cvSummary: CvResult | null;
  curve: SkillCurvePoint[];
  replay: ReplaySample[];
  updatedAt: number;
}

export function createInitialAiModelState(lr: number = 0.06, epsilon: number = 0.15): AiModelState {
  return {
    version: 6,
    weights: AI_FEATURES.map(() => 0),
    bias: 0,
    strategyStats: {},
    totalSamples: 0,
    tradeSamples: 0,
    marketSamples: 0,
    wins: 0,
    losses: 0,
    sumR: 0,
    consecLoss: 0,
    epsilon,
    lr,
    cvReady: false,
    cvFolds: 0,
    cvPosFolds: 0,
    cvSummary: null,
    curve: [],
    replay: [],
    updatedAt: Date.now(),
  };
}

export function buildFeatureVector(
  l1: Layer1Snapshot,
  exp: ExposureSummary,
  mom: MomentumResult,
  cons: ConsensusVote,
  side: OptionBuySide,
  utcMs: number = Date.now()
): number[] {
  const dir = side === 'BUY_CE' ? 1 : -1;
  const spot = exp.spot || l1.spot || 1;
  const atr = l1.atr || spot * 0.0016;

  const regimeAlign = (l1.regime === 'BULL' ? 1 : l1.regime === 'BEAR' ? -1 : 0) * dir;
  const stAlign = (l1.superTrend ? (l1.superTrend.direction === 'BULL' ? 1 : -1) : 0) * dir;
  const gexNeg = exp.ok ? (exp.netGex < 0 ? 1 : -1) : 0;
  const flipAlign = exp.ok && exp.flip != null ? clamp(((spot - exp.flip) / Math.max(1, atr * 2)) * dir, -1, 1) : 0;

  let wallClear = 0;
  if (exp.ok && exp.callWall && exp.putWall) {
    const du = (exp.callWall - spot) / spot;
    const dd = (spot - exp.putWall) / spot;
    wallClear = clamp((dd - du) * 20 * dir, -1, 1);
  }

  const pcrBias = l1.pcr != null ? clamp(((l1.pcr - 1) / 0.5) * dir, -1, 1) : 0;
  const brRatio = l1.breadth.length ? l1.above / l1.breadth.length : 0.5;
  const breadthAlign = (brRatio - 0.5) * 2 * dir;
  const rsiZone = l1.rsi != null ? clamp(((l1.rsi - 50) / 35) * dir, -1, 1) : 0;
  const vwapDist =
    l1.vwap != null && l1.px != null ? clamp(((l1.px - l1.vwap) / Math.max(1, atr)) * dir, -1, 1) : 0;

  const oiRaw =
    l1.buildup === 'LONG BUILDUP' || l1.buildup === 'SHORT COVERING'
      ? 1
      : l1.buildup === 'SHORT BUILDUP' || l1.buildup === 'LONG UNWINDING'
      ? -1
      : 0;
  const oiBuildup = oiRaw * dir;

  const totalDexAbs = exp.ok ? Math.max(1, Math.abs(exp.callDex) + Math.abs(exp.putDex)) : 1;
  const dexFlow = exp.ok ? clamp((exp.netDex / totalDexAbs) * dir, -1, 1) : 0;
  const momScore = mom.ok ? ((mom.score - 50) / 50) * dir : 0;
  const squeezeScore = mom.ok && mom.parts ? (mom.parts.squeeze.v - 50) / 50 : 0;
  const skewBias = mom.ok && mom.parts ? clamp(mom.parts.skew.raw * 5 * dir, -1, 1) : 0;

  const sb = sessionBucket(utcMs);
  const sessionWindow = sb === 'OPEN' ? 0.6 : sb === 'POWER_HOUR' ? 0.4 : sb === 'MIDDAY' ? -0.3 : -0.8;
  const conviction = clamp(Math.abs(cons.comb) / 100, 0, 1);

  return [
    regimeAlign,
    stAlign,
    gexNeg,
    flipAlign,
    wallClear,
    pcrBias,
    breadthAlign,
    rsiZone,
    vwapDist,
    oiBuildup,
    dexFlow,
    momScore,
    squeezeScore,
    skewBias,
    sessionWindow,
    conviction,
  ];
}

export function predictWinProbability(model: AiModelState, features: number[]): number {
  let z = model.bias;
  const n = Math.min(model.weights.length, features.length);
  for (let i = 0; i < n; i++) {
    z += model.weights[i] * features[i];
  }
  return 1 / (1 + Math.exp(-clamp(z, -12, 12)));
}

/**
 * Online L2-regularized logistic update.
 * Trade outcomes get sampleWeight = 1.0; live market forward-return observations get sampleWeight = 0.55.
 */
export function applyOnlineUpdate(
  model: AiModelState,
  sample: ReplaySample,
  sampleWeight: number = 1.0
): void {
  const p = predictWinProbability(model, sample.st);
  const err = sample.y - p;
  const mag = clamp(Math.abs(sample.R), 0.25, 3.0) * sampleWeight;
  const lr = model.lr;

  for (let i = 0; i < model.weights.length; i++) {
    const feat = sample.st[i] ?? 0;
    model.weights[i] = clamp(model.weights[i] + lr * (err * feat * mag - 0.0012 * model.weights[i]), -4, 4);
  }
  model.bias = clamp(model.bias + lr * err * mag * 0.35, -2, 2);

  model.replay.push(sample);
  if (model.replay.length > 1000) {
    model.replay.shift();
  }

  const stat = model.strategyStats[sample.strategy] || { n: 0, wins: 0, sumR: 0 };
  stat.n++;
  if (sample.y > 0) stat.wins++;
  stat.sumR += sample.R;
  model.strategyStats[sample.strategy] = stat;

  model.totalSamples++;
  if (sample.source === 'TRADE') {
    model.tradeSamples++;
    model.consecLoss = sample.y > 0 ? 0 : model.consecLoss + 1;
  } else {
    model.marketSamples++;
  }

  if (sample.y > 0) model.wins++;
  else model.losses++;
  model.sumR += sample.R;
  model.epsilon = Math.max(0.02, model.epsilon * 0.99);

  model.curve.push({
    n: model.totalSamples,
    exp: model.sumR / model.totalSamples,
    wr: model.wins / model.totalSamples,
    eps: model.epsilon,
  });
  if (model.curve.length > 250) {
    model.curve.shift();
  }
  model.updatedAt = Date.now();
}

/**
 * Purged & Embargoed Walk-Forward Cross Validation.
 * Ensures out-of-sample expectancy > +0.05R on >= 60% of folds before unlocking live sizing boost.
 */
export function runPurgedWalkForwardCv(model: AiModelState): CvResult {
  const rep = model.replay;
  if (rep.length < 12) {
    const res: CvResult = {
      folds: [],
      ready: false,
      note: `Need >= 12 samples for CV (currently ${rep.length})`,
    };
    model.cvReady = false;
    model.cvSummary = res;
    return res;
  }

  const trainSize = Math.max(8, Math.floor(rep.length * 0.5));
  const testSize = Math.max(4, Math.floor(rep.length * 0.18));
  const purge = 2;
  const embargo = 1;
  const folds: CvFold[] = [];

  let cursor = trainSize;
  let fi = 1;

  while (cursor + purge + embargo + testSize <= rep.length && fi <= 6) {
    const tr = rep.slice(0, Math.max(1, cursor - purge));
    const te = rep.slice(cursor + purge + embargo, cursor + purge + embargo + testSize);

    const w = AI_FEATURES.map(() => 0);
    let b = 0;
    const lr = 0.1;

    for (let ep = 0; ep < 35; ep++) {
      for (const x of tr) {
        let z = b;
        for (let i = 0; i < w.length; i++) z += w[i] * (x.st[i] ?? 0);
        const p = 1 / (1 + Math.exp(-clamp(z, -12, 12)));
        const e = (x.y - p) * clamp(Math.abs(x.R), 0.25, 3);
        for (let j = 0; j < w.length; j++) {
          w[j] = clamp(w[j] + lr * e * (x.st[j] ?? 0) - 0.0012 * w[j], -4, 4);
        }
        b = clamp(b + lr * e * 0.3, -2, 2);
      }
    }

    let sumR = 0;
    let wins = 0;
    let eq = 0;
    let peak = 0;
    let dd = 0;
    let taken = 0;

    for (const x of te) {
      let z = b;
      for (let i = 0; i < w.length; i++) z += w[i] * (x.st[i] ?? 0);
      const p = 1 / (1 + Math.exp(-clamp(z, -12, 12)));
      if (p >= 0.5) {
        taken++;
        sumR += x.R;
        if (x.R > 0) wins++;
        eq += x.R;
        peak = Math.max(peak, eq);
        dd = Math.max(dd, peak - eq);
      }
    }

    const expR = taken > 0 ? sumR / taken : 0;
    folds.push({
      fold: fi,
      train: tr.length,
      purge,
      embargo,
      test: te.length,
      exp: +expR.toFixed(3),
      wr: taken > 0 ? +(wins / taken * 100).toFixed(1) : 0,
      dd: +(dd * 100).toFixed(1),
      verdict: expR > 0.05 ? 'PASS' : expR > -0.05 ? 'FLAT' : 'FAIL',
    });
    cursor += testSize;
    fi++;
  }

  const pos = folds.filter((f) => f.exp > 0.05).length;
  const ready = folds.length >= 2 && pos >= Math.ceil(folds.length * 0.6);
  const res: CvResult = {
    folds,
    ready,
    note: ready
      ? `Validated (${pos}/${folds.length} positive OOS folds) — AI skill boost active`
      : `Gated (${pos}/${folds.length} positive OOS folds) — collecting more live data`,
  };

  model.cvFolds = folds.length;
  model.cvPosFolds = pos;
  model.cvReady = ready;
  model.cvSummary = res;
  return res;
}

/**
 * Bootstraps Self-Learning AI from REAL Angel One historical 5-minute OHLCV candles
 * (strictly non-lookahead sequential feature extraction with 15m = 3-bar forward outcomes).
 * Zero synthetic data — uses actual NSE historical futures/index bars only.
 */
export function bootstrapModelFromRealCandles(
  model: AiModelState,
  k: UnderlyingSymbol,
  candles: Candle[],
  maxSteps: number = 60
): { added: number; wins: number } {
  if (!candles || candles.length < 30) return { added: 0, wins: 0 };

  const existingTs = new Set(model.replay.filter((r) => r.k === k).map((r) => r.at));
  const start = Math.max(24, candles.length - maxSteps * 3 - 4);
  const horizonBars = 3; // 3 x 5m = 15-minute forward horizon
  let added = 0;
  let wins = 0;

  for (let i = start; i + horizonBars < candles.length; i += 3) {
    const bar = candles[i];
    if (existingTs.has(bar.t)) continue;

    const slice = candles.slice(Math.max(0, i - 60), i + 1);
    const closes = slice.map((c) => c.c);
    const e20 = ema(closes, 20);
    const e50 = ema(closes, 50);
    const rsi = wilderRsi(slice, 14) ?? 50;
    const atr = wilderAtr(slice, 14) || bar.c * 0.0016;
    const st = superTrend(slice, 10, 3);
    const barDate = istDateKey(bar.t);
    const sameDay = slice.filter((c) => istDateKey(c.t) === barDate);
    const vw = sessionVwap(sameDay.length ? sameDay : slice) ?? bar.c;
    const orb = openingRange(sameDay.length ? sameDay : slice, 3);

    const bullBias = (e20 && e50 && bar.c > e20 && e20 > e50 ? 1 : 0) + (bar.c > vw ? 1 : 0) + (st?.direction === 'BULL' ? 1 : 0);
    const bearBias = (e20 && e50 && bar.c < e20 && e20 < e50 ? 1 : 0) + (bar.c < vw ? 1 : 0) + (st?.direction === 'BEAR' ? 1 : 0);
    if (bullBias === bearBias) continue;

    const side: OptionBuySide = bullBias > bearBias ? 'BUY_CE' : 'BUY_PE';
    const dir = side === 'BUY_CE' ? 1 : -1;

    const regimeAlign = bullBias >= 2 || bearBias >= 2 ? 1 : 0;
    const stAlign = (st ? (st.direction === 'BULL' ? 1 : -1) : 0) * dir;
    const rsiZone = clamp(((rsi - 50) / 35) * dir, -1, 1);
    const vwapDist = clamp(((bar.c - vw) / Math.max(1, atr)) * dir, -1, 1);
    const orbSignal =
      orb.high != null && bar.c > orb.high
        ? 0.8 * dir
        : orb.low != null && bar.c < orb.low
        ? -0.8 * dir
        : 0;
    const sb = sessionBucket(bar.t);
    const sessWin = sb === 'OPEN' ? 0.6 : sb === 'POWER_HOUR' ? 0.4 : sb === 'MIDDAY' ? -0.3 : -0.6;
    const conv = clamp((Math.abs(bullBias - bearBias) / 3) * 0.8 + (Math.abs(vwapDist) > 0.3 ? 0.2 : 0), 0, 1);

    const vec = [
      regimeAlign,
      stAlign,
      0,
      orbSignal,
      0,
      0,
      0,
      rsiZone,
      vwapDist,
      0,
      0,
      clamp((rsi - 50) / 30, -1, 1) * dir,
      0,
      0,
      sessWin,
      conv,
    ];

    const fwd = candles[i + horizonBars];
    const pctMove = ((fwd.c - bar.c) / bar.c) * 100 * dir;
    const rEst = clamp((pctMove - 0.08) / 0.16, -1.5, 2.5);
    const win = rEst > 0 ? 1 : 0;

    applyOnlineUpdate(
      model,
      {
        st: vec,
        y: win,
        R: +rEst.toFixed(3),
        at: bar.t,
        k,
        side,
        source: 'LIVE_MARKET',
        strategy: stAlign > 0 ? 'HIST_TREND_15M' : 'HIST_VWAP_15M',
      },
      0.4
    );
    added++;
    if (win) wins++;
  }

  if (model.totalSamples >= 12) {
    runPurgedWalkForwardCv(model);
  }
  return { added, wins };
}

export function distillDailyLesson(
  model: AiModelState,
  istDate: string,
  underlying: string
): { title: string; summary: string; winRate: number; expectancyR: number; sampleCount: number } | null {
  const recent = model.replay.slice(-20);
  if (recent.length < 3) return null;

  const wins = recent.filter((x) => x.R > 0);
  const losses = recent.filter((x) => x.R <= 0);
  const avg = (arr: ReplaySample[]) =>
    arr.length ? arr.reduce((s, x) => s + x.R, 0) / arr.length : 0;

  let topIdx = 0;
  let topAbs = 0;
  let negIdx = 0;
  let negVal = 0;
  for (let i = 0; i < model.weights.length; i++) {
    if (Math.abs(model.weights[i]) > topAbs) {
      topAbs = Math.abs(model.weights[i]);
      topIdx = i;
    }
    if (model.weights[i] < negVal) {
      negVal = model.weights[i];
      negIdx = i;
    }
  }
  const topLabel = AI_FEATURE_LABELS[topIdx] || 'Momentum';
  const topWeight = model.weights[topIdx] || 0;
  const negLabel = AI_FEATURE_LABELS[negIdx] || 'VWAP distance';

  const byStrat: Record<string, number[]> = {};
  for (const s of recent) {
    (byStrat[s.strategy] ||= []).push(s.R);
  }
  let bestStrat = 'CONFLUENCE';
  let bestAvg = -99;
  for (const [st, arr] of Object.entries(byStrat)) {
    const a = arr.reduce((x, y) => x + y, 0) / arr.length;
    if (a > bestAvg) {
      bestAvg = a;
      bestStrat = st;
    }
  }

  const wr = Math.round((wins.length / recent.length) * 100);
  const expR = +avg(recent).toFixed(2);
  const cvTag = model.cvReady ? 'CV PASS' : `CV ${model.cvPosFolds}/${model.cvFolds}`;

  let summary: string;
  if (losses.length > wins.length) {
    summary = `[${cvTag}] Recent WR ${wr}% (${wins.length}/${recent.length}, ${expR >= 0 ? '+' : ''}${expR}R). Dominant edge: "${topLabel}" (${topWeight >= 0 ? '+' : ''}${topWeight.toFixed(2)}); drag from "${negLabel}" (${negVal.toFixed(2)}). Avoid counter-trend entries without SuperTrend + VWAP.`;
  } else if (avg(wins) > 1.0) {
    summary = `[${cvTag}] Strong edge: ${wr}% WR, winners avg +${avg(wins).toFixed(2)}R (${expR >= 0 ? '+' : ''}${expR}R net). Top driver: "${topLabel}" (+${topWeight.toFixed(2)}); best playbook: ${bestStrat} (+${bestAvg.toFixed(2)}R).`;
  } else {
    summary = `[${cvTag}] Steady session (${wr}% WR, ${expR >= 0 ? '+' : ''}${expR}R). Top driver "${topLabel}", best setup ${bestStrat}. Keep strict SL & avoid midday chop.`;
  }

  return {
    title: `${istDate} · ${underlying} Review`,
    summary,
    winRate: wr,
    expectancyR: expR,
    sampleCount: recent.length,
  };
}
