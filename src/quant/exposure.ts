/**
 * Option Exposure Stack: GEX, DEX, VEX, CHEX, Scenario Curve, Interpolated Zero-Gamma Flip,
 * Max Pain, and Multi-Expiry Gamma Surface.
 *
 * CRITICAL QUANT FIXES:
 * 1. Angel One `opnInterest` / `open_interest` is ALREADY in absolute quantity (shares/units),
 *    NOT in number of lots! Multiplying by `lot` again in GEX/DEX/VEX/CHEX inflated exposures
 *    by 65x (NIFTY) and 30x (BANKNIFTY). Fixed cleanly here.
 * 2. Exact consistent units:
 *    - GEX: ₹ Cr delta change per +1% spot move = sign * gamma * effQty * spot^2 * 0.01 / 1e7
 *    - DEX: ₹ Cr delta change per +1% spot move = sign * delta * effQty * spot * 0.01 / 1e7
 *    - VEX: ₹ Cr delta change per +1% IV move   = sign * vanna_per_1pct * effQty * spot / 1e7
 *    - CHEX: ₹ Cr delta change per calendar day = sign * charm_per_day * effQty * spot / 1e7
 * 3. Dealer sign (`flow` mode): When customers buy aggressively (`doi > 0 && ag > 0.05`),
 *    dealers are net SHORT (`-1`), i.e., negative gamma. When customers write/sell (`doi > 0 && ag < -0.05`),
 *    dealers are net LONG (`+1`), i.e., positive gamma. Legacy code inverted this!
 * 4. Zero-Gamma Flip: Solved via linear interpolation on the spot-shock NetGEX(S) curve
 *    where dealer gamma flips from negative to positive, NOT left-to-right cumulative strike sum!
 */

import { bsmGreeks, inferImpliedForward, solveImpliedVol } from './bsm';
import { clamp, median } from './indicators';

export type DealerSignMode = 'flow' | 'classic' | 'both';
export type ExposureMetric = 'GEX' | 'DEX' | 'VEX' | 'CHEX';

export interface OptionLegQuote {
  token: string;
  symbol: string;
  strike: number;
  type: 'CE' | 'PE';
  lot: number;
  ltp: number | null;
  close: number | null;
  oi: number | null;     // Absolute quantity (units) from Angel One
  doi: number | null;    // Change from session baseline (units)
  vol: number | null;
  atp: number | null;
  bid: number | null;
  ask: number | null;
  tbq: number | null;
  tsq: number | null;
  volAvg: number | null;
  ageMs: number | null;
  src: string | null;
}

export interface ChainStrikeRow {
  k: number;
  ce: OptionLegQuote | null;
  pe: OptionLegQuote | null;
}

export interface ExposureStrikeRow {
  k: number;
  gex: number;   // ₹ (divide by 1e7 for ₹ Cr)
  cgex: number;
  pgex: number;
  dex: number;   // ₹ per 1% spot move
  vex: number;   // ₹ per 1% IV move
  chex: number;  // ₹ per calendar day
  gC: number;
  gP: number;
  oiC: number;
  oiP: number;
  effC: number;
  effP: number;
  ivC: number;
  ivP: number;
  deltaC: number;
  deltaP: number;
  vegaC: number;
  thetaC: number;
  vegaP: number;
  thetaP: number;
  flow: number;
  role: 'CALL WALL' | 'PUT WALL' | 'PIN / DAMPER' | 'ACCELERANT' | 'NEUTRAL';
  score: number;
  ce: OptionLegQuote | null;
  pe: OptionLegQuote | null;
  sC: number;
  sP: number;
  cum: number;
  dcum: number;
  vcum: number;
  hcum: number;
}

export interface ScenarioPoint {
  spot: number;
  pct: number;
  call: number;
  put: number;
  net: number;
}

export interface ExposureSummary {
  ok: boolean;
  reason?: string;
  rows: ExposureStrikeRow[];
  scored: ExposureStrikeRow[];
  netGex: number;
  netDex: number;
  netVex: number;
  netChex: number;
  callGex: number;
  putGex: number;
  callDex: number;
  putDex: number;
  flip: number | null;
  callWall: number | null;
  putWall: number | null;
  maxPain: number | null;
  spot: number;
  forward: number;
  T: number;
  dte: number;
  lot: number;
  ivMed: number;
  regime: string;
  dexBias: string;
  n: number;
  at: number;
}

export interface ExposureConfig {
  flowWeight: number;
  focus: number;
  signMode: DealerSignMode;
  scenarioSpanPct: number;
}

export function orderBookAggression(leg: OptionLegQuote | null): number {
  if (!leg) return 0;
  if (leg.tbq != null && leg.tbq > 0 && leg.tsq != null && leg.tsq > 0) {
    return clamp((leg.tbq - leg.tsq) / (leg.tbq + leg.tsq), -1, 1);
  }
  if (leg.bid != null && leg.bid > 0 && leg.ask != null && leg.ask > 0 && leg.ltp != null && leg.ltp > 0) {
    const mid = (leg.bid + leg.ask) / 2;
    return clamp((leg.ltp - mid) / Math.max(mid * 0.001, 0.05), -1, 1);
  }
  if (leg.doi != null && leg.vol != null && leg.vol > 0) {
    return clamp(leg.doi / Math.max(leg.vol, 1), -1, 1);
  }
  return 0;
}

/**
 * Returns dealer position sign (+1 = dealer long option / long gamma, -1 = dealer short option / short gamma).
 */
export function inferDealerPositionSign(
  side: 'CE' | 'PE',
  leg: OptionLegQuote | null,
  mode: DealerSignMode
): number {
  if (mode === 'classic') {
    // Classic SpotGamma convention: dealers short puts (-1), long overwritten calls (+1)
    return side === 'CE' ? 1 : -1;
  }
  if (mode === 'both') {
    return 1;
  }
  const ag = orderBookAggression(leg);
  const doi = leg && leg.doi != null ? leg.doi : 0;

  // Customer buying aggressively opening positions -> dealer is short (-1)
  if (doi > 0 && ag > 0.05) return -1;
  // Customer writing/selling opening positions -> dealer is long (+1)
  if (doi > 0 && ag < -0.05) return 1;
  // Short covering (OI drops with aggressive buying) -> unwind of dealer long -> tilt -1
  if (doi < 0 && ag > 0.05) return -1;
  // Long liquidation (OI drops with aggressive selling) -> tilt +1
  if (doi < 0 && ag < -0.05) return 1;

  // Fallback to classic convention when net flow is ambiguous
  return side === 'CE' ? 1 : -1;
}

/**
 * Directional option delta exposure sign (+ = bullish tape/support, - = bearish resistance/demand).
 * Note: Call delta > 0, Put delta < 0.
 *  - Customer aggressive buying: +1 (CE buyer is bullish +delta; PE buyer is bearish -|delta|).
 *  - Customer writing / classic writer equilibrium: -1 (CE seller adds -delta resistance; PE seller adds +|delta| support).
 */
export function inferDirectionalDeltaSign(
  side: 'CE' | 'PE',
  leg: OptionLegQuote | null,
  mode: DealerSignMode
): number {
  if (mode === 'flow') {
    const ag = orderBookAggression(leg);
    const doi = leg && leg.doi != null ? leg.doi : 0;
    if (doi > 0 && ag > 0.05) return 1;
    if (doi > 0 && ag < -0.05) return -1;
    if (doi < 0 && ag > 0.05) return 1;
    if (doi < 0 && ag < -0.05) return -1;
  }
  // Writer resistance/support convention: Calls overhead (-deltaC) vs Puts support (+|deltaP|)
  return -1;
}

export function computeExposureSummary(
  rows: ChainStrikeRow[],
  spot: number,
  T: number,
  lot: number,
  exactExpiryFuturesLtp: number | null,
  monthlyFutures: { ltp: number; T: number } | null,
  cfg: ExposureConfig
): ExposureSummary {
  const empty: ExposureSummary = {
    ok: false,
    reason: 'DATA REQUIRED',
    rows: [],
    scored: [],
    netGex: 0,
    netDex: 0,
    netVex: 0,
    netChex: 0,
    callGex: 0,
    putGex: 0,
    callDex: 0,
    putDex: 0,
    flip: null,
    callWall: null,
    putWall: null,
    maxPain: null,
    spot,
    forward: spot,
    T,
    dte: T * 365,
    lot,
    ivMed: 0.14,
    regime: 'UNKNOWN',
    dexBias: 'UNKNOWN',
    n: 0,
    at: Date.now(),
  };

  if (!(spot > 0) || !rows.length || !(T > 0)) {
    return empty;
  }

  const fresh = rows.filter((r) => (r.ce && r.ce.ltp != null && r.ce.ltp > 0) || (r.pe && r.pe.ltp != null && r.pe.ltp > 0));
  if (fresh.length < 3) {
    return { ...empty, reason: `Chain too thin (${fresh.length} strikes)` };
  }

  // Solve exact implied forward F(T) for this expiry using Put-Call Parity
  const forward = inferImpliedForward(
    spot,
    T,
    fresh.map((r) => ({
      strike: r.k,
      ceLtp: r.ce?.ltp ?? null,
      peLtp: r.pe?.ltp ?? null,
    })),
    exactExpiryFuturesLtp,
    monthlyFutures
  );

  // First pass: solve IVs across all liquid quotes to derive median fallback IV
  const ivs: number[] = [];
  for (const r of fresh) {
    if (r.ce && r.ce.ltp != null && r.ce.ltp > 0) {
      const iv = solveImpliedVol(r.ce.ltp, spot, forward, r.k, T, 'CE');
      if (iv) ivs.push(iv);
    }
    if (r.pe && r.pe.ltp != null && r.pe.ltp > 0) {
      const iv = solveImpliedVol(r.pe.ltp, spot, forward, r.k, T, 'PE');
      if (iv) ivs.push(iv);
    }
  }
  const ivMed = median(ivs) ?? 0.14;

  const maxCeOi = Math.max(0, ...fresh.map((x) => x.ce?.oi ?? 0));
  const maxPeOi = Math.max(0, ...fresh.map((x) => x.pe?.oi ?? 0));
  const totalCeOi = fresh.reduce((a, x) => a + (x.ce?.oi ?? 0), 0);
  const totalPeOi = fresh.reduce((a, x) => a + (x.pe?.oi ?? 0), 0);
  const avgVol =
    fresh.reduce((a, x) => a + (x.ce?.vol ?? 0) + (x.pe?.vol ?? 0), 0) / Math.max(1, fresh.length);
  const avgOi = (totalCeOi + totalPeOi) / Math.max(1, fresh.length);
  const atmG = bsmGreeks(spot, forward, spot, T, ivMed, 'CE')?.gamma ?? 0;
  const gRef = 2 * atmG;

  const list: ExposureStrikeRow[] = [];
  let netG = 0;
  let netD = 0;
  let netV = 0;
  let netC = 0;
  let cG = 0;
  let pG = 0;
  let cD = 0;
  let pD = 0;

  // Scales: OI & Volume from Angel One are ALREADY in units/shares (not lots)!
  const gScale = spot * spot * 0.01;
  const dScale = spot * 0.01; // per +1% spot move
  const vScale = spot;        // vanna is already per +1% IV move

  for (const r of fresh) {
    const ce = r.ce;
    const pe = r.pe;

    const ivC = ce && ce.ltp != null && ce.ltp > 0 ? solveImpliedVol(ce.ltp, spot, forward, r.k, T, 'CE') ?? ivMed : ivMed;
    const ivP = pe && pe.ltp != null && pe.ltp > 0 ? solveImpliedVol(pe.ltp, spot, forward, r.k, T, 'PE') ?? ivMed : ivMed;

    const gc = bsmGreeks(spot, forward, r.k, T, ivC, 'CE') ?? {
      price: 0, delta: 0, gamma: 0, vega: 0, theta: 0, vanna: 0, charm: 0,
    };
    const gp = bsmGreeks(spot, forward, r.k, T, ivP, 'PE') ?? {
      price: 0, delta: 0, gamma: 0, vega: 0, theta: 0, vanna: 0, charm: 0,
    };

    const oiC = ce && ce.oi != null && ce.oi > 0 ? ce.oi : 0;
    const oiP = pe && pe.oi != null && pe.oi > 0 ? pe.oi : 0;
    const volC = ce?.vol ?? 0;
    const volP = pe?.vol ?? 0;

    const effC = oiC + cfg.flowWeight * Math.max(0, volC) * Math.abs(orderBookAggression(ce));
    const effP = oiP + cfg.flowWeight * Math.max(0, volP) * Math.abs(orderBookAggression(pe));

    const sC = inferDealerPositionSign('CE', ce, cfg.signMode);
    const sP = inferDealerPositionSign('PE', pe, cfg.signMode);
    const dC = inferDirectionalDeltaSign('CE', ce, cfg.signMode);
    const dP = inferDirectionalDeltaSign('PE', pe, cfg.signMode);

    const cgex = sC * gc.gamma * effC * gScale;
    const pgex = sP * gp.gamma * effP * gScale;
    const cdex = dC * gc.delta * effC * dScale;
    const pdex = dP * gp.delta * effP * dScale;
    const cvex = sC * gc.vanna * effC * vScale;
    const pvex = sP * gp.vanna * effP * vScale;
    const cchex = sC * gc.charm * effC * spot;
    const pchex = sP * gp.charm * effP * spot;

    const netGK = cgex + pgex;
    netG += netGK;
    netD += cdex + pdex;
    netV += cvex + pvex;
    netC += cchex + pchex;
    cG += cgex;
    pG += pgex;
    cD += cdex;
    pD += pdex;

    const doiC = ce?.doi ?? 0;
    const doiP = pe?.doi ?? 0;
    const flow = Math.abs(doiC) + Math.abs(doiP) > 0 ? (doiP - doiC) / (Math.abs(doiC) + Math.abs(doiP)) : 0;

    const dist = Math.abs(r.k - spot) / spot;
    const focusWeight = Math.exp(-Math.pow(dist / (0.012 * Math.max(0.2, cfg.focus)), 2));

    const score = Math.round(
      clamp(((Math.abs(doiC) + Math.abs(doiP)) / Math.max(1, avgOi)) * 30, 0, 30) +
        clamp(((volC + volP) / Math.max(1, avgVol)) * 20, 0, 20) +
        clamp(((gc.gamma + gp.gamma) / Math.max(1e-9, gRef)) * 20, 0, 20) +
        clamp((Math.abs(ivC - ivP) / Math.max(ivMed, 0.01)) * 15, 0, 15) +
        clamp(focusWeight * 15, 0, 15)
    );

    list.push({
      k: r.k,
      gex: netGK,
      cgex,
      pgex,
      dex: cdex + pdex,
      vex: cvex + pvex,
      chex: cchex + pchex,
      gC: gc.gamma,
      gP: gp.gamma,
      oiC,
      oiP,
      effC,
      effP,
      ivC,
      ivP,
      deltaC: gc.delta,
      deltaP: gp.delta,
      vegaC: gc.vega,
      thetaC: gc.theta,
      vegaP: gp.vega,
      thetaP: gp.theta,
      flow,
      role: 'NEUTRAL',
      score,
      ce,
      pe,
      sC,
      sP,
      cum: 0,
      dcum: 0,
      vcum: 0,
      hcum: 0,
    });
  }

  list.sort((a, b) => a.k - b.k);

  let cum = 0;
  let dcum = 0;
  let vcum = 0;
  let hcum = 0;
  for (const row of list) {
    cum += row.gex;
    dcum += row.dex;
    vcum += row.vex;
    hcum += row.chex;
    row.cum = cum;
    row.dcum = dcum;
    row.vcum = vcum;
    row.hcum = hcum;

    if (row.oiC > 0 && row.oiC === maxCeOi) row.role = 'CALL WALL';
    else if (row.oiP > 0 && row.oiP === maxPeOi) row.role = 'PUT WALL';
    else if (row.gex > 0 && Math.abs(row.gex) > Math.abs(netG) * 0.06) row.role = 'PIN / DAMPER';
    else if (row.gex < 0 && Math.abs(row.gex) > Math.abs(netG) * 0.06) row.role = 'ACCELERANT';
  }

  // Call wall = highest positive call OI/GEX; Put wall = highest put OI/GEX
  const cw = list.reduce((m, r) => (r.oiC > m.oiC ? r : m), list[0]);
  const pw = list.reduce((m, r) => (r.oiP > m.oiP ? r : m), list[0]);

  // Max Pain: strike minimizing total option buyer settlement payout at expiry
  let maxPain: number | null = null;
  let painMin = Infinity;
  for (const cand of list) {
    let payout = 0;
    for (const r of list) {
      payout += Math.max(0, cand.k - r.k) * r.oiC + Math.max(0, r.k - cand.k) * r.oiP;
    }
    if (payout < painMin) {
      painMin = payout;
      maxPain = cand.k;
    }
  }

  // Real Zero-Gamma Flip: find where NetGEX(S) crosses zero over spot sweep
  const summaryBase: ExposureSummary = {
    ok: true,
    rows: list,
    scored: list.slice().sort((a, b) => b.score - a.score),
    netGex: netG,
    netDex: netD,
    netVex: netV,
    netChex: netC,
    callGex: cG,
    putGex: pG,
    callDex: cD,
    putDex: pD,
    flip: null,
    callWall: cw && cw.oiC > 0 ? cw.k : null,
    putWall: pw && pw.oiP > 0 ? pw.k : null,
    maxPain,
    spot,
    forward,
    T,
    dte: T * 365,
    lot,
    ivMed,
    regime: netG >= 0 ? 'POSITIVE γ (damping)' : 'NEGATIVE γ (amplifying)',
    dexBias: netD >= 0 ? 'BULLISH delta' : 'BEARISH delta',
    n: list.length,
    at: Date.now(),
  };

  summaryBase.flip = solveZeroGammaFlip(summaryBase, Math.max(4, Math.min(10, cfg.scenarioSpanPct)));
  return summaryBase;
}

export function scenarioSweep(
  exp: ExposureSummary,
  metric: ExposureMetric,
  spanPct: number,
  steps: number = 41
): ScenarioPoint[] {
  if (!exp.ok || !exp.rows.length) return [];
  const pts: ScenarioPoint[] = [];
  const span = spanPct / 100;
  const basisRatio = exp.forward > 0 && exp.spot > 0 ? exp.forward / exp.spot : 1;

  for (let i = 0; i < steps; i++) {
    const f = 1 - span + (2 * span * i) / (steps - 1);
    const sp = exp.spot * f;
    const fw = sp * basisRatio;
    let callVal = 0;
    let putVal = 0;

    for (const r of exp.rows) {
      const gc = bsmGreeks(sp, fw, r.k, exp.T, r.ivC, 'CE');
      const gp = bsmGreeks(sp, fw, r.k, exp.T, r.ivP, 'PE');
      if (!gc || !gp) continue;

      if (metric === 'DEX') {
        const dC = inferDirectionalDeltaSign('CE', r.ce, 'classic');
        const dP = inferDirectionalDeltaSign('PE', r.pe, 'classic');
        callVal += dC * gc.delta * r.effC * sp * 0.01;
        putVal += dP * gp.delta * r.effP * sp * 0.01;
      } else {
        let sc: number;
        let vc: number;
        let vp: number;
        if (metric === 'VEX') {
          sc = sp;
          vc = gc.vanna;
          vp = gp.vanna;
        } else if (metric === 'CHEX') {
          sc = sp;
          vc = gc.charm;
          vp = gp.charm;
        } else {
          sc = sp * sp * 0.01;
          vc = gc.gamma;
          vp = gp.gamma;
        }
        callVal += r.sC * vc * r.effC * sc;
        putVal += r.sP * vp * r.effP * sc;
      }
    }

    pts.push({
      spot: sp,
      pct: (f - 1) * 100,
      call: callVal,
      put: putVal,
      net: callVal + putVal,
    });
  }
  return pts;
}

/**
 * Finds the spot price closest to current spot where NetGEX(S) crosses zero.
 */
export function solveZeroGammaFlip(exp: ExposureSummary, spanPct: number = 6): number | null {
  const pts = scenarioSweep(exp, 'GEX', spanPct, 49);
  if (pts.length < 2) return null;

  let bestFlip: number | null = null;
  let bestDist = Infinity;

  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1];
    const b = pts[i];
    if ((a.net < 0 && b.net >= 0) || (a.net > 0 && b.net <= 0)) {
      const denom = b.net - a.net;
      const frac = Math.abs(denom) > 1e-9 ? -a.net / denom : 0.5;
      const crossSpot = a.spot + frac * (b.spot - a.spot);
      const d = Math.abs(crossSpot - exp.spot);
      if (d < bestDist) {
        bestDist = d;
        bestFlip = Math.round(crossSpot * 10) / 10;
      }
    }
  }
  return bestFlip;
}
