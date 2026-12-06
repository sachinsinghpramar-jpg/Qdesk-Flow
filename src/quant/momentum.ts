/**
 * 6-Component Composite Momentum Engine, 4-Component Gamma Squeeze Detector, and IV Skew Ladder.
 */

import type { ExposureSummary } from './exposure';
import { clamp } from './indicators';

export interface MomentumWeights {
  gex: number;
  flow: number;
  squeeze: number;
  vanna: number;
  skew: number;
}

export interface MomentumHistoryPoint {
  t: number;
  score: number;
  gex: number;
  flow: number;
  sq: number;
  gexRaw: number;
  iv: number;
}

export interface MomentumResult {
  ok: boolean;
  score: number;
  label: 'BULLISH MOMENTUM' | 'BEARISH MOMENTUM' | 'NEUTRAL / RANGE' | 'DATA REQUIRED';
  parts: {
    gex: { v: number; raw: number };
    flow: { v: number; bull: number; bear: number; norm: number };
    squeeze: {
      v: number;
      conc: number;
      gTrend: number;
      pcr: number;
      dist: number;
      comps: [number, number, number, number];
      maxOi: number | null;
    };
    vanna: { v: number; ivRising: boolean };
    skew: { v: number; raw: number };
  } | null;
  at: number;
}

export function computeMomentum(
  exp: ExposureSummary,
  pcr: number | null,
  weights: MomentumWeights,
  history: MomentumHistoryPoint[]
): MomentumResult {
  if (!exp.ok || !exp.rows.length) {
    return { ok: false, score: 50, label: 'DATA REQUIRED', parts: null, at: Date.now() };
  }

  const spot = exp.spot;
  const rows = exp.rows;

  // 1. Net GEX component: negative gamma amplifies upside/downside breakout speed;
  // below zero-gamma flip adds volatility expansion bias
  const totalGammaAbs = Math.max(1, Math.abs(exp.callGex) + Math.abs(exp.putGex));
  const gexNorm = clamp(exp.netGex / totalGammaAbs, -1, 1);
  // Also blend DEX bias direction so negative GEX aligns with directional flow instead of always bullish
  const totalDeltaAbs = Math.max(1, Math.abs(exp.callDex) + Math.abs(exp.putDex));
  const dexNorm = clamp(exp.netDex / totalDeltaAbs, -1, 1);
  let gexSig = clamp(50 + dexNorm * 35 + (exp.netGex < 0 ? Math.sign(dexNorm || 1) * 15 : -gexNorm * 10), 0, 100);
  if (exp.flip != null && spot < exp.flip) {
    gexSig = clamp(gexSig - 8, 0, 100);
  }

  // 2. Delta-weighted option volume flow (Calls vs Puts)
  let bull = 0;
  let bear = 0;
  for (const r of rows) {
    bull += (r.ce?.vol ?? 0) * Math.abs(r.deltaC);
    bear += (r.pe?.vol ?? 0) * Math.abs(r.deltaP);
  }
  const totFlow = bull + bear;
  const flowNorm = totFlow > 0 ? (bull - bear) / totFlow : 0;
  const flowSig = clamp(50 + flowNorm * 50, 0, 100);

  // 3. 4-Component Gamma Squeeze Detector (0..100)
  const above = rows.filter((r) => r.k > spot);
  const callAbove = above.reduce((a, r) => a + r.oiC, 0);
  const totCall = rows.reduce((a, r) => a + r.oiC, 0);
  const conc = totCall > 0 ? callAbove / totCall : 0;
  const cPts = clamp(conc / 0.7, 0, 1) * 30;

  const lastHist = history.length > 1 ? history[history.length - 1] : null;
  const gTrend = lastHist ? (exp.netGex < lastHist.gexRaw ? 1 : 0) : 0;
  const gPts = gTrend * 30;

  const pcrVal = pcr ?? 1;
  const pPts = clamp((1.2 - pcrVal) / 0.6, 0, 1) * 20;

  const maxCallRow = rows.reduce((m, r) => (r.oiC > m.oiC ? r : m), rows[0]);
  const distToMax = maxCallRow ? Math.abs(maxCallRow.k - spot) / spot : 1;
  const dPts = clamp((0.02 - distToMax) / 0.02, 0, 1) * 20;

  const squeezeScore = Math.round(cPts + gPts + pPts + dPts);

  // 4. Vanna exposure + IV direction
  const vexNorm = clamp(exp.netVex / Math.max(1, Math.abs(exp.netVex) * 2 + 1e6), -1, 1);
  const ivRising = lastHist ? exp.ivMed > lastHist.iv : false;
  const vannaSig = clamp(50 + vexNorm * 35 + (ivRising && exp.netVex > 0 ? 15 : ivRising && exp.netVex < 0 ? -15 : 0), 0, 100);

  // 5. ATM IV Skew: (Put IV - Call IV) / avg IV
  const atmRow = rows.reduce((m, r) => (Math.abs(r.k - spot) < Math.abs(m.k - spot) ? r : m), rows[0]);
  const avgIv = atmRow ? (atmRow.ivP + atmRow.ivC) / 2 : 0.14;
  const skewRaw = avgIv > 0 && atmRow ? (atmRow.ivP - atmRow.ivC) / avgIv : 0;
  const skewSig = clamp(50 - skewRaw * 160, 0, 100);

  const wSum = weights.gex + weights.flow + weights.squeeze + weights.vanna + weights.skew || 1;
  const rawScore =
    (weights.gex * gexSig +
      weights.flow * flowSig +
      weights.squeeze * squeezeScore +
      weights.vanna * vannaSig +
      weights.skew * skewSig) /
    wSum;

  const score = Math.round(clamp(rawScore, 0, 100));
  const label: MomentumResult['label'] =
    score > 60 ? 'BULLISH MOMENTUM' : score < 40 ? 'BEARISH MOMENTUM' : 'NEUTRAL / RANGE';

  return {
    ok: true,
    score,
    label,
    parts: {
      gex: { v: Math.round(gexSig), raw: exp.netGex },
      flow: { v: Math.round(flowSig), bull, bear, norm: flowNorm },
      squeeze: {
        v: squeezeScore,
        conc,
        gTrend,
        pcr: pcrVal,
        dist: distToMax,
        comps: [cPts, gPts, pPts, dPts],
        maxOi: maxCallRow?.oiC > 0 ? maxCallRow.k : null,
      },
      vanna: { v: Math.round(vannaSig), ivRising },
      skew: { v: Math.round(skewSig), raw: skewRaw },
    },
    at: Date.now(),
  };
}
