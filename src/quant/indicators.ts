/**
 * Intraday Technical & Market Structure Indicators
 * Calibrated for Indian NSE 5-minute futures/spot series.
 */

import { istDateKey } from './time';

export interface Candle {
  t: number; // UTC ms
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
}

export function mean(vals: number[]): number | null {
  if (!vals.length) return null;
  let sum = 0;
  for (let i = 0; i < vals.length; i++) sum += vals[i];
  return sum / vals.length;
}

export function median(vals: number[]): number | null {
  if (!vals.length) return null;
  const s = vals.slice().sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

export function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

export function roundTick(price: number, tickSize: number = 0.05): number {
  if (!(price > 0) || !(tickSize > 0)) return price;
  const inv = Math.round(1 / tickSize);
  return Math.round(price * inv) / inv;
}

/**
 * Isolates candles belonging to the latest trading IST date present in the array.
 * Fixes legacy bug that used `dayStart - 6h` (mixed yesterday's close into today's VWAP & ORB).
 */
export function latestSessionCandles(candles: Candle[]): Candle[] {
  if (!candles.length) return [];
  const lastDate = istDateKey(candles[candles.length - 1].t);
  const out = candles.filter((c) => istDateKey(c.t) === lastDate);
  return out.length ? out : candles;
}

export function ema(vals: number[], period: number): number | null {
  if (vals.length < period) return null;
  const k = 2 / (period + 1);
  let e = mean(vals.slice(0, period)) ?? vals[0];
  for (let i = period; i < vals.length; i++) {
    e = vals[i] * k + e * (1 - k);
  }
  return e;
}

export function emaSeries(vals: number[], period: number): Array<number | null> {
  const out: Array<number | null> = new Array(vals.length).fill(null);
  if (vals.length < period) return out;
  const k = 2 / (period + 1);
  let e = mean(vals.slice(0, period)) ?? 0;
  out[period - 1] = e;
  for (let i = period; i < vals.length; i++) {
    e = vals[i] * k + e * (1 - k);
    out[i] = e;
  }
  return out;
}

/**
 * Intraday session VWAP (resets strictly at latest session open).
 */
export function sessionVwap(sessionCandles: Candle[]): number | null {
  let pv = 0;
  let vol = 0;
  for (let i = 0; i < sessionCandles.length; i++) {
    const c = sessionCandles[i];
    if (!(c.v > 0)) continue;
    const typical = (c.h + c.l + c.c) / 3;
    pv += typical * c.v;
    vol += c.v;
  }
  return vol > 0 ? pv / vol : null;
}

/**
 * Wilder's True Range ATR(14).
 */
export function wilderAtr(candles: Candle[], period: number = 14): number | null {
  if (candles.length < period + 1) return null;
  const trs: number[] = [];
  for (let i = 1; i < candles.length; i++) {
    const c = candles[i];
    const p = candles[i - 1];
    trs.push(Math.max(c.h - c.l, Math.abs(c.h - p.c), Math.abs(c.l - p.c)));
  }
  if (trs.length < period) return null;
  let atr = mean(trs.slice(0, period)) ?? 0;
  for (let i = period; i < trs.length; i++) {
    atr = (atr * (period - 1) + trs[i]) / period;
  }
  return atr;
}

/**
 * Wilder's Smoothed RSI(14) — matches NSE/TradingView/Angel One charts.
 */
export function wilderRsi(candles: Candle[], period: number = 14): number | null {
  if (candles.length < period + 1) return null;
  let avgGain = 0;
  let avgLoss = 0;
  for (let i = 1; i <= period; i++) {
    const diff = candles[i].c - candles[i - 1].c;
    if (diff > 0) avgGain += diff;
    else avgLoss -= diff;
  }
  avgGain /= period;
  avgLoss /= period;
  for (let i = period + 1; i < candles.length; i++) {
    const diff = candles[i].c - candles[i - 1].c;
    const g = diff > 0 ? diff : 0;
    const l = diff < 0 ? -diff : 0;
    avgGain = (avgGain * (period - 1) + g) / period;
    avgLoss = (avgLoss * (period - 1) + l) / period;
  }
  if (avgLoss === 0) return avgGain === 0 ? 50 : 100;
  const rs = avgGain / avgLoss;
  return 100 - 100 / (1 + rs);
}

/**
 * Computes 15-minute Opening Range Breakout levels (first 3 five-minute bars of the session).
 */
export function openingRange(sessionCandles: Candle[], bars: number = 3): { high: number | null; low: number | null } {
  if (!sessionCandles.length) return { high: null, low: null };
  const orb = sessionCandles.slice(0, Math.min(bars, sessionCandles.length));
  return {
    high: Math.max(...orb.map((c) => c.h)),
    low: Math.min(...orb.map((c) => c.l)),
  };
}

/**
 * SuperTrend(10, 3) on 5m candles for clean directional trend confirmation.
 */
export function superTrend(
  candles: Candle[],
  period: number = 10,
  mult: number = 3
): { direction: 'BULL' | 'BEAR'; value: number } | null {
  if (candles.length < period + 2) return null;
  const trs: number[] = [0];
  for (let i = 1; i < candles.length; i++) {
    const c = candles[i];
    const p = candles[i - 1];
    trs.push(Math.max(c.h - c.l, Math.abs(c.h - p.c), Math.abs(c.l - p.c)));
  }

  let atr = 0;
  for (let i = 1; i <= period; i++) atr += trs[i];
  atr /= period;

  let finalUpper = 0;
  let finalLower = 0;
  let dir: 'BULL' | 'BEAR' = 'BULL';

  for (let i = period; i < candles.length; i++) {
    if (i > period) {
      atr = (atr * (period - 1) + trs[i]) / period;
    }
    const c = candles[i];
    const hl2 = (c.h + c.l) / 2;
    const basicUpper = hl2 + mult * atr;
    const basicLower = hl2 - mult * atr;
    const prevClose = candles[i - 1].c;

    if (i === period) {
      finalUpper = basicUpper;
      finalLower = basicLower;
      dir = c.c >= hl2 ? 'BULL' : 'BEAR';
      continue;
    }

    finalUpper = basicUpper < finalUpper || prevClose > finalUpper ? basicUpper : finalUpper;
    finalLower = basicLower > finalLower || prevClose < finalLower ? basicLower : finalLower;

    if (dir === 'BULL') {
      if (c.c < finalLower) dir = 'BEAR';
    } else {
      if (c.c > finalUpper) dir = 'BULL';
    }
  }

  return { direction: dir, value: dir === 'BULL' ? finalLower : finalUpper };
}
