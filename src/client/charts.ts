/**
 * Canvas Charting Helpers for GAMMA GRID PRO
 */

import type { ExposureMetric, ExposureSummary, ScenarioPoint } from '../quant/exposure';
import { type Candle, emaSeries, sessionVwap } from '../quant/indicators';
import type { MomentumHistoryPoint } from '../quant/momentum';
import { getIstParts } from '../quant/time';

function fitCanvas(cv: HTMLCanvasElement | null) {
  if (!cv) return null;
  const r = cv.getBoundingClientRect();
  if (r.width < 2 || r.height < 2) return null;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const W = Math.round(r.width * dpr);
  const H = Math.round(r.height * dpr);
  if (cv.width !== W || cv.height !== H) {
    cv.width = W;
    cv.height = H;
  }
  const ctx = cv.getContext('2d');
  if (!ctx) return null;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { ctx, w: r.width, h: r.height };
}

function fmtCompact(n: number): string {
  const a = Math.abs(n);
  if (a >= 1e7) return `${(n / 1e7).toFixed(1)}Cr`;
  if (a >= 1e5) return `${(n / 1e5).toFixed(1)}L`;
  if (a >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return n.toFixed(1);
}

function drawNoData(ctx: CanvasRenderingContext2D, w: number, h: number, msg: string) {
  ctx.clearRect(0, 0, w, h);
  ctx.strokeStyle = '#152840';
  ctx.lineWidth = 1;
  for (let i = 0; i <= 4; i++) {
    const y = 16 + (i / 4) * (h - 40);
    ctx.beginPath();
    ctx.moveTo(48, y);
    ctx.lineTo(w - 12, y);
    ctx.stroke();
  }
  ctx.fillStyle = '#6E88A6';
  ctx.font = '11px "JetBrains Mono", monospace';
  ctx.textAlign = 'center';
  ctx.fillText(msg, w / 2, h / 2);
  ctx.textAlign = 'left';
}

function drawGridY(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  pl: number,
  pr: number,
  pt: number,
  pb: number,
  mn: number,
  mx: number,
  lines: number
) {
  ctx.font = '10px "JetBrains Mono", monospace';
  ctx.lineWidth = 1;
  for (let i = 0; i <= lines; i++) {
    const y = pt + (i / lines) * (h - pt - pb);
    ctx.strokeStyle = '#152840';
    ctx.beginPath();
    ctx.moveTo(pl, y);
    ctx.lineTo(w - pr, y);
    ctx.stroke();
    ctx.fillStyle = '#6E88A6';
    ctx.fillText(fmtCompact(mx - (i / lines) * (mx - mn)), 4, y + 3);
  }
}

export function drawExposureChart(
  cv: HTMLCanvasElement | null,
  exp: ExposureSummary | null | undefined,
  metric: ExposureMetric
) {
  const f = fitCanvas(cv);
  if (!f) return;
  const { ctx, w, h } = f;
  if (!exp || !exp.ok || exp.rows.length < 2) {
    drawNoData(ctx, w, h, 'DATA REQUIRED — Angel One connect karein');
    return;
  }

  ctx.clearRect(0, 0, w, h);
  const pl = 54;
  const pr = 14;
  const pt = 18;
  const pb = 26;

  const getVal = (r: ExposureSummary['rows'][number]) =>
    (metric === 'DEX' ? r.dex : metric === 'VEX' ? r.vex : metric === 'CHEX' ? r.chex : r.gex) / 1e7;
  const getCum = (r: ExposureSummary['rows'][number]) =>
    (metric === 'DEX' ? r.dcum : metric === 'VEX' ? r.vcum : metric === 'CHEX' ? r.hcum : r.cum) / 1e7;

  const vals = exp.rows.map(getVal);
  const cum = exp.rows.map(getCum);
  const all = vals.concat(cum);
  let mn = Math.min(...all);
  let mx = Math.max(...all);
  const pad = (mx - mn) * 0.12 || 1;
  mn -= pad;
  mx += pad;

  const bw = (w - pl - pr) / exp.rows.length;
  const Y = (v: number) => h - pb - ((v - mn) / (mx - mn)) * (h - pt - pb);
  drawGridY(ctx, w, h, pl, pr, pt, pb, mn, mx, 4);

  const zero = Y(0);
  ctx.strokeStyle = '#2A4A72';
  ctx.beginPath();
  ctx.moveTo(pl, zero);
  ctx.lineTo(w - pr, zero);
  ctx.stroke();

  const atmStrike = exp.rows.reduce((m, r) => (Math.abs(r.k - exp.spot) < Math.abs(m.k - exp.spot) ? r : m), exp.rows[0]).k;

  exp.rows.forEach((r, i) => {
    const x = pl + i * bw;
    const v = getVal(r);
    const isAtm = r.k === atmStrike;
    if (isAtm) {
      ctx.fillStyle = 'rgba(255,176,32,.13)';
      ctx.fillRect(x, pt, bw, h - pt - pb);
    }
    ctx.fillStyle = v >= 0 ? 'rgba(25,230,140,.82)' : 'rgba(255,71,87,.82)';
    ctx.fillRect(x + bw * 0.16, Math.min(Y(v), zero), Math.max(1, bw * 0.68), Math.max(1, Math.abs(Y(v) - zero)));
    if (i % 2 === 0 || isAtm) {
      ctx.save();
      ctx.translate(x + bw / 2, h - 8);
      ctx.fillStyle = isAtm ? '#FFB020' : '#6E88A6';
      ctx.font = (isAtm ? 'bold ' : '') + '9px "JetBrains Mono", monospace';
      ctx.textAlign = 'center';
      ctx.fillText(String(r.k), 0, 0);
      ctx.restore();
    }
  });

  ctx.beginPath();
  exp.rows.forEach((r, i) => {
    const x = pl + i * bw + bw / 2;
    const y = Y(getCum(r));
    i ? ctx.lineTo(x, y) : ctx.moveTo(x, y);
  });
  ctx.strokeStyle = '#4FE8FF';
  ctx.lineWidth = 1.8;
  ctx.stroke();

  const minK = exp.rows[0].k;
  const maxK = exp.rows[exp.rows.length - 1].k;
  if (metric === 'GEX' && exp.flip != null && maxK > minK) {
    const frac = Math.max(0, Math.min(1, (exp.flip - minK) / (maxK - minK)));
    const fx = pl + bw / 2 + frac * (w - pl - pr - bw);
    ctx.strokeStyle = '#FF2E88';
    ctx.lineWidth = 1.6;
    ctx.setLineDash([4, 3]);
    ctx.beginPath();
    ctx.moveTo(fx, pt);
    ctx.lineTo(fx, h - pb);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = '#FF2E88';
    ctx.font = 'bold 10px "JetBrains Mono", monospace';
    ctx.textAlign = 'center';
    ctx.fillText(`FLIP ${exp.flip}`, Math.max(pl + 34, Math.min(w - pr - 34, fx)), pt - 4);
    ctx.textAlign = 'left';
  }

  const net = (metric === 'DEX' ? exp.netDex : metric === 'VEX' ? exp.netVex : metric === 'CHEX' ? exp.netChex : exp.netGex) / 1e7;
  ctx.fillStyle = '#EEF5FF';
  ctx.font = 'bold 11px "JetBrains Mono", monospace';
  ctx.textAlign = 'right';
  ctx.fillText(`${metric} ${net.toFixed(2)} Cr`, w - pr - 4, pt + 10);
  ctx.textAlign = 'left';
}

export function drawScenarioChart(cv: HTMLCanvasElement | null, pts: ScenarioPoint[], spot: number) {
  const f = fitCanvas(cv);
  if (!f) return;
  const { ctx, w, h } = f;
  if (!pts.length) {
    drawNoData(ctx, w, h, 'DATA REQUIRED');
    return;
  }
  ctx.clearRect(0, 0, w, h);
  const pl = 54;
  const pr = 14;
  const pt = 18;
  const pb = 26;
  const all: number[] = [];
  for (const p of pts) all.push(p.net / 1e7, p.call / 1e7, p.put / 1e7);
  let mn = Math.min(...all);
  let mx = Math.max(...all);
  const pad = (mx - mn) * 0.1 || 1;
  mn -= pad;
  mx += pad;

  const X = (i: number) => pl + (i / (pts.length - 1)) * (w - pl - pr);
  const Y = (v: number) => h - pb - ((v - mn) / (mx - mn)) * (h - pt - pb);
  drawGridY(ctx, w, h, pl, pr, pt, pb, mn, mx, 4);

  const zero = Y(0);
  ctx.strokeStyle = '#2A4A72';
  ctx.beginPath();
  ctx.moveTo(pl, zero);
  ctx.lineTo(w - pr, zero);
  ctx.stroke();

  const drawLine = (key: 'call' | 'put' | 'net', col: string, wd = 1.5) => {
    ctx.beginPath();
    pts.forEach((p, i) => {
      const x = X(i);
      const y = Y(p[key] / 1e7);
      i ? ctx.lineTo(x, y) : ctx.moveTo(x, y);
    });
    ctx.strokeStyle = col;
    ctx.lineWidth = wd;
    ctx.stroke();
  };

  drawLine('call', '#19E68C');
  drawLine('put', '#3B9EFF');
  drawLine('net', '#FF8A3D', 2.4);

  const ci = Math.floor(pts.length / 2);
  const cx = X(ci);
  ctx.strokeStyle = '#6E88A6';
  ctx.setLineDash([5, 4]);
  ctx.beginPath();
  ctx.moveTo(cx, pt);
  ctx.lineTo(cx, h - pb);
  ctx.stroke();
  ctx.setLineDash([]);
  ctx.fillStyle = '#A2BCD8';
  ctx.font = '10px "JetBrains Mono", monospace';
  ctx.textAlign = 'center';
  ctx.fillText(`SPOT ${spot.toFixed(0)}`, cx, pt - 4);
  ctx.textAlign = 'left';
}

export function drawCandlesChart(
  cv: HTMLCanvasElement | null,
  cs: Candle[],
  opts?: { cursor?: number | null; flip?: number | null }
) {
  const f = fitCanvas(cv);
  if (!f) return;
  const { ctx, w, h } = f;
  if (cs.length < 3) {
    drawNoData(ctx, w, h, 'Candles pending — Angel One connect karein');
    return;
  }
  ctx.clearRect(0, 0, w, h);
  const pl = 54;
  const pr = 14;
  const pt = 14;
  const pb = 24;

  let mn = Math.min(...cs.map((c) => c.l));
  let mx = Math.max(...cs.map((c) => c.h));
  const pad = (mx - mn) * 0.08 || 1;
  mn -= pad;
  mx += pad;

  const X = (i: number) => pl + (i / Math.max(1, cs.length - 1)) * (w - pl - pr);
  const Y = (v: number) => h - pb - ((v - mn) / (mx - mn)) * (h - pt - pb);
  drawGridY(ctx, w, h, pl, pr, pt, pb, mn, mx, 4);

  const bw = Math.max(2, ((w - pl - pr) / cs.length) * 0.6);
  cs.forEach((c, i) => {
    const x = X(i);
    const up = c.c >= c.o;
    const col = up ? '#19E68C' : '#FF4757';
    ctx.strokeStyle = col;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(x, Y(c.h));
    ctx.lineTo(x, Y(c.l));
    ctx.stroke();
    ctx.fillStyle = up ? 'rgba(25,230,140,.85)' : 'rgba(255,71,87,.85)';
    const yo = Y(c.o);
    const yc = Y(c.c);
    ctx.fillRect(x - bw / 2, Math.min(yo, yc), bw, Math.max(1.5, Math.abs(yc - yo)));
  });

  const drawOverlay = (vals: Array<number | null>, col: string) => {
    ctx.beginPath();
    let started = false;
    vals.forEach((v, i) => {
      if (v == null) return;
      const x = X(i);
      const y = Y(v);
      if (!started) {
        ctx.moveTo(x, y);
        started = true;
      } else ctx.lineTo(x, y);
    });
    ctx.strokeStyle = col;
    ctx.lineWidth = 1.6;
    ctx.stroke();
  };

  const closes = cs.map((c) => c.c);
  drawOverlay(emaSeries(closes, 20), '#3B9EFF');
  drawOverlay(emaSeries(closes, 50), '#C084FC');

  const vw = sessionVwap(cs);
  if (vw != null && vw >= mn && vw <= mx) {
    ctx.beginPath();
    ctx.moveTo(pl, Y(vw));
    ctx.lineTo(w - pr, Y(vw));
    ctx.strokeStyle = '#FFB020';
    ctx.lineWidth = 1.4;
    ctx.setLineDash([6, 4]);
    ctx.stroke();
    ctx.setLineDash([]);
  }

  if (opts?.flip != null && opts.flip >= mn && opts.flip <= mx) {
    ctx.beginPath();
    ctx.moveTo(pl, Y(opts.flip));
    ctx.lineTo(w - pr, Y(opts.flip));
    ctx.strokeStyle = '#FF2E88';
    ctx.lineWidth = 1.3;
    ctx.setLineDash([3, 3]);
    ctx.stroke();
    ctx.setLineDash([]);
  }

  if (opts?.cursor != null && opts.cursor >= 0 && opts.cursor < cs.length) {
    const cx = X(opts.cursor);
    ctx.strokeStyle = '#4FE8FF';
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.moveTo(cx, pt);
    ctx.lineTo(cx, h - pb);
    ctx.stroke();
  }

  const first = cs[0];
  const last = cs[cs.length - 1];
  ctx.fillStyle = '#EEF5FF';
  ctx.font = 'bold 11px "JetBrains Mono", monospace';
  ctx.textAlign = 'right';
  ctx.fillText(last.c.toFixed(2), w - pr - 4, Math.max(pt + 10, Y(last.c) - 8));
  ctx.fillStyle = '#6E88A6';
  ctx.font = '10px "JetBrains Mono", monospace';
  ctx.textAlign = 'left';
  ctx.fillText(getIstParts(first.t).hm, pl, h - 7);
  ctx.textAlign = 'right';
  ctx.fillText(getIstParts(last.t).hm, w - pr, h - 7);
  ctx.textAlign = 'left';
}

export function drawOIChart(cv: HTMLCanvasElement | null, exp: ExposureSummary | null | undefined) {
  const f = fitCanvas(cv);
  if (!f) return;
  const { ctx, w, h } = f;
  if (!exp || !exp.ok || exp.rows.length < 2) {
    drawNoData(ctx, w, h, 'DATA REQUIRED');
    return;
  }
  ctx.clearRect(0, 0, w, h);
  const pl = 48;
  const pr = 12;
  const pt = 18;
  const pb = 26;
  const mx = Math.max(1, ...exp.rows.map((r) => Math.max(r.oiC, r.oiP)));
  const bw = (w - pl - pr) / exp.rows.length;
  const Y = (v: number) => h - pb - (v / mx) * (h - pt - pb);
  drawGridY(ctx, w, h, pl, pr, pt, pb, 0, mx, 3);
  const atm = exp.rows.reduce((m, r) => (Math.abs(r.k - exp.spot) < Math.abs(m.k - exp.spot) ? r : m), exp.rows[0]).k;

  exp.rows.forEach((r, i) => {
    const x = pl + i * bw;
    if (r.k === atm) {
      ctx.fillStyle = 'rgba(255,176,32,.14)';
      ctx.fillRect(x, pt, bw, h - pt - pb);
    }
    ctx.fillStyle = 'rgba(255,71,87,.78)';
    ctx.fillRect(x + bw * 0.12, Y(r.oiC), Math.max(1, bw * 0.34), h - pb - Y(r.oiC));
    ctx.fillStyle = 'rgba(25,230,140,.78)';
    ctx.fillRect(x + bw * 0.52, Y(r.oiP), Math.max(1, bw * 0.34), h - pb - Y(r.oiP));
    if (i % 2 === 0 || r.k === atm) {
      ctx.save();
      ctx.translate(x + bw / 2, h - 8);
      ctx.fillStyle = r.k === atm ? '#FFB020' : '#6E88A6';
      ctx.font = '9px "JetBrains Mono", monospace';
      ctx.textAlign = 'center';
      ctx.fillText(String(r.k), 0, 0);
      ctx.restore();
    }
  });
}

export function drawLineSeriesChart(
  cv: HTMLCanvasElement | null,
  series: Array<{ label: string; color: string; values: number[] }>,
  emptyMsg: string,
  range?: { min?: number; max?: number }
) {
  const f = fitCanvas(cv);
  if (!f) return;
  const { ctx, w, h } = f;
  const all = series.flatMap((s) => s.values);
  if (all.length < 2) {
    drawNoData(ctx, w, h, emptyMsg);
    return;
  }
  ctx.clearRect(0, 0, w, h);
  const pl = 48;
  const pr = 14;
  const pt = 14;
  const pb = 22;
  let mn = range?.min ?? Math.min(...all);
  let mx = range?.max ?? Math.max(...all);
  if (mn === mx) {
    mn -= 1;
    mx += 1;
  }

  for (const s of series) {
    if (s.values.length < 2) continue;
    const X = (i: number) => pl + (i / (s.values.length - 1)) * (w - pl - pr);
    const Y = (v: number) => h - pb - ((v - mn) / (mx - mn)) * (h - pt - pb);
    ctx.beginPath();
    s.values.forEach((v, i) => {
      const x = X(i);
      const y = Y(v);
      i ? ctx.lineTo(x, y) : ctx.moveTo(x, y);
    });
    ctx.strokeStyle = s.color;
    ctx.lineWidth = 2;
    ctx.stroke();
  }
  drawGridY(ctx, w, h, pl, pr, pt, pb, mn, mx, 4);
}
