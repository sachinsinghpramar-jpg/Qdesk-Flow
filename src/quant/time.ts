/**
 * Pure UTC <-> IST time and NSE market session utilities.
 * Immune to browser/server OS timezone differences.
 */

export const IST_OFFSET_MS = 5.5 * 3600 * 1000; // +05:30 = 19,800,000 ms

const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'] as const;

export interface IstParts {
  year: number;
  month: number; // 1..12
  day: number; // 1..31
  hour: number; // 0..23
  minute: number; // 0..59
  second: number; // 0..59
  dayOfWeek: number; // 0=Sun .. 6=Sat
  dateStr: string; // YYYY-MM-DD
  hms: string; // HH:MM:SS
  hm: string; // HH:MM
  minutesOfDay: number;
}

export function getIstParts(utcMs: number = Date.now()): IstParts {
  const d = new Date(utcMs + IST_OFFSET_MS);
  const year = d.getUTCFullYear();
  const month = d.getUTCMonth() + 1;
  const day = d.getUTCDate();
  const hour = d.getUTCHours();
  const minute = d.getUTCMinutes();
  const second = d.getUTCSeconds();
  const dayOfWeek = d.getUTCDay();
  const p2 = (n: number) => String(n).padStart(2, '0');
  return {
    year,
    month,
    day,
    hour,
    minute,
    second,
    dayOfWeek,
    dateStr: `${year}-${p2(month)}-${p2(day)}`,
    hms: `${p2(hour)}:${p2(minute)}:${p2(second)}`,
    hm: `${p2(hour)}:${p2(minute)}`,
    minutesOfDay: hour * 60 + minute,
  };
}

export function istDateKey(utcMs: number = Date.now()): string {
  return getIstParts(utcMs).dateStr;
}

export function istMidnightUtcMs(utcMs: number = Date.now()): number {
  const p = getIstParts(utcMs);
  return Date.UTC(p.year, p.month - 1, p.day, 0, 0, 0) - IST_OFFSET_MS;
}

/**
 * Converts an IST wall-clock date ("YYYY-MM-DD") and time ("HH:MM") to UTC epoch ms.
 */
export function istDateTimeToUtcMs(dateStr: string, hmStr: string): number {
  const dm = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr.trim());
  const tm = /^(\d{2}):(\d{2})$/.exec(hmStr.trim());
  if (!dm || !tm) return NaN;
  return Date.UTC(+dm[1], +dm[2] - 1, +dm[3], +tm[1], +tm[2], 0) - IST_OFFSET_MS;
}

/**
 * Formats UTC ms as "YYYY-MM-DD HH:MM" in IST (Angel One SmartAPI historical request format).
 */
export function formatAngelIstStamp(utcMs: number): string {
  const p = getIstParts(utcMs);
  return `${p.dateStr} ${p.hm}`;
}

/**
 * Parses Angel One expiry string like "08DEC2026" -> 15:30 IST close on that date in UTC ms.
 * On NSE, equity/index F&O contracts expire at 15:30 IST (= 10:00 UTC).
 */
export function parseAngelExpiryMs(raw: string): number | null {
  if (!raw) return null;
  const m = /^(\d{2})([A-Z]{3})(\d{4})$/.exec(raw.toUpperCase().trim());
  if (!m) return null;
  const mi = MONTHS.indexOf(m[2] as (typeof MONTHS)[number]);
  if (mi < 0) return null;
  return Date.UTC(Number(m[3]), mi, Number(m[1]), 10, 0, 0);
}

export function expiryIsoIst(expUtcMs: number): string {
  return getIstParts(expUtcMs).dateStr;
}

export function expiryShortCode(expUtcMs: number): string {
  const p = getIstParts(expUtcMs);
  return `${String(p.day).padStart(2, '0')}${MONTHS[p.month - 1]}${String(p.year).slice(2)}`;
}

export type MarketPhaseCode =
  | 'WEEKEND'
  | 'PRE_OPEN'
  | 'OPEN_AUCTION'
  | 'LIVE_SESSION'
  | 'CLOSING_AUCTION'
  | 'CLOSED';

export interface MarketPhase {
  open: boolean;
  canEnterNewTrade: boolean;
  mustSquareOffIntraday: boolean;
  code: MarketPhaseCode;
  label: string;
}

/**
 * NSE Equity & F&O session schedule (IST):
 * - 09:00 - 09:15: Pre-open / equity matching (F&O opens at 09:15)
 * - 09:15 - 09:20: Opening volatility buffer (quotes live, auto-entry waits until 09:20)
 * - 09:20 - 15:05: Active auto-entry window
 * - 15:05 - 15:15: Active exit / manage window (no new auto-entries)
 * - 15:15 - 15:30: Intraday MIS square-off safety window (Angel One RMS squares off ~15:15-15:20)
 * - 15:30 - 15:45: Closing auction
 */
export function getNseMarketPhase(utcMs: number = Date.now()): MarketPhase {
  const p = getIstParts(utcMs);
  if (p.dayOfWeek === 0 || p.dayOfWeek === 6) {
    return { open: false, canEnterNewTrade: false, mustSquareOffIntraday: false, code: 'WEEKEND', label: 'WEEKEND' };
  }
  const m = p.minutesOfDay;
  if (m < 540) {
    return { open: false, canEnterNewTrade: false, mustSquareOffIntraday: false, code: 'PRE_OPEN', label: 'PRE-OPEN' };
  }
  if (m < 555) {
    return { open: false, canEnterNewTrade: false, mustSquareOffIntraday: false, code: 'OPEN_AUCTION', label: 'PRE-MARKET 09:00–09:15' };
  }
  if (m <= 930) {
    const canEnter = m >= 560 && m <= 905; // 09:20 .. 15:05 IST
    const sqOff = m >= 915; // 15:15 IST intraday square-off
    return {
      open: true,
      canEnterNewTrade: canEnter,
      mustSquareOffIntraday: sqOff,
      code: 'LIVE_SESSION',
      label: sqOff ? 'SQUARE-OFF WINDOW' : m < 560 ? 'OPENING BUFFER' : 'LIVE SESSION',
    };
  }
  if (m <= 945) {
    return { open: false, canEnterNewTrade: false, mustSquareOffIntraday: true, code: 'CLOSING_AUCTION', label: 'CLOSING AUCTION' };
  }
  return { open: false, canEnterNewTrade: false, mustSquareOffIntraday: false, code: 'CLOSED', label: 'CLOSED' };
}

export function yearsToExpiry(expUtcMs: number, nowMs: number = Date.now()): number {
  const YEAR_MS = 365 * 86400 * 1000;
  return Math.max((expUtcMs - nowMs) / YEAR_MS, 1 / (365 * 24 * 60));
}

export function sessionBucket(utcMs: number = Date.now()): 'OPEN' | 'MIDDAY' | 'POWER_HOUR' | 'OFF_HOURS' {
  const p = getIstParts(utcMs);
  if (p.dayOfWeek === 0 || p.dayOfWeek === 6) return 'OFF_HOURS';
  const m = p.minutesOfDay;
  if (m < 555 || m > 930) return 'OFF_HOURS';
  if (m < 630) return 'OPEN'; // 09:15 - 10:30
  if (m < 840) return 'MIDDAY'; // 10:30 - 14:00
  return 'POWER_HOUR'; // 14:00 - 15:30
}
