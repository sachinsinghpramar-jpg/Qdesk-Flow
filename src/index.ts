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

function buildQuantAnswer(question: string, state: any): string {
  const q = question.toLowerCase();
  const k = /bank/i.test(q) ? 'BANKNIFTY' : 'NIFTY';
  const ev = state?.evals?.[k];
  const l1 = ev?.l1;
  const exp = ev?.exp;
  const mom = ev?.mom;
  const cons = ev?.cons;
  const strats = ev?.strats || [];
  const aiModel = state?.aiModel;
  const daily = state?.daily;
  const cfg = state?.cfg;

  if (/connect|angel|login|cors|backend|ws|websocket|fail|error/.test(q)) {
    return [
      '### Angel One + Cloudflare Connection Architecture',
      `- **Same-Origin Cloudflare Worker:** Koi external Render bridge nahi — static UI aur \`/api/*\` ek hi Cloudflare domain par.`,
      `- **SmartStream WebSocket V2:** Browser WebSocket custom headers nahi bhej sakta, isliye \`TradingHubDO\` Durable Object outbound \`Upgrade: websocket\` handshake karta hai exact headers (\`Authorization\`, \`x-api-key\`, \`x-client-code\`, \`x-feed-token\`) ke saath.`,
      `- **Connection State:** ${state?.connected ? `Connected (${state.clientCode}) · WS: ${state.wsStatus}` : 'Abhi disconnected — Setup panel se Angel One credentials ke saath Connect karein.'}`,
      `- **Market Phase:** ${state?.marketPhase?.label || getNseMarketPhase().label}`,
    ].join('\n');
  }

  if (/trade|live|limit|10|arm|nifty|banknifty|buy/.test(q)) {
    return [
      '### Live Trading Guardrails Status',
      `- **Master Switch:** ${cfg?.armed ? '**ARMED (ON)**' : 'DISARMED (OFF — safe mode)'}`,
      `- **Auto-Execute:** ${cfg?.autoExecute ? 'ON' : 'OFF (manual 1-click only)'}`,
      `- **Daily Trades Used:** **${daily?.tradeCount ?? 0} / 10** (hard server-side cap)`,
      `- **Priority:** ${cfg?.focusMode || 'NIFTY_FIRST'} (BUY CE / BUY PE only)`,
      `- **Today Realized P&L:** ₹${Math.round(daily?.realizedPnl ?? 0)}`,
    ].join('\n');
  }

  if (!state?.connected || !l1?.gate?.ok) {
    return [
      '### REAL DATA REQUIRED',
      `Live data abhi available nahi hai (${l1?.gate?.reasons?.join(', ') || 'Angel One session disconnected'}).`,
      '- Koi bhi synthetic ya fake numbers generate nahi kiye jaate.',
      '- Setup me apna API Key, Client Code, PIN aur TOTP daal kar **Live Connect** karein.',
    ].join('\n');
  }

  if (/momentum|score|composite/.test(q) && mom?.ok) {
    return [
      `### ${k} · Momentum ${mom.score}/100 (${mom.label})`,
      '| Component | Score |',
      '|---|---|',
      `| GEX Bias | ${mom.parts.gex.v} |`,
      `| Delta Flow | ${mom.parts.flow.v} |`,
      `| Gamma Squeeze | ${mom.parts.squeeze.v} |`,
      `| Vanna | ${mom.parts.vanna.v} |`,
      `| IV Skew | ${mom.parts.skew.v} |`,
    ].join('\n');
  }

  if (/gex|gamma|flip|wall|dex|vex|chex|exposure|pain/.test(q) && exp?.ok) {
    return [
      `### ${k} · Exposure Stack (Real Units)`,
      `- **Net GEX:** ${(exp.netGex / 1e7).toFixed(2)} Cr / 1% move (${exp.regime})`,
      `- **Net DEX:** ${(exp.netDex / 1e7).toFixed(2)} Cr / 1% move (${exp.dexBias})`,
      `- **Net VEX:** ${(exp.netVex / 1e7).toFixed(3)} Cr / 1% IV · **Net CHEX:** ${(exp.netChex / 1e7).toFixed(3)} Cr / day`,
      `- **Zero-Gamma Flip:** ${exp.flip ?? '—'} · **Call Wall:** ${exp.callWall ?? '—'} · **Put Wall:** ${exp.putWall ?? '—'} · **Max Pain:** ${exp.maxPain ?? '—'}`,
      `- **Implied Forward (Parity):** ${exp.forward.toFixed(2)} vs Spot ${exp.spot.toFixed(2)}`,
    ].join('\n');
  }

  if (/ai|learn|skill|weight|cv/.test(q) && aiModel) {
    let topIdx = 0;
    for (let i = 1; i < aiModel.weights.length; i++) {
      if (Math.abs(aiModel.weights[i]) > Math.abs(aiModel.weights[topIdx])) topIdx = i;
    }
    const wr = aiModel.totalSamples > 0 ? ((aiModel.wins / aiModel.totalSamples) * 100).toFixed(1) : '—';
    const expR = aiModel.totalSamples > 0 ? (aiModel.sumR / aiModel.totalSamples).toFixed(2) : '—';
    return [
      '### Self-Learning AI Engine',
      `- **Total Samples:** ${aiModel.totalSamples} (Trades: ${aiModel.tradeSamples}, Live Market 15m: ${aiModel.marketSamples})`,
      `- **Win Rate / Expectancy:** ${wr}% · ${expR}R`,
      `- **Walk-Forward CV:** ${aiModel.cvReady ? `VALIDATED (${aiModel.cvPosFolds}/${aiModel.cvFolds})` : `Gated (${aiModel.cvPosFolds}/${aiModel.cvFolds})`}`,
      `- **Strongest Feature:** ${AI_FEATURE_LABELS[topIdx]} (${aiModel.weights[topIdx].toFixed(3)})`,
    ].join('\n');
  }

  const firing = strats.filter((s: any) => s.state === 'FIRE');
  return [
    `### ${k} Live Summary (${getIstParts().hms} IST)`,
    `- **Spot / Fut:** ${l1.spot?.toFixed(2) ?? '—'} / ${l1.px?.toFixed(2) ?? '—'} · **VWAP:** ${l1.vwap?.toFixed(2) ?? '—'} · **Regime:** ${l1.regime} · **SuperTrend:** ${l1.superTrend?.direction ?? '—'}`,
    `- **RSI(14):** ${l1.rsi?.toFixed(1) ?? '—'} · **PCR:** ${l1.pcr?.toFixed(2) ?? '—'} · **OI Buildup:** ${l1.buildup}`,
    exp?.ok ? `- **GEX:** ${(exp.netGex / 1e7).toFixed(2)} Cr · **Flip:** ${exp.flip ?? '—'} · **Walls:** ${exp.putWall ?? '—'} / ${exp.callWall ?? '—'}` : '',
    mom?.ok ? `- **Momentum:** ${mom.score}/100 (${mom.label})` : '',
    firing.length
      ? `- **Firing Playbooks:** ${firing.map((s: any) => `${s.name} (${s.side} @ ${s.score})`).join(', ')}`
      : `- **Consensus:** ${cons?.side ? `${cons.side} (agree ${Math.round(cons.agree)}%)` : cons?.why?.join(' · ') || 'No setup'}`,
  ]
    .filter(Boolean)
    .join('\n');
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
        const stateResp = await stub.fetch(new Request('https://do.internal/api/desk/state'));
        const state = (await stateResp.json()) as any;
        const answer = buildQuantAnswer(body.question || '', state);
        return Response.json({ ok: true, answer, at: Date.now() });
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
