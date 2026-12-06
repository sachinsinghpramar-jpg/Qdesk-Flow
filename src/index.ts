/**
 * GAMMA GRID PRO — Cloudflare Worker Entrypoint
 * Serves static SPA assets via Workers Static Assets + routes /api/* to TradingHubDO,
 * D1 database, real MCP JSON-RPC/HTTP server, and AI Quant Copilot.
 */

import { env } from 'cloudflare:workers';
import { TradingHubDO } from './durable/TradingHubDO';
import { executeMcpTool, MCP_TOOLS } from './mcp/server';
import { AI_FEATURE_LABELS } from './quant/learning';
import { getNseMarketPhase, getIstParts } from './quant/time';

export { TradingHubDO };

function getDeskId(request: Request): string {
  const url = new URL(request.url);
  return request.headers.get('X-Desk-Id') || url.searchParams.get('desk') || 'primary-desk';
}

function getHubStub(request: Request) {
  return env.TRADING_HUB.getByName(getDeskId(request));
}

function buildQuantAnswer(question: string, ctx: any): string {
  const q = question.toLowerCase();
  const askBnf = /bank|bnf/.test(q);
  const askNifty = /nifty/.test(q) && !/bank/.test(q);
  const k = askBnf ? 'BANKNIFTY' : 'NIFTY';
  const ev = ctx?.evals?.[k];
  const nEv = ctx?.evals?.NIFTY;
  const bEv = ctx?.evals?.BANKNIFTY;
  const l1 = ev?.l1;
  const exp = ev?.exp;
  const mom = ev?.mom;
  const cons = ev?.cons;
  const strats: any[] = ev?.strats || [];
  const aiModel = ctx?.aiModel;
  const daily = ctx?.daily;
  const cfg = ctx?.cfg;
  const lessons: any[] = ctx?.lessons || [];
  const snapshots: any[] = ctx?.snapshots || [];
  const observations: any[] = ctx?.observations || [];
  const dbOrders: any[] = ctx?.dbOrders || [];
  const activeTrades: any[] = ctx?.activeTrades || [];
  const candlesCount = ctx?.candlesCount || {};

  const num = (v: unknown, d = 2) => (typeof v === 'number' && Number.isFinite(v) ? v.toFixed(d) : '—');
  const cr = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? `${(v / 1e7).toFixed(2)} Cr` : '—');

  if (/connect|angel|login|cors|backend|ws|websocket|health|coverage|oi missing/.test(q)) {
    const nCov = nEv?.l1?.gate ? Math.round(nEv.l1.gate.coverage * 100) : 0;
    const bCov = bEv?.l1?.gate ? Math.round(bEv.l1.gate.coverage * 100) : 0;
    return [
      '### System, Coverage & Angel One Diagnostics',
      `- **Session:** ${ctx?.connected ? `CONNECTED (${ctx.clientCode}) · Quotes Cached: ${ctx.quotesCount ?? 0}` : 'DISCONNECTED — Angel Connect se login karein'}`,
      `- **SmartStream V2 (DO Proxy):** \`${ctx?.wsStatus || 'closed'}\` · **Phase:** ${ctx?.marketPhase?.label || getNseMarketPhase().label}`,
      `- **Chain Coverage:** NIFTY **${nCov}%** (${nEv?.l1?.gate?.rows ?? 0} legs) · BANKNIFTY **${bCov}%** (${bEv?.l1?.gate?.rows ?? 0} legs)`,
      `- **Real 5m Candles Loaded:** NIFTY ${candlesCount.NIFTY ?? 0} bars · BANKNIFTY ${candlesCount.BANKNIFTY ?? 0} bars`,
      `- **D1 Persistent Snapshots:** ${snapshots.length} stored · **Orders Logged:** ${dbOrders.length}`,
    ].join('\n');
  }

  if (!ctx?.connected && !/ai|skill|lesson|trade|limit|snapshot|history|audit|finding/.test(q)) {
    return [
      '### REAL DATA REQUIRED (Angel One Offline)',
      `Abhi live/closing quotes load nahi hue hain (Market Phase: **${ctx?.marketPhase?.label || getNseMarketPhase().label}**).`,
      `- **Saved D1 State:** Daily Trades **${daily?.tradeCount ?? 0}/${ctx?.hardCap ?? 10}** · AI Samples **${aiModel?.totalSamples ?? 0}** · Stored D1 Snapshots **${snapshots.length}**`,
      '- **Next Step:** Top-right **⚙ Angel Connect** button se login karein — 100% real data & full platform analysis immediately unlock ho jayega.',
    ].join('\n');
  }

  const rows: any[] = l1?.rows || [];
  const vols = rows.flatMap((r) => [r.ce?.vol ?? 0, r.pe?.vol ?? 0]).filter((v) => v > 0).sort((a, b) => a - b);
  const medVol = vols.length ? vols[Math.floor(vols.length / 2)] : 0;
  const unusualList = rows
    .flatMap((r) =>
      (['ce', 'pe'] as const)
        .map((sd) => {
          const leg = r[sd];
          if (!leg?.vol) return null;
          const base = leg.volAvg && leg.volAvg !== leg.vol ? leg.volAvg : Math.max(1, medVol);
          const ratio = leg.vol / base;
          const churn = leg.oi > 0 ? leg.vol / leg.oi : 0;
          return { sym: leg.symbol || `${r.k}${sd.toUpperCase()}`, k: r.k, vol: leg.vol, ratio, churn, oi: leg.oi || 0, doi: leg.doi || 0 };
        })
        .filter(Boolean) as any[]
    )
    .sort((a, b) => b.ratio - a.ratio)
    .slice(0, 5);

  const topOiStrikes = rows
    .slice()
    .sort((a, b) => Math.max(b.ce?.oi ?? 0, b.pe?.oi ?? 0) - Math.max(a.ce?.oi ?? 0, a.pe?.oi ?? 0))
    .slice(0, 5);

  const firing = strats.filter((s) => s.state === 'FIRE');
  const armed = strats.filter((s) => s.state === 'ARMED');

  if (/trade|live|limit|10|arm|order|position|pnl|buy/.test(q)) {
    return [
      '### Live Trading Guardrails & Execution Desk',
      `- **Master Switch:** ${cfg?.armed ? '**ARMED (LIVE ACTIVE)**' : 'DISARMED (SAFE OFF)'} · **Auto-Execute:** ${cfg?.autoExecute ? 'ON' : 'OFF (1-click manual)'}`,
      `- **Priority:** ${cfg?.focusMode || 'NIFTY_FIRST'} (**BUY CE / BUY PE only**) · **Daily Trades:** **${daily?.tradeCount ?? 0} / ${ctx?.hardCap ?? 10}**`,
      `- **Today P&L:** ₹${Math.round(daily?.realizedPnl ?? 0)} (W ${daily?.wins ?? 0} / L ${daily?.losses ?? 0}) · **Open Monitored:** ${activeTrades.length}`,
      activeTrades.length
        ? activeTrades.map((t) => `  - Open: **${t.side} ${t.tradingsymbol}** Entry ₹${num(t.entryPrice)} · Live ₹${num(t.livePrice)} · SL ₹${num(t.slPrice)} · T2 ₹${num(t.t2Price)}`).join('\n')
        : '- Koi active open trade nahi hai.',
      dbOrders.length
        ? `- **Latest Order:** ${dbOrders[0].tradingsymbol} (${dbOrders[0].side}) · ${dbOrders[0].status} · P&L ₹${dbOrders[0].pnl ?? 0}`
        : '',
    ]
      .filter(Boolean)
      .join('\n');
  }

  if (/ai|learn|skill|cv|weight|lesson|observ/.test(q) && !/audit|full|finding/.test(q)) {
    const wr = aiModel?.totalSamples ? ((aiModel.wins / aiModel.totalSamples) * 100).toFixed(1) : '0.0';
    const expR = aiModel?.totalSamples ? (aiModel.sumR / aiModel.totalSamples).toFixed(2) : '0.00';
    const weightsRanked = (aiModel?.weights || [])
      .map((w: number, i: number) => ({ lbl: AI_FEATURE_LABELS[i] || `F${i}`, w }))
      .sort((a: any, b: any) => Math.abs(b.w) - Math.abs(a.w))
      .slice(0, 5);
    return [
      '### Self-Learning AI Engine & Walk-Forward Diagnostics',
      `- **Total Real Samples:** ${aiModel?.totalSamples ?? 0} (Trades: ${aiModel?.tradeSamples ?? 0} · Market 15m / Walk-Forward: ${aiModel?.marketSamples ?? 0})`,
      `- **Win Rate / Expectancy:** ${wr}% · ${expR}R · **Pending/Recent Observations:** ${observations.length}`,
      `- **Purged Walk-Forward CV:** ${aiModel?.cvReady ? `VALIDATED (${aiModel.cvPosFolds}/${aiModel.cvFolds})` : `GATED (${aiModel?.cvPosFolds ?? 0}/${aiModel?.cvFolds ?? 0} folds)`}`,
      weightsRanked.length
        ? `- **Top Weights:** ${weightsRanked.map((x: any) => `${x.lbl} (${x.w >= 0 ? '+' : ''}${x.w.toFixed(3)})`).join(', ')}`
        : '- Weights untrained yet.',
      lessons.length
        ? `- **Latest Daily Lesson:** **${lessons[0].title}** — ${lessons[0].summary}`
        : '- Live session ya historical candles train karne ke baad daily lesson generate hoga.',
    ].join('\n');
  }

  if (/unusual|volume|oi delta|wall|chain|straddle|skew/.test(q)) {
    return [
      `### ${k} · Option Chain, Unusual Volume & Straddle Readout`,
      `- **Spot / Futures:** ${num(l1?.spot)} / ${num(l1?.px)} · **ATM:** ${l1?.atm ?? '—'} · **ATM Straddle:** ₹${num(l1?.straddle)} (VWAP ₹${num(l1?.straddleVwap)})`,
      `- **Expected Range:** ${l1?.spot && l1?.straddle ? `${(l1.spot - l1.straddle).toFixed(0)} – ${(l1.spot + l1.straddle).toFixed(0)}` : '—'} · **Chain PCR:** ${num(l1?.pcr, 3)} · **Buildup:** ${l1?.buildup ?? '—'}`,
      `- **Walls & Key Levels:** Put Wall **${exp?.putWall ?? '—'}** · Zero-γ Flip **${exp?.flip ?? '—'}** · Call Wall **${exp?.callWall ?? '—'}** · Max Pain **${exp?.maxPain ?? '—'}**`,
      topOiStrikes.length
        ? `- **Top OI Strikes:** ${topOiStrikes.map((r) => `${r.k} (CE ${Math.round((r.ce?.oi ?? 0) / 1e5)}L / PE ${Math.round((r.pe?.oi ?? 0) / 1e5)}L)`).join(' · ')}`
        : '- Chain OI load ho raha hai.',
      unusualList.length
        ? `- **Volume Leaders / Spikes:** ${unusualList.map((u) => `${u.sym} (${u.ratio.toFixed(1)}× med, V/OI ${u.churn.toFixed(2)})`).join(' · ')}`
        : '- Unusual volume spikes not yet accumulated.',
    ].join('\n');
  }

  if (/strat|playbook|signal|why|no trade/.test(q)) {
    return [
      `### ${k} · Strategy Playbooks & Gate Audit (${strats.length} Playbooks)`,
      `- **Gate:** ${l1?.gate?.ok ? `PASS (Coverage ${Math.round((l1.gate.coverage || 0) * 100)}%)` : `BLOCKED (${l1?.gate?.reasons?.join(', ') || 'No data'})`}`,
      `- **Consensus:** ${cons?.side ? `**${cons.side}** (Agree ${Math.round(cons.agree)}%, Comb ${Math.round(cons.comb)})` : `WAIT — ${cons?.why?.join(' · ') || 'Neutral'}`}`,
      cons?.conflicts?.length ? `- **Conflicts:** ${cons.conflicts.join(' · ')}` : '',
      `- **Firing (${firing.length}):** ${firing.length ? firing.map((s) => `**${s.name}** (${s.side} score ${s.score})`).join(', ') : 'None'}`,
      `- **Armed (${armed.length}):** ${armed.length ? armed.map((s) => `${s.name} (${s.side} ${s.score})`).join(', ') : 'None'}`,
      ...strats.slice(0, 6).map((s) => `  - \`${s.state}\` **${s.name}** (${s.score}): ${(s.conds || []).map((c: any) => `${c.ok ? '✓' : '✗'} ${c.t}`).join(' | ')}`),
    ]
      .filter(Boolean)
      .join('\n');
  }

  const sections: string[] = [
    `### Qdesk-Flow Complete Desk Audit (${getIstParts().hms} IST · ${ctx?.marketPhase?.label || getNseMarketPhase().label})`,
  ];

  const summarizeIndex = (sym: 'NIFTY' | 'BANKNIFTY', data: any) => {
    if (!data?.l1?.gate?.ok && !data?.exp?.ok) {
      return `- **${sym}:** Gate ${data?.l1?.gate?.reasons?.join(', ') || 'Waiting Quotes'} (Cov ${Math.round((data?.l1?.gate?.coverage || 0) * 100)}%, Candles ${candlesCount[sym] ?? 0})`;
    }
    const { l1: dl1, exp: dexp, mom: dmom, cons: dcons, strats: dstrats } = data;
    const fList = (dstrats || []).filter((s: any) => s.state === 'FIRE');
    return [
      `- **${sym}:** Spot **${num(dl1.spot)}** | Fut **${num(dl1.px)}** | Regime **${dl1.regime}** | SuperTrend **${dl1.superTrend?.direction ?? '—'}** | RSI **${num(dl1.rsi, 1)}** | VWAP **${num(dl1.vwap)}**`,
      `  - Exposure: Net GEX **${cr(dexp.netGex)}** (${dexp.regime}) | Net DEX **${cr(dexp.netDex)}** (${dexp.dexBias}) | VEX **${cr(dexp.netVex)}** | CHEX **${cr(dexp.netChex)}**`,
      `  - Levels: Put Wall **${dexp.putWall ?? '—'}** · Flip **${dexp.flip ?? '—'}** · Call Wall **${dexp.callWall ?? '—'}** · Max Pain **${dexp.maxPain ?? '—'}** | Straddle **₹${num(dl1.straddle)}**`,
      `  - Momentum: **${dmom?.ok ? `${dmom.score}/100 (${dmom.label})` : '—'}** | Consensus: **${dcons?.side || 'WAIT'}** (${Math.round(dcons?.agree || 0)}% agree) | Firing: **${fList.length ? fList.map((s: any) => s.name).join(', ') : 'None'}**`,
    ].join('\n');
  };

  if (askNifty) sections.push(summarizeIndex('NIFTY', nEv));
  else if (askBnf) sections.push(summarizeIndex('BANKNIFTY', bEv));
  else {
    sections.push(summarizeIndex('NIFTY', nEv));
    sections.push(summarizeIndex('BANKNIFTY', bEv));
  }

  if (unusualList.length) {
    sections.push(`- **Unusual Volume Leaders (${k}):** ${unusualList.slice(0, 3).map((u) => `${u.sym} (${u.ratio.toFixed(1)}× med, V/OI ${u.churn.toFixed(2)})`).join(' · ')}`);
  }

  sections.push(
    `- **Live Trade Desk:** ${cfg?.armed ? '**ARMED**' : 'DISARMED (Safe)'} · Priority **${cfg?.focusMode || 'NIFTY_FIRST'}** · Trades Today **${daily?.tradeCount ?? 0}/${ctx?.hardCap ?? 10}** · P&L **₹${Math.round(daily?.realizedPnl ?? 0)}**`,
    `- **AI & D1 Persistence:** Samples **${aiModel?.totalSamples ?? 0}** · WR **${aiModel?.totalSamples ? ((aiModel.wins / aiModel.totalSamples) * 100).toFixed(1) : '0.0'}%** · CV **${aiModel?.cvReady ? 'VALIDATED' : 'GATED'}** (${aiModel?.cvPosFolds ?? 0}/${aiModel?.cvFolds ?? 0}) · D1 Snapshots **${snapshots.length}**`
  );
  if (lessons.length) {
    sections.push(`- **Latest AI Finding:** *${lessons[0].title}* — ${lessons[0].summary}`);
  }
  return sections.join('\n');
}

export default {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    try {
      if (path === '/api/mcp/tools') {
        return Response.json({ ok: true, tools: MCP_TOOLS });
      }

      if (path === '/api/mcp/call' && request.method === 'POST') {
        const body = (await request.json()) as { name?: string; arguments?: Record<string, unknown> };
        const stub = getHubStub(request);
        const stateResp = await stub.fetch(new Request('https://do.internal/api/desk/state'));
        const state = (await stateResp.json()) as any;

        const result = await executeMcpTool(body.name || '', body.arguments || {}, {
          async getUnderlyingSnapshot(sym) {
            return state?.evals?.[sym] ?? null;
          },
          async getTradingStatus() {
            return {
              connected: state.connected,
              armed: state.cfg?.armed ?? false,
              autoExecute: state.cfg?.autoExecute ?? false,
              dailyTrades: state.daily?.tradeCount ?? 0,
              hardCap: state.hardCap ?? 10,
              realizedPnl: state.daily?.realizedPnl ?? 0,
              focusMode: state.cfg?.focusMode ?? 'NIFTY_FIRST',
              activeTrades: state.activeTrades ?? [],
            };
          },
          async getAiStatus() {
            const aiResp = await stub.fetch(new Request('https://do.internal/api/ai/status'));
            return aiResp.json();
          },
          async getHistory(sym, limit) {
            const snapResp = await stub.fetch(
              new Request(`https://do.internal/api/snapshots?symbol=${sym}&limit=${limit}`)
            );
            const data = (await snapResp.json()) as { snapshots?: unknown[] };
            return data.snapshots || [];
          },
        });

        return Response.json({ ok: true, tool: body.name, result });
      }

      if (path === '/api/ai/ask' && request.method === 'POST') {
        const body = (await request.json()) as { question?: string };
        const stub = getHubStub(request);
        const ctxResp = await stub.fetch(new Request('https://do.internal/api/ai/context'));
        const ctx = (await ctxResp.json()) as any;
        const answer = buildQuantAnswer(body.question || '', ctx);
        return Response.json({
          ok: true,
          answer,
          contextSummary: {
            connected: ctx.connected,
            daily: ctx.daily,
            quotesCount: ctx.quotesCount,
            snapshotsCount: (ctx.snapshots || []).length,
            aiSamples: ctx.aiModel?.totalSamples ?? 0,
            candlesCount: ctx.candlesCount,
          },
          at: Date.now(),
        });
      }

      if (path.startsWith('/api/')) {
        const stub = getHubStub(request);
        return stub.fetch(request);
      }

      return env.ASSETS.fetch(request);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Internal server error';
      console.error(JSON.stringify({ message: 'worker fetch error', path, error: msg }));
      return Response.json({ ok: false, error: msg }, { status: 500 });
    }
  },

  async scheduled(): Promise<void> {
    const phase = getNseMarketPhase();
    if (!phase.open) return;
    const stub = env.TRADING_HUB.getByName('primary-desk');
    await stub.fetch(new Request('https://do.internal/api/ai/train', { method: 'POST' }));
  },
} satisfies ExportedHandler<Env>;
