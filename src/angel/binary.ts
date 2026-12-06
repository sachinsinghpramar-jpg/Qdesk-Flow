/**
 * Angel One SmartStream WebSocket V2 Binary Packet Parser (Little-Endian)
 * Verified byte offsets for Mode 1 (LTP), Mode 2 (QUOTE), and Mode 3 (SNAP_QUOTE).
 */

export interface ParsedBinaryTick {
  mode: number;
  exchangeType: number;
  token: string;
  exchangeTimestamp: number | null;
  ltp: number;
  atp: number | null;
  vol: number | null;
  tbq: number | null;
  tsq: number | null;
  open: number | null;
  high: number | null;
  low: number | null;
  close: number | null;
  oi: number | null;
  bid: number | null;
  ask: number | null;
}

function readInt64(dv: DataView, offset: number): number {
  return Number(dv.getBigInt64(offset, true));
}

export function parseSmartStreamPacket(buf: ArrayBuffer): ParsedBinaryTick | null {
  try {
    if (buf.byteLength < 51) return null;
    const dv = new DataView(buf);
    const mode = dv.getUint8(0);
    const exchangeType = dv.getUint8(1);
    const divisor = exchangeType === 13 ? 10_000_000 : 100;

    const tb = new Uint8Array(buf, 2, 25);
    let token = '';
    for (let i = 0; i < 25; i++) {
      if (tb[i] === 0) break;
      token += String.fromCharCode(tb[i]);
    }
    token = token.trim();
    if (!token) return null;

    const exTsRaw = readInt64(dv, 35);
    const exchangeTimestamp = exTsRaw > 1_500_000_000_000 ? exTsRaw : null;

    const ltp = readInt64(dv, 43) / divisor;
    if (!(ltp > 0)) return null;

    const tick: ParsedBinaryTick = {
      mode,
      exchangeType,
      token,
      exchangeTimestamp,
      ltp,
      atp: null,
      vol: null,
      tbq: null,
      tsq: null,
      open: null,
      high: null,
      low: null,
      close: null,
      oi: null,
      bid: null,
      ask: null,
    };

    if (buf.byteLength >= 123) {
      const atp = readInt64(dv, 59) / divisor;
      const vol = readInt64(dv, 67);
      const tbq = dv.getFloat64(75, true);
      const tsq = dv.getFloat64(83, true);
      const open = readInt64(dv, 91) / divisor;
      const high = readInt64(dv, 99) / divisor;
      const low = readInt64(dv, 107) / divisor;
      const close = readInt64(dv, 115) / divisor;

      tick.atp = atp > 0 ? atp : null;
      tick.vol = vol >= 0 ? vol : null;
      tick.tbq = Number.isFinite(tbq) && tbq >= 0 ? tbq : null;
      tick.tsq = Number.isFinite(tsq) && tsq >= 0 ? tsq : null;
      tick.open = open > 0 ? open : null;
      tick.high = high > 0 ? high : null;
      tick.low = low > 0 ? low : null;
      tick.close = close > 0 ? close : null;
    }

    if (buf.byteLength >= 139) {
      const oi = readInt64(dv, 131);
      tick.oi = oi >= 0 ? oi : null;
    }

    // Best-5 depth block (Mode 3 SNAP_QUOTE): bytes 147..347 (10 entries x 20 bytes)
    if (buf.byteLength >= 347) {
      let bestBid = 0;
      let bestAsk = Infinity;
      for (let i = 0; i < 10; i++) {
        const off = 147 + i * 20;
        const flag = dv.getUint16(off, true);
        const qty = readInt64(dv, off + 2);
        const price = readInt64(dv, off + 10) / divisor;
        if (qty <= 0 || !(price > 0)) continue;
        if (flag === 0) {
          if (price > bestBid) bestBid = price;
        } else {
          if (price < bestAsk) bestAsk = price;
        }
      }
      tick.bid = bestBid > 0 ? bestBid : null;
      tick.ask = bestAsk < Infinity ? bestAsk : null;
    }

    return tick;
  } catch {
    return null;
  }
}
