/**
 * Generalized Black-Scholes-Merton / Black-76 Option Pricing & Greeks Engine
 * Calibrated for Indian NSE Index Options (European-style cash-settled).
 *
 * Key fixes over legacy implementation:
 * 1. Weekly NSE options do NOT have weekly futures; using a 25-day monthly future as F
 *    for a 1-day weekly option caused huge IV & skew distortion. We solve the exact
 *    Put-Call Parity implied forward F = K + exp(r*T)*(C - P) across liquid near-ATM strikes,
 *    or interpolate carry from monthly futures / spot when parity pairs are unavailable.
 * 2. Eliminates double-counting of risk-free rate r inside d1 when pricing off forward F.
 * 3. Corrects Theta (includes carry & rate terms), Vanna (no double /100), and Charm formulas.
 */

export const INDIA_RISK_FREE_RATE = 0.065; // ~6.5% RBI repo / 91-day T-bill benchmark

export interface Greeks {
  price: number;
  delta: number;   // Spot delta: Call in (0, 1], Put in [-1, 0)
  gamma: number;   // Spot gamma: d(delta)/dS
  vega: number;    // Price change per +1% (+0.01) IV move
  theta: number;   // Price change per 1 calendar day decay
  vanna: number;   // Spot delta change per +1% (+0.01) IV move
  charm: number;   // Spot delta change per 1 calendar day (-d(delta)/dt / 365)
}

export function normPdf(x: number): number {
  return Math.exp(-0.5 * x * x) / Math.sqrt(2 * Math.PI);
}

export function normCdf(x: number): number {
  const t = 1 / (1 + 0.2316419 * Math.abs(x));
  const p =
    t *
    (0.31938153 +
      t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
  const v = 1 - normPdf(x) * p;
  return x >= 0 ? v : 1 - v;
}

/**
 * Generalized BSM given Spot S, implied Forward F (for the exact expiry T), Strike K,
 * time to expiry T (years), annualized volatility sigma (e.g. 0.14 = 14%), and option type.
 */
export function bsmGreeks(
  spot: number,
  forward: number,
  strike: number,
  T: number,
  sigma: number,
  type: 'CE' | 'PE',
  r: number = INDIA_RISK_FREE_RATE
): Greeks | null {
  if (!(spot > 0) || !(forward > 0) || !(strike > 0) || !(T > 0) || !(sigma > 0)) {
    return null;
  }
  const sqrtT = Math.sqrt(T);
  const v = sigma * sqrtT;
  const df = Math.exp(-r * T);
  // Cost of carry b = ln(F / S) / T -> exp((b - r)*T) = df * (F / S)
  const b = Math.log(forward / spot) / T;
  const carryFactor = df * (forward / spot); // = exp((b - r)*T)

  const d1 = (Math.log(forward / strike) + 0.5 * sigma * sigma * T) / v;
  const d2 = d1 - v;
  const pd = normPdf(d1);

  const nd1 = normCdf(d1);
  const nd2 = normCdf(d2);

  const price =
    type === 'CE'
      ? df * (forward * nd1 - strike * nd2)
      : df * (strike * (1 - nd2) - forward * (1 - nd1));

  const delta = type === 'CE' ? carryFactor * nd1 : -carryFactor * (1 - nd1);
  const gamma = (carryFactor * pd) / (spot * v);
  const vega = (spot * carryFactor * pd * sqrtT) / 100; // per +1% (0.01) vol

  const thetaCommon = -(spot * carryFactor * pd * sigma) / (2 * sqrtT);
  const theta =
    type === 'CE'
      ? (thetaCommon - (b - r) * spot * carryFactor * nd1 - r * strike * df * nd2) / 365
      : (thetaCommon + (b - r) * spot * carryFactor * (1 - nd1) + r * strike * df * (1 - nd2)) / 365;

  // Vanna: d(delta)/d(sigma) per +1% IV move = -carryFactor * n(d1) * (d2 / sigma) / 100
  const vanna = (-carryFactor * pd * (d2 / sigma)) / 100;

  // Charm: -d(delta)/dT per calendar day
  const charmCore = (2 * b * T - d2 * v) / (2 * T * v);
  const charmCall = -carryFactor * ((b - r) * nd1 + pd * charmCore);
  const charm =
    (type === 'CE' ? charmCall : charmCall + (b - r) * carryFactor) / 365;

  return { price, delta, gamma, vega, theta, vanna, charm };
}

/**
 * Solves Implied Volatility (sigma) for a given option premium using
 * safeguarded Newton-Raphson with bisection fallback.
 */
export function solveImpliedVol(
  premium: number,
  spot: number,
  forward: number,
  strike: number,
  T: number,
  type: 'CE' | 'PE',
  r: number = INDIA_RISK_FREE_RATE
): number | null {
  if (!(premium > 0) || !(spot > 0) || !(forward > 0) || !(strike > 0) || !(T > 0)) {
    return null;
  }
  const df = Math.exp(-r * T);
  const intrinsic = Math.max(0, df * (type === 'CE' ? forward - strike : strike - forward));
  if (premium <= intrinsic + 0.02) {
    // Deep ITM at or slightly below parity due to bid-ask tick; skip noisy IV inversion
    return null;
  }

  let lo = 0.01;
  let hi = 3.5;
  let sig = 0.16;

  for (let i = 0; i < 40; i++) {
    const g = bsmGreeks(spot, forward, strike, T, sig, type, r);
    if (!g) return null;
    const diff = g.price - premium;
    if (Math.abs(diff) < 0.005) break;

    if (diff > 0) hi = sig;
    else lo = sig;

    // vega is per 0.01 vol -> full dPrice/dSigma = g.vega * 100
    const rawVega = g.vega * 100;
    const next = rawVega > 1e-4 ? sig - diff / rawVega : (lo + hi) / 2;
    sig = next > lo && next < hi ? next : (lo + hi) / 2;
  }

  return sig > 0.012 && sig < 3.4 ? sig : null;
}

/**
 * Derives the exact implied forward price F(T) for a specific option expiry T:
 * 1. If a futures contract matches the exact expiry, use futures LTP.
 * 2. Otherwise compute Put-Call Parity implied forward F = K + exp(r*T)*(CE - PE)
 *    using the median across the 3 closest strikes to spot with live CE & PE LTPs.
 * 3. Fallback: interpolate carry from monthly futures basis, or S * exp((r - 0.012) * T).
 */
export function inferImpliedForward(
  spot: number,
  T: number,
  pairs: Array<{ strike: number; ceLtp: number | null; peLtp: number | null }>,
  exactExpiryFuturesLtp: number | null,
  monthlyFutures?: { ltp: number; T: number } | null,
  r: number = INDIA_RISK_FREE_RATE
): number {
  if (exactExpiryFuturesLtp && exactExpiryFuturesLtp > 0) {
    return exactExpiryFuturesLtp;
  }

  const dfInv = Math.exp(r * T);
  const nearPairs = pairs
    .filter((p) => p.ceLtp != null && p.ceLtp > 0 && p.peLtp != null && p.peLtp > 0)
    .sort((a, b) => Math.abs(a.strike - spot) - Math.abs(b.strike - spot))
    .slice(0, 3);

  if (nearPairs.length > 0) {
    const forwards = nearPairs
      .map((p) => p.strike + dfInv * ((p.ceLtp as number) - (p.peLtp as number)))
      .filter((f) => f > spot * 0.96 && f < spot * 1.04)
      .sort((a, b) => a - b);
    if (forwards.length > 0) {
      return forwards[Math.floor(forwards.length / 2)];
    }
  }

  if (monthlyFutures && monthlyFutures.ltp > 0 && monthlyFutures.T > 0) {
    const impliedCarry = Math.log(monthlyFutures.ltp / spot) / monthlyFutures.T;
    return spot * Math.exp(impliedCarry * T);
  }

  // Fallback: RBI rate minus ~1.2% NIFTY dividend yield
  return spot * Math.exp((r - 0.012) * T);
}
