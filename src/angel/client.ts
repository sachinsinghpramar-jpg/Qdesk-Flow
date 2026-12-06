/**
 * Angel One SmartAPI Official REST Client
 * Handles Authentication, TOTP (WebCrypto HMAC-SHA1), Market Quote FULL (with exact totBuyQuan/totSellQuan),
 * Historical Candles & OI, Funds/RMS, Order Book, Trade Book, Positions, and Order Execution.
 */

export const ANGEL_REST_BASES = [
  'https://apiconnect.angelone.in',
  'https://apiconnect-v2.angelone.in',
] as const;

export const ANGEL_EP = {
  login: '/rest/auth/angelbroking/user/v1/loginByPassword',
  refresh: '/rest/auth/angelbroking/jwt/v1/generateTokens',
  profile: '/rest/secure/angelbroking/user/v1/getProfile',
  rms: '/rest/secure/angelbroking/user/v1/getRMS',
  logout: '/rest/secure/angelbroking/user/v1/logout',
  quote: '/rest/secure/angelbroking/market/v1/quote',
  candle: '/rest/secure/angelbroking/historical/v1/getCandleData',
  oi: '/rest/secure/angelbroking/historical/v1/getOIData',
  placeOrder: '/rest/secure/angelbroking/order/v1/placeOrder',
  modifyOrder: '/rest/secure/angelbroking/order/v1/modifyOrder',
  cancelOrder: '/rest/secure/angelbroking/order/v1/cancelOrder',
  orderBook: '/rest/secure/angelbroking/order/v1/getOrderBook',
  tradeBook: '/rest/secure/angelbroking/order/v1/getTradeBook',
  position: '/rest/secure/angelbroking/order/v1/getPosition',
} as const;

export interface AngelCredentials {
  apiKey: string;
  clientCode: string;
  pin: string;
  totpSecret?: string;
  totpCode?: string;
}

export interface AngelSession {
  clientCode: string;
  apiKey: string;
  jwtToken: string;
  refreshToken: string;
  feedToken: string;
  loggedInAt: number;
}

export interface PlaceOrderParams {
  variety: 'NORMAL' | 'STOPLOSS' | 'ROBO' | 'AMO';
  tradingsymbol: string;
  symboltoken: string;
  transactiontype: 'BUY' | 'SELL';
  exchange: 'NSE' | 'NFO';
  ordertype: 'MARKET' | 'LIMIT' | 'STOPLOSS_LIMIT' | 'STOPLOSS_MARKET';
  producttype: 'INTRADAY' | 'CARRYFORWARD' | 'DELIVERY' | 'MARGIN' | 'BO';
  duration: 'DAY' | 'IOC';
  price: string;
  triggerprice?: string;
  squareoff?: string;
  stoploss?: string;
  quantity: string;
}

export interface AngelQuoteItem {
  exchange?: string;
  tradingSymbol?: string;
  symbolToken: string;
  ltp?: number;
  open?: number;
  high?: number;
  low?: number;
  close?: number;
  lastTradeQty?: number;
  exchFeedTime?: string;
  exchTradeTime?: string;
  netChange?: number;
  percentChange?: number;
  avgPrice?: number;
  averagePrice?: number;
  tradeVolume?: number;
  volumeTradeForTheDay?: number;
  opnInterest?: number;
  openInterest?: number;
  totBuyQuan?: number;
  totBuyQty?: number;
  totSellQuan?: number;
  totSellQty?: number;
  depth?: {
    buy?: Array<{ price: number; quantity: number; orders: number }>;
    sell?: Array<{ price: number; quantity: number; orders: number }>;
  };
}

export class AngelApiError extends Error {
  public readonly statusCode: number;
  public readonly errorCode: string;
  constructor(message: string, statusCode = 500, errorCode = '') {
    super(message);
    this.name = 'AngelApiError';
    this.statusCode = statusCode;
    this.errorCode = errorCode;
  }
}

const B32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function decodeBase32(input: string): Uint8Array<ArrayBuffer> {
  const s = String(input || '').toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = 0;
  let val = 0;
  const out: number[] = [];
  for (let i = 0; i < s.length; i++) {
    const idx = B32_ALPHABET.indexOf(s[i]);
    if (idx < 0) continue;
    val = (val << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((val >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  const view = new Uint8Array(new ArrayBuffer(out.length));
  view.set(out);
  return view;
}

export async function generateTotp(base32Secret: string, epochSec: number = Math.floor(Date.now() / 1000)): Promise<string> {
  const keyBytes = decodeBase32(base32Secret);
  if (!keyBytes.length) {
    throw new Error('Invalid or empty TOTP base32 secret');
  }
  const step = Math.floor(epochSec / 30);
  const counter = new ArrayBuffer(8);
  const dv = new DataView(counter);
  dv.setUint32(0, Math.floor(step / 0x100000000));
  dv.setUint32(4, step >>> 0);

  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    keyBytes,
    { name: 'HMAC', hash: 'SHA-1' },
    false,
    ['sign']
  );
  const hmac = new Uint8Array(await crypto.subtle.sign('HMAC', cryptoKey, counter));
  const offset = hmac[19] & 0x0f;
  const binary =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);
  return String(binary % 1_000_000).padStart(6, '0');
}

export function stripBearer(token: string): string {
  return String(token || '').replace(/^Bearer\s+/i, '').trim();
}

export function buildAngelHeaders(apiKey: string, jwtToken?: string, clientIp = '127.0.0.1'): Record<string, string> {
  const h: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    'X-UserType': 'USER',
    'X-SourceID': 'WEB',
    'X-ClientLocalIP': clientIp,
    'X-ClientPublicIP': clientIp,
    'X-MACAddress': '00:00:00:00:00:00',
    'X-PrivateKey': apiKey,
  };
  if (jwtToken) {
    const raw = stripBearer(jwtToken);
    h.Authorization = `Bearer ${raw}`;
  }
  return h;
}

export function isAuthFailure(err: unknown): boolean {
  if (!(err instanceof AngelApiError)) return false;
  return (
    err.statusCode === 401 ||
    ['AG8001', 'AG8002', 'AG8003', 'AB8050', 'AB8051'].includes(err.errorCode)
  );
}

export async function angelRequest<T = unknown>(
  path: string,
  options: {
    method?: 'GET' | 'POST';
    apiKey: string;
    jwtToken?: string;
    body?: unknown;
    timeoutMs?: number;
    clientIp?: string;
  }
): Promise<T> {
  const method = options.method || 'POST';
  const headers = buildAngelHeaders(options.apiKey, options.jwtToken, options.clientIp);
  const payload = bodyOrUndefined(method, options.body);
  let lastError: unknown = null;

  for (const base of ANGEL_REST_BASES) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), options.timeoutMs ?? 20_000);
    try {
      const res = await fetch(`${base}${path}`, {
        method,
        headers,
        body: payload,
        signal: ctrl.signal,
      });
      clearTimeout(timer);

      const text = await res.text();
      let json: { status?: boolean | string; message?: string; errorcode?: string; data?: T } | null = null;
      try {
        json = JSON.parse(text);
      } catch {
        // Non-JSON upstream error
      }

      if (!res.ok || !json) {
        throw new AngelApiError(
          json?.message || `Angel One HTTP ${res.status}: ${text.slice(0, 140)}`,
          res.status,
          json?.errorcode || ''
        );
      }

      if (json.status === false || json.status === 'false') {
        throw new AngelApiError(
          `${json.errorcode ? `${json.errorcode}: ` : ''}${json.message || 'SmartAPI error'}`,
          res.status,
          json.errorcode || ''
        );
      }

      return json.data as T;
    } catch (err) {
      clearTimeout(timer);
      lastError = err;
      // Only fall back to secondary base URL on network/5xx errors, not auth/business rejections
      if (err instanceof AngelApiError && err.statusCode >= 400 && err.statusCode < 500) {
        throw err;
      }
    }
  }

  if (lastError instanceof AngelApiError) throw lastError;
  throw new AngelApiError(
    lastError instanceof Error ? lastError.message : 'Angel One upstream unreachable',
    502
  );
}

function bodyOrUndefined(method: 'GET' | 'POST', body: unknown): string | undefined {
  if (method === 'GET' || body === undefined || body === null) return undefined;
  return JSON.stringify(body);
}

export async function angelLogin(creds: AngelCredentials, clientIp?: string): Promise<AngelSession> {
  let code = (creds.totpCode || '').trim();
  if (!/^\d{6}$/.test(code)) {
    if (!creds.totpSecret) {
      throw new AngelApiError('6-digit TOTP code or base32 TOTP secret is required', 400);
    }
    code = await generateTotp(creds.totpSecret);
  }

  const data = await angelRequest<{
    jwtToken?: string;
    refreshToken?: string;
    feedToken?: string;
  }>(ANGEL_EP.login, {
    method: 'POST',
    apiKey: creds.apiKey,
    clientIp,
    body: {
      clientcode: creds.clientCode.toUpperCase(),
      password: creds.pin,
      totp: code,
    },
  });

  if (!data?.jwtToken) {
    throw new AngelApiError('Angel One login response missing jwtToken', 502);
  }

  return {
    clientCode: creds.clientCode.toUpperCase(),
    apiKey: creds.apiKey,
    jwtToken: stripBearer(data.jwtToken),
    refreshToken: data.refreshToken || '',
    feedToken: data.feedToken || '',
    loggedInAt: Date.now(),
  };
}

export async function angelRefreshToken(session: AngelSession): Promise<AngelSession> {
  if (!session.refreshToken) {
    throw new AngelApiError('No refresh token available', 401);
  }
  const data = await angelRequest<{
    jwtToken?: string;
    refreshToken?: string;
    feedToken?: string;
  }>(ANGEL_EP.refresh, {
    method: 'POST',
    apiKey: session.apiKey,
    jwtToken: session.jwtToken,
    body: { refreshToken: session.refreshToken },
  });
  if (!data?.jwtToken) {
    throw new AngelApiError('Token refresh failed', 401);
  }
  return {
    ...session,
    jwtToken: stripBearer(data.jwtToken),
    refreshToken: data.refreshToken || session.refreshToken,
    feedToken: data.feedToken || session.feedToken,
  };
}

export function mapRestQuoteItem(f: AngelQuoteItem) {
  return {
    symbolToken: String(f.symbolToken),
    ltp: f.ltp ?? null,
    open: f.open ?? null,
    high: f.high ?? null,
    low: f.low ?? null,
    close: f.close ?? null,
    vol: f.tradeVolume ?? f.volumeTradeForTheDay ?? null,
    atp: f.avgPrice ?? f.averagePrice ?? null,
    oi: f.opnInterest ?? f.openInterest ?? null,
    // Exact Angel One SmartAPI field names: totBuyQuan / totSellQuan
    tbq: f.totBuyQuan ?? f.totBuyQty ?? null,
    tsq: f.totSellQuan ?? f.totSellQty ?? null,
    bid: f.depth?.buy?.[0]?.price ?? null,
    ask: f.depth?.sell?.[0]?.price ?? null,
    exchFeedTime: f.exchFeedTime ?? null,
  };
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function fetchAngelQuotesFull(
  session: AngelSession,
  exchangeTokens: Record<string, string[]>
): Promise<{ fetched: ReturnType<typeof mapRestQuoteItem>[]; unfetched: unknown[] }> {
  const fetched: ReturnType<typeof mapRestQuoteItem>[] = [];
  const unfetched: unknown[] = [];

  for (const [exch, rawTokens] of Object.entries(exchangeTokens)) {
    const tokens = Array.from(new Set(rawTokens)).filter(Boolean);
    const missingForExch: string[] = [];

    for (let i = 0; i < tokens.length; i += 50) {
      if (i > 0) await sleepMs(320);
      const chunk = tokens.slice(i, i + 50);
      const data = await angelRequest<{
        fetched?: AngelQuoteItem[];
        unfetched?: Array<string | { symbolToken?: string }>;
      }>(ANGEL_EP.quote, {
        method: 'POST',
        apiKey: session.apiKey,
        jwtToken: session.jwtToken,
        body: {
          mode: 'FULL',
          exchangeTokens: { [exch]: chunk },
        },
      });
      if (data?.fetched) {
        for (const item of data.fetched) {
          fetched.push(mapRestQuoteItem(item));
        }
      }
      if (data?.unfetched?.length) {
        for (const u of data.unfetched) {
          const tok = typeof u === 'string' ? u : u?.symbolToken;
          if (tok) missingForExch.push(String(tok));
          else unfetched.push(u);
        }
      }
    }

    // Retry any transiently dropped tokens once after brief rate-limit cooldown
    if (missingForExch.length > 0 && missingForExch.length <= 100) {
      for (let i = 0; i < missingForExch.length; i += 50) {
        await sleepMs(450);
        const chunk = missingForExch.slice(i, i + 50);
        const retryData = await angelRequest<{
          fetched?: AngelQuoteItem[];
          unfetched?: unknown[];
        }>(ANGEL_EP.quote, {
          method: 'POST',
          apiKey: session.apiKey,
          jwtToken: session.jwtToken,
          body: {
            mode: 'FULL',
            exchangeTokens: { [exch]: chunk },
          },
        }).catch(() => null);
        if (retryData?.fetched) {
          for (const item of retryData.fetched) {
            fetched.push(mapRestQuoteItem(item));
          }
        }
        if (retryData?.unfetched) {
          unfetched.push(...retryData.unfetched);
        }
      }
    }
  }

  return { fetched, unfetched };
}
