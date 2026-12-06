/**
 * Memory-Safe Streaming OpenAPIScripMaster.json Parser for Cloudflare Workers (128 MB RAM limit).
 * Streams the ~40MB Angel One scrip master chunk-by-chunk, extracting only NIFTY, BANKNIFTY,
 * and constituent equities without ever buffering or JSON.parsing the full 40MB array.
 */

import { expiryIsoIst, istMidnightUtcMs, parseAngelExpiryMs } from '../quant/time';
import type { UnderlyingSymbol } from '../quant/strategies';

export const SCRIP_MASTER_URLS = [
  'https://margincalculator.angelone.in/OpenAPI_File/files/OpenAPIScripMaster.json',
  'https://margincalculator.angelbroking.com/OpenAPI_File/files/OpenAPIScripMaster.json',
];

export const CONSTITUENTS: Record<UnderlyingSymbol, string[]> = {
  NIFTY: ['RELIANCE', 'HDFCBANK', 'ICICIBANK', 'INFY', 'TCS', 'LT', 'ITC', 'BHARTIARTL', 'SBIN', 'AXISBANK'],
  BANKNIFTY: ['HDFCBANK', 'ICICIBANK', 'SBIN', 'KOTAKBANK', 'AXISBANK', 'INDUSINDBK', 'BANKBARODA', 'PNB', 'AUBANK'],
};

const ALL_CONSTITUENT_NAMES = new Set<string>([
  ...CONSTITUENTS.NIFTY,
  ...CONSTITUENTS.BANKNIFTY,
]);

export interface MasterFuturesItem {
  token: string;
  symbol: string;
  expMs: number;
  expiry: string;
  lot: number;
}

export interface MasterOptionItem {
  token: string;
  symbol: string;
  k: number;
  type: 'CE' | 'PE';
  expMs: number;
  expiry: string;
  lot: number;
}

export interface UnderlyingUniverse {
  indexToken: string;
  step: number;
  lot: number;
  exps: number[];
  futs: MasterFuturesItem[];
  opts: MasterOptionItem[];
  cons: Record<string, string>;
}

export interface ParsedMasterUniverse {
  asOfDate: string;
  fetchedAt: number;
  totalScanned: number;
  u: Record<UnderlyingSymbol, UnderlyingUniverse>;
}

interface RawScripRow {
  token?: string;
  symbol?: string;
  name?: string;
  expiry?: string;
  strike?: string;
  lotsize?: string;
  instrumenttype?: string;
  exch_seg?: string;
  tick_size?: string;
}

export class ScripUniverseBuilder {
  private readonly todayUtcMs: number;
  private readonly idxTokens: Record<string, string> = {
    NIFTY: '99926000',
    BANKNIFTY: '99926009',
  };
  private readonly consTokens: Record<string, string> = {};
  private readonly futs: Record<UnderlyingSymbol, MasterFuturesItem[]> = {
    NIFTY: [],
    BANKNIFTY: [],
  };
  private readonly opts: Record<UnderlyingSymbol, MasterOptionItem[]> = {
    NIFTY: [],
    BANKNIFTY: [],
  };
  public totalScanned = 0;

  constructor(nowMs: number = Date.now()) {
    this.todayUtcMs = istMidnightUtcMs(nowMs);
  }

  public acceptObjectString(rawJson: string): void {
    this.totalScanned++;
    // Ultra-fast substring prefilter before allocating a parsed JS object
    const maybeIndex = rawJson.includes('"AMXIDX"') && (rawJson.includes('"NIFTY"') || rawJson.includes('"BANKNIFTY"'));
    const maybeNfo = rawJson.includes('"NFO"') && (rawJson.includes('"NIFTY"') || rawJson.includes('"BANKNIFTY"'));
    const maybeEq = rawJson.includes('"NSE"') && rawJson.includes('-EQ"');
    if (!maybeIndex && !maybeNfo && !maybeEq) return;

    let row: RawScripRow;
    try {
      row = JSON.parse(rawJson) as RawScripRow;
    } catch {
      return;
    }

    const seg = row.exch_seg;
    const itype = row.instrumenttype;
    const name = row.name || '';
    const symbol = row.symbol || '';

    if (seg === 'NSE' && itype === 'AMXIDX' && (name === 'NIFTY' || name === 'BANKNIFTY')) {
      if (row.token) this.idxTokens[name] = String(row.token);
      return;
    }

    if (seg === 'NSE' && /-EQ$/.test(symbol)) {
      const cleanName = symbol.replace(/-EQ$/, '');
      const key = ALL_CONSTITUENT_NAMES.has(name) ? name : ALL_CONSTITUENT_NAMES.has(cleanName) ? cleanName : null;
      if (key && row.token) {
        this.consTokens[key] = String(row.token);
      }
      return;
    }

    if (seg === 'NFO' && (name === 'NIFTY' || name === 'BANKNIFTY')) {
      const kSym = name as UnderlyingSymbol;
      const expMs = parseAngelExpiryMs(row.expiry || '');
      if (!expMs || expMs < this.todayUtcMs) return;
      const lot = Math.max(1, parseInt(row.lotsize || '1', 10) || 1);

      if (itype === 'FUTIDX' && row.token) {
        this.futs[kSym].push({
          token: String(row.token),
          symbol,
          expMs,
          expiry: expiryIsoIst(expMs),
          lot,
        });
      } else if (itype === 'OPTIDX' && row.token) {
        const strike = parseFloat(row.strike || '0') / 100;
        const optType = /CE$/.test(symbol) ? 'CE' : /PE$/.test(symbol) ? 'PE' : null;
        if (optType && Number.isFinite(strike) && strike > 0) {
          this.opts[kSym].push({
            token: String(row.token),
            symbol,
            k: strike,
            type: optType,
            expMs,
            expiry: expiryIsoIst(expMs),
            lot,
          });
        }
      }
    }
  }

  public finalize(nowMs: number = Date.now()): ParsedMasterUniverse {
    const u = {} as Record<UnderlyingSymbol, UnderlyingUniverse>;
    for (const nm of ['NIFTY', 'BANKNIFTY'] as UnderlyingSymbol[]) {
      const futs = this.futs[nm].slice().sort((a, b) => a.expMs - b.expMs);
      const expSet = new Set<number>();
      for (const o of this.opts[nm]) expSet.add(o.expMs);
      const allExps = Array.from(expSet).sort((a, b) => a - b);
      // Retain up to top 5 expiries to keep master JSON lightweight (~300 KB) for fast browser/DO sync
      const exps = allExps.slice(0, 5);
      const allowedExp = new Set(exps);
      const opts = this.opts[nm]
        .filter((o) => allowedExp.has(o.expMs))
        .sort((a, b) => a.expMs - b.expMs || a.k - b.k || (a.type === 'CE' ? -1 : 1));

      let step = nm === 'NIFTY' ? 50 : 100;
      if (exps.length > 0) {
        const nearStrikes = Array.from(
          new Set(opts.filter((o) => o.expMs === exps[0]).map((o) => o.k))
        ).sort((a, b) => a - b);
        const diffs: Record<number, number> = {};
        for (let i = 1; i < nearStrikes.length; i++) {
          const dd = Math.round(nearStrikes[i] - nearStrikes[i - 1]);
          if (dd > 0) diffs[dd] = (diffs[dd] || 0) + 1;
        }
        let bestCount = 0;
        for (const [kStr, cnt] of Object.entries(diffs)) {
          if (cnt > bestCount) {
            bestCount = cnt;
            step = Number(kStr);
          }
        }
      }

      const lot = opts[0]?.lot ?? futs[0]?.lot ?? (nm === 'NIFTY' ? 65 : 30);
      u[nm] = {
        indexToken: this.idxTokens[nm],
        step,
        lot,
        exps,
        futs,
        opts,
        cons: { ...this.consTokens },
      };
    }

    return {
      asOfDate: expiryIsoIst(nowMs),
      fetchedAt: nowMs,
      totalScanned: this.totalScanned,
      u,
    };
  }
}

/**
 * Streams a ReadableStream of JSON array `[{...}, {...}]` through ScripUniverseBuilder.
 * Constant ~2 KB buffer memory regardless of whether the file is 5 MB or 100 MB.
 */
export async function streamParseScripMaster(
  body: ReadableStream<Uint8Array>,
  nowMs: number = Date.now()
): Promise<ParsedMasterUniverse> {
  const builder = new ScripUniverseBuilder(nowMs);
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8');

  let depth = 0;
  let inString = false;
  let escaped = false;
  let current = '';

  const processChunk = (text: string) => {
    let startIdx = -1;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === '\\') {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }
      if (ch === '"') {
        inString = true;
        continue;
      }
      if (ch === '{') {
        if (depth === 0) {
          startIdx = i;
        }
        depth++;
      } else if (ch === '}') {
        depth--;
        if (depth === 0) {
          if (startIdx >= 0) {
            current += text.slice(startIdx, i + 1);
            startIdx = -1;
          } else {
            current += text.slice(0, i + 1);
          }
          builder.acceptObjectString(current);
          current = '';
        }
      }
    }
    if (depth > 0) {
      current += startIdx >= 0 ? text.slice(startIdx) : text;
    }
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      processChunk(decoder.decode(value, { stream: true }));
    }
  }
  const tail = decoder.decode();
  if (tail) processChunk(tail);

  return builder.finalize(nowMs);
}

export async function fetchLiveScripMaster(nowMs: number = Date.now()): Promise<ParsedMasterUniverse> {
  let lastErr: unknown = null;
  for (const url of SCRIP_MASTER_URLS) {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 90_000);
      const res = await fetch(url, {
        signal: ctrl.signal,
        headers: { Accept: 'application/json' },
      });
      clearTimeout(timer);
      if (!res.ok || !res.body) {
        throw new Error(`HTTP ${res.status} from ${url}`);
      }
      const parsed = await streamParseScripMaster(res.body, nowMs);
      if (!parsed.u.NIFTY.opts.length || !parsed.u.BANKNIFTY.opts.length) {
        throw new Error('Parsed scrip master missing NIFTY or BANKNIFTY options');
      }
      return parsed;
    } catch (err) {
      lastErr = err;
    }
  }
  throw new Error(
    `Failed to fetch live OpenAPIScripMaster.json: ${lastErr instanceof Error ? lastErr.message : String(lastErr)}`
  );
}
