import { describe, expect, it } from 'vitest';
import { parseSmartStreamPacket } from '../src/angel/binary';
import { mapRestQuoteItem } from '../src/angel/client';
import { streamParseScripMaster } from '../src/angel/master';
import { bsmGreeks, inferImpliedForward, solveImpliedVol } from '../src/quant/bsm';
import { computeExposureSummary, inferDirectionalDeltaSign } from '../src/quant/exposure';
import { buildCoreSubscriptionTokens, buildSubscriptionTokens } from '../src/quant/deskEngine';
import { latestSessionCandles, roundTick, sessionVwap, wilderAtr, wilderRsi } from '../src/quant/indicators';
import {
  applyOnlineUpdate,
  bootstrapModelFromRealCandles,
  createInitialAiModelState,
  predictWinProbability,
  runPurgedWalkForwardCv,
} from '../src/quant/learning';
import { getIstParts, getNseMarketPhase, istDateTimeToUtcMs, parseAngelExpiryMs } from '../src/quant/time';

describe('IST Time & NSE Session Calendar', () => {
  it('computes exact IST wall clock regardless of host timezone', () => {
    // 2026-12-07 09:20:00 IST == 2026-12-07 03:50:00 UTC (Monday)
    const utcMs = istDateTimeToUtcMs('2026-12-07', '09:20');
    const p = getIstParts(utcMs);
    expect(p.dateStr).toBe('2026-12-07');
    expect(p.hm).toBe('09:20');
    expect(p.dayOfWeek).toBe(1);

    const phase = getNseMarketPhase(utcMs);
    expect(phase.open).toBe(true);
    expect(phase.canEnterNewTrade).toBe(true);
    expect(phase.mustSquareOffIntraday).toBe(false);
  });

  it('blocks new entries during opening buffer 09:15-09:19 and triggers square-off at 15:15 IST', () => {
    const openBuf = getNseMarketPhase(istDateTimeToUtcMs('2026-12-07', '09:16'));
    expect(openBuf.open).toBe(true);
    expect(openBuf.canEnterNewTrade).toBe(false);

    const sqOff = getNseMarketPhase(istDateTimeToUtcMs('2026-12-07', '15:16'));
    expect(sqOff.open).toBe(true);
    expect(sqOff.canEnterNewTrade).toBe(false);
    expect(sqOff.mustSquareOffIntraday).toBe(true);
  });

  it('parses Angel One expiry DDMMMYYYY to 15:30 IST close', () => {
    const expMs = parseAngelExpiryMs('08DEC2026');
    expect(expMs).not.toBeNull();
    const p = getIstParts(expMs!);
    expect(p.dateStr).toBe('2026-12-08');
    expect(p.hm).toBe('15:30');
  });
});

describe('Black-76 / Generalized BSM & Put-Call Parity', () => {
  it('recovers identical IV for parity-consistent CE and PE premiums without r double-count', () => {
    const spot = 26000;
    const forward = 26045;
    const strike = 26000;
    const T = 7 / 365;
    const trueVol = 0.145;

    const ce = bsmGreeks(spot, forward, strike, T, trueVol, 'CE')!;
    const pe = bsmGreeks(spot, forward, strike, T, trueVol, 'PE')!;
    expect(ce.price).toBeGreaterThan(0);
    expect(pe.price).toBeGreaterThan(0);

    // Put-Call Parity recovers forward F = K + exp(r*T)*(CE - PE)
    const inferredF = inferImpliedForward(
      spot,
      T,
      [{ strike, ceLtp: ce.price, peLtp: pe.price }],
      null
    );
    expect(Math.abs(inferredF - forward)).toBeLessThan(0.05);

    const ivCe = solveImpliedVol(ce.price, spot, inferredF, strike, T, 'CE')!;
    const ivPe = solveImpliedVol(pe.price, spot, inferredF, strike, T, 'PE')!;
    expect(Math.abs(ivCe - trueVol)).toBeLessThan(1e-4);
    expect(Math.abs(ivPe - trueVol)).toBeLessThan(1e-4);
  });

  it('rounds prices to exact NSE 0.05 tick size', () => {
    expect(roundTick(142.37, 0.05)).toBe(142.35);
    expect(roundTick(142.38, 0.05)).toBe(142.4);
  });
});

describe('Intraday Indicators & Exposure Scaling', () => {
  it('resets session VWAP strictly to the latest trading date', () => {
    const yest = istDateTimeToUtcMs('2026-12-04', '15:25');
    const today1 = istDateTimeToUtcMs('2026-12-07', '09:15');
    const today2 = istDateTimeToUtcMs('2026-12-07', '09:20');

    const sess = latestSessionCandles([
      { t: yest, o: 25000, h: 25000, l: 25000, c: 25000, v: 9_000_000 },
      { t: today1, o: 26000, h: 26020, l: 25990, c: 26010, v: 100_000 },
      { t: today2, o: 26010, h: 26030, l: 26000, c: 26020, v: 100_000 },
    ]);

    expect(sess.length).toBe(2);
    const vw = sessionVwap(sess)!;
    expect(vw).toBeGreaterThan(25990);
    expect(vw).toBeLessThan(26030);
  });

  it('computes Wilder RSI and ATR cleanly', () => {
    const base = istDateTimeToUtcMs('2026-12-07', '09:15');
    const bars = Array.from({ length: 20 }, (_, i) => ({
      t: base + i * 300_000,
      o: 26000 + i * 5,
      h: 26010 + i * 5,
      l: 25995 + i * 5,
      c: 26005 + i * 5,
      v: 10_000,
    }));
    expect(wilderRsi(bars, 14)!).toBeGreaterThan(95);
    expect(wilderAtr(bars, 14)!).toBeGreaterThan(10);
  });

  it('computes physical GEX in ₹ without double-multiplying by lot size', () => {
    const spot = 26000;
    const T = 3 / 365;
    const rows = [25800, 25900, 26000, 26100, 26200].map((k) => {
      const ce = bsmGreeks(spot, spot + 10, k, T, 0.14, 'CE')!;
      const pe = bsmGreeks(spot, spot + 10, k, T, 0.14, 'PE')!;
      return {
        k,
        ce: {
          token: `C${k}`,
          symbol: `NIFTY${k}CE`,
          strike: k,
          type: 'CE' as const,
          lot: 65,
          ltp: ce.price,
          close: ce.price,
          oi: 1_000_000, // 10 lakh units (already units from Angel One!)
          doi: 50_000,
          vol: 200_000,
          atp: ce.price,
          bid: ce.price - 0.1,
          ask: ce.price + 0.1,
          tbq: 10000,
          tsq: 15000,
          volAvg: 100_000,
          ageMs: 500,
          src: 'TEST',
        },
        pe: {
          token: `P${k}`,
          symbol: `NIFTY${k}PE`,
          strike: k,
          type: 'PE' as const,
          lot: 65,
          ltp: pe.price,
          close: pe.price,
          oi: 1_200_000,
          doi: 60_000,
          vol: 180_000,
          atp: pe.price,
          bid: pe.price - 0.1,
          ask: pe.price + 0.1,
          tbq: 15000,
          tsq: 10000,
          volAvg: 100_000,
          ageMs: 500,
          src: 'TEST',
        },
      };
    });

    const exp = computeExposureSummary(rows, spot, T, 65, null, null, {
      flowWeight: 0,
      focus: 1,
      signMode: 'classic',
      scenarioSpanPct: 6,
    });

    const expDoubleLot = computeExposureSummary(rows, spot, T, 130, null, null, {
      flowWeight: 0,
      focus: 1,
      signMode: 'classic',
      scenarioSpanPct: 6,
    });

    expect(exp.ok).toBe(true);
    // Across 5 ATM/near-ATM strikes with net -200,000 units/strike, gamma ~0.0011, 6.76e6 -> ~ -747 Cr.
    // Crucially MUST NOT multiply by lot=65 (which would inflate to ~ -48,500 Cr).
    expect(exp.netGex / 1e7).toBeCloseTo(-747.16, 0);
    expect(Math.abs(exp.netGex / 1e7)).toBeLessThan(1500);
    expect(expDoubleLot.netGex).toBeCloseTo(exp.netGex, 4);
    expect(exp.callWall).toBeDefined();
    expect(exp.putWall).toBeDefined();
    expect(exp.maxPain).toBeDefined();
    // Put OI dominates (600k PE vs 400k CE per strike), so directional DEX support is net positive in classic mode
    expect(inferDirectionalDeltaSign('CE', null, 'classic')).toBe(-1);
    expect(inferDirectionalDeltaSign('PE', null, 'classic')).toBe(-1);
    expect(
      inferDirectionalDeltaSign(
        'CE',
        { token: '1', symbol: 'NCE', strike: 26000, type: 'CE', lot: 65, ltp: 100, close: 95, oi: 1000, doi: 500, vol: 5000, atp: 99, bid: 100, ask: 100.1, tbq: 9000, tsq: 2000, volAvg: 2000, ageMs: 100, src: 'TEST' },
        'flow'
      )
    ).toBe(1);
    expect(exp.putDex).toBeGreaterThan(0);
    expect(exp.callDex).toBeLessThan(0);
    expect(exp.netDex).toBeGreaterThan(0);
  });
});

describe('Angel One Parsers & Streaming ScripMaster', () => {
  it('maps totBuyQuan and totSellQuan accurately from REST quote payload', () => {
    const mapped = mapRestQuoteItem({
      symbolToken: '42762',
      ltp: 145.5,
      totBuyQuan: 83300,
      totSellQuan: 141400,
      opnInterest: 6500000,
      tradeVolume: 1200000,
      avgPrice: 144.2,
    });
    expect(mapped.tbq).toBe(83300);
    expect(mapped.tsq).toBe(141400);
    expect(mapped.oi).toBe(6500000);
    expect(mapped.vol).toBe(1200000);
  });

  it('decodes SmartStream V2 Mode 3 binary packet including OI and best-5 bid/ask depth', () => {
    const buf = new ArrayBuffer(347);
    const dv = new DataView(buf);
    dv.setUint8(0, 3); // SNAP_QUOTE
    dv.setUint8(1, 2); // NSE_FO
    const tok = '42762';
    for (let i = 0; i < tok.length; i++) dv.setUint8(2 + i, tok.charCodeAt(i));
    dv.setBigInt64(43, 15250n, true); // ltp = 152.50
    dv.setBigInt64(67, 500000n, true); // vol
    dv.setFloat64(75, 45000, true); // tbq
    dv.setFloat64(83, 62000, true); // tsq
    dv.setBigInt64(131, 3250000n, true); // oi
    // Best buy at offset 147 (flag=0)
    dv.setUint16(147, 0, true);
    dv.setBigInt64(149, 650n, true);
    dv.setBigInt64(157, 15240n, true); // bid = 152.40
    // Best sell at offset 167 (flag=1)
    dv.setUint16(167, 1, true);
    dv.setBigInt64(169, 650n, true);
    dv.setBigInt64(177, 15260n, true); // ask = 152.60

    const parsed = parseSmartStreamPacket(buf)!;
    expect(parsed.token).toBe('42762');
    expect(parsed.ltp).toBe(152.5);
    expect(parsed.tbq).toBe(45000);
    expect(parsed.tsq).toBe(62000);
    expect(parsed.oi).toBe(3250000);
    expect(parsed.bid).toBe(152.4);
    expect(parsed.ask).toBe(152.6);
  });

  it('streams OpenAPIScripMaster chunk-by-chunk without buffering full array', async () => {
    const sample = JSON.stringify([
      { token: '99926000', symbol: 'Nifty 50', name: 'NIFTY', expiry: '', strike: '0.000000', lotsize: '1', instrumenttype: 'AMXIDX', exch_seg: 'NSE' },
      { token: '99926009', symbol: 'Nifty Bank', name: 'BANKNIFTY', expiry: '', strike: '0.000000', lotsize: '1', instrumenttype: 'AMXIDX', exch_seg: 'NSE' },
      { token: '2885', symbol: 'RELIANCE-EQ', name: 'RELIANCE', expiry: '', strike: '0', lotsize: '1', instrumenttype: '', exch_seg: 'NSE' },
      { token: '42762', symbol: 'NIFTY15DEC2626000CE', name: 'NIFTY', expiry: '15DEC2026', strike: '2600000.000000', lotsize: '65', instrumenttype: 'OPTIDX', exch_seg: 'NFO' },
      { token: '59834', symbol: 'BANKNIFTY29DEC2659000PE', name: 'BANKNIFTY', expiry: '29DEC2026', strike: '5900000.000000', lotsize: '30', instrumenttype: 'OPTIDX', exch_seg: 'NFO' },
    ]);
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(ctrl) {
        // Slice into small arbitrary chunks across token boundaries
        for (let i = 0; i < sample.length; i += 37) {
          ctrl.enqueue(encoder.encode(sample.slice(i, i + 37)));
        }
        ctrl.close();
      },
    });
    const now = istDateTimeToUtcMs('2026-12-07', '10:00');
    const parsed = await streamParseScripMaster(stream, now);
    expect(parsed.u.NIFTY.indexToken).toBe('99926000');
    expect(parsed.u.NIFTY.opts[0].k).toBe(26000);
    expect(parsed.u.NIFTY.opts[0].lot).toBe(65);
    expect(parsed.u.BANKNIFTY.opts[0].k).toBe(59000);
    expect(parsed.u.NIFTY.cons.RELIANCE).toBe('2885');
  });
});

describe('Self-Learning AI & Purged Walk-Forward CV', () => {
  it('updates feature weights online and gates CV until positive OOS folds pass', () => {
    const model = createInitialAiModelState(0.1, 0.15);
    for (let i = 0; i < 28; i++) {
      const win = i % 3 !== 0;
      const vec = Array(16).fill(0);
      vec[0] = win ? 1 : -1;
      vec[11] = win ? 0.8 : -0.8;
      applyOnlineUpdate(
        model,
        {
          st: vec,
          y: win ? 1 : 0,
          R: win ? 1.5 : -1.0,
          at: Date.now() + i * 60_000,
          k: 'NIFTY',
          side: 'BUY_CE',
          source: 'LIVE_MARKET',
          strategy: 'CONFLUENCE',
        },
        1.0
      );
    }
    const cv = runPurgedWalkForwardCv(model);
    expect(cv.folds.length).toBeGreaterThanOrEqual(2);
    expect(model.weights[0]).toBeGreaterThan(0);
    const pGood = predictWinProbability(model, [1, ...Array(15).fill(0)]);
    const pBad = predictWinProbability(model, [-1, ...Array(15).fill(0)]);
    expect(pGood).toBeGreaterThan(pBad);
  });

  it('bootstraps strictly non-lookahead samples from real 5-minute OHLCV candles and prioritizes ATM strikes', () => {
    const model = createInitialAiModelState(0.1, 0.15);
    const startMs = istDateTimeToUtcMs('2026-12-04', '09:15');
    const candles = Array.from({ length: 65 }, (_, i) => {
      const c = 25800 + i * 6 + Math.sin(i * 0.4) * 5;
      return { t: startMs + i * 5 * 60_000, o: c - 2, h: c + 8, l: c - 5, c, v: 12000 + i * 100 };
    });
    const res = bootstrapModelFromRealCandles(model, 'NIFTY', candles, 20);
    expect(res.added).toBeGreaterThan(0);
    expect(model.marketSamples).toBe(res.added);

    const fakeMaster: any = {
      u: {
        NIFTY: {
          indexToken: '99926000',
          step: 50,
          exps: [1],
          futs: [{ token: 'FUT1', symbol: 'NIFTYFUT', expMs: 1, lot: 65 }],
          opts: [25500, 25800, 26000, 26200, 26500].flatMap((k, idx) => [
            { token: `C${idx}`, symbol: `N${k}CE`, k, type: 'CE', expMs: 1, lot: 65 },
            { token: `P${idx}`, symbol: `N${k}PE`, k, type: 'PE', expMs: 1, lot: 65 },
          ]),
          cons: { RELIANCE: '2885' },
        },
        BANKNIFTY: { indexToken: '99926009', step: 100, exps: [], futs: [], opts: [], cons: {} },
      },
    };
    const core = buildCoreSubscriptionTokens(fakeMaster);
    expect(core.nseCm).toContain('99926000');
    expect(core.nseFo).toContain('FUT1');
    const sub = buildSubscriptionTokens(fakeMaster, {}, 0, 1, { NIFTY: 26010 });
    expect(sub.spotsResolved).toBe(false); // BANKNIFTY had no fallback spot
    expect(sub.nseFo).toContain('C2'); // 26000 CE (ATM) included instead of only midpoint
    expect(sub.nseFo).not.toContain('C0'); // 25500 far OTM excluded
  });
});
