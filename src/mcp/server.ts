/**
 * Real Server-Side MCP (Model Context Protocol) JSON-RPC & HTTP Tool Handler
 * Exposes 10 read-only tools backed by live Angel One + D1 + Durable Object state.
 */

export interface McpToolDef {
  name: string;
  description: string;
  defaultArgs: string;
}

export const MCP_TOOLS: McpToolDef[] = [
  { name: 'get_walls', description: 'Call/put OI walls, zero-gamma flip, and max pain', defaultArgs: '{"symbol":"NIFTY"}' },
  { name: 'get_gex_profile', description: 'Top strike-wise net GEX ladder (₹ Cr)', defaultArgs: '{"symbol":"NIFTY","limit":12}' },
  { name: 'get_momentum', description: 'Composite momentum + 6 components', defaultArgs: '{"symbol":"NIFTY"}' },
  { name: 'get_exposure', description: 'Net GEX / DEX / VEX / CHEX totals', defaultArgs: '{"symbol":"NIFTY"}' },
  { name: 'get_unusual', description: 'Unusual option volume vs rolling baseline', defaultArgs: '{"symbol":"NIFTY","ratio":2.0}' },
  { name: 'get_oi_delta', description: 'Session OI change per strike', defaultArgs: '{"symbol":"NIFTY"}' },
  { name: 'get_strategies', description: '10 playbook evaluation states', defaultArgs: '{"symbol":"NIFTY"}' },
  { name: 'get_trading_status', description: 'Live trading arm state & 10/day trade counter', defaultArgs: '{}' },
  { name: 'get_ai_skill', description: 'Self-learning AI weights, CV status, & daily lessons', defaultArgs: '{}' },
  { name: 'get_history', description: 'D1 stored chain snapshot timeline', defaultArgs: '{"symbol":"NIFTY","limit":10}' },
];

export interface McpContextProvider {
  getUnderlyingSnapshot(symbol: 'NIFTY' | 'BANKNIFTY'): Promise<{
    l1: any;
    exp: any;
    mom: any;
    strats: any[];
  } | null>;
  getTradingStatus(): Promise<unknown>;
  getAiStatus(): Promise<unknown>;
  getHistory(symbol: 'NIFTY' | 'BANKNIFTY', limit: number): Promise<unknown[]>;
}

export async function executeMcpTool(
  name: string,
  rawArgs: Record<string, unknown>,
  provider: McpContextProvider
): Promise<unknown> {
  const sym = String(rawArgs.symbol || 'NIFTY').toUpperCase() === 'BANKNIFTY' ? 'BANKNIFTY' : 'NIFTY';

  if (name === 'get_trading_status') {
    return provider.getTradingStatus();
  }
  if (name === 'get_ai_skill') {
    return provider.getAiStatus();
  }
  if (name === 'get_history') {
    const limit = Math.max(1, Math.min(50, Number(rawArgs.limit) || 10));
    const snaps = await provider.getHistory(sym, limit);
    return { symbol: sym, count: snaps.length, snapshots: snaps };
  }

  const snap = await provider.getUnderlyingSnapshot(sym);
  if (!snap) {
    return { error: 'NOT_CONNECTED', message: 'Connect Angel One session first to fetch live market data.' };
  }

  const { l1, exp, mom, strats } = snap;
  if (name === 'get_walls') {
    if (!exp?.ok) return { error: 'DATA_REQUIRED', reason: exp?.reason || 'Exposure unavailable' };
    return {
      symbol: sym,
      spot: exp.spot,
      forward: exp.forward,
      call_wall: exp.callWall,
      put_wall: exp.putWall,
      zero_gamma_flip: exp.flip,
      max_pain: exp.maxPain,
      net_gex_cr: +(exp.netGex / 1e7).toFixed(3),
      regime: exp.regime,
    };
  }

  if (name === 'get_gex_profile') {
    if (!exp?.ok) return { error: 'DATA_REQUIRED', reason: exp?.reason };
    const limit = Math.max(1, Math.min(30, Number(rawArgs.limit) || 12));
    return {
      symbol: sym,
      unit: '₹ Cr per 1% spot move',
      rows: exp.scored.slice(0, limit).map((r: any) => ({
        strike: r.k,
        net_gex_cr: +(r.gex / 1e7).toFixed(3),
        oi_call: r.oiC,
        oi_put: r.oiP,
        role: r.role,
        score: r.score,
      })),
    };
  }

  if (name === 'get_momentum') {
    if (!mom?.ok) return { error: 'DATA_REQUIRED' };
    return {
      symbol: sym,
      composite: mom.score,
      label: mom.label,
      components: {
        gex: mom.parts.gex.v,
        delta_flow: mom.parts.flow.v,
        gamma_squeeze: mom.parts.squeeze.v,
        vanna: mom.parts.vanna.v,
        iv_skew: mom.parts.skew.v,
      },
    };
  }

  if (name === 'get_exposure') {
    if (!exp?.ok) return { error: 'DATA_REQUIRED', reason: exp?.reason };
    return {
      symbol: sym,
      lot_size: exp.lot,
      dte: +exp.dte.toFixed(3),
      iv_median_pct: +(exp.ivMed * 100).toFixed(2),
      net_gex_cr: +(exp.netGex / 1e7).toFixed(3),
      net_dex_cr: +(exp.netDex / 1e7).toFixed(3),
      net_vex_cr: +(exp.netVex / 1e7).toFixed(4),
      net_chex_cr: +(exp.netChex / 1e7).toFixed(4),
      gamma_regime: exp.regime,
      dex_bias: exp.dexBias,
    };
  }

  if (name === 'get_unusual') {
    if (!exp?.ok) return { error: 'DATA_REQUIRED' };
    const ratio = Number(rawArgs.ratio) || 2.0;
    const out: Array<Record<string, unknown>> = [];
    for (const r of exp.rows) {
      for (const sd of ['ce', 'pe'] as const) {
        const l = r[sd];
        if (!l?.vol || !l?.volAvg) continue;
        const rt = l.vol / l.volAvg;
        if (rt >= ratio) {
          out.push({
            strike: r.k,
            side: sd.toUpperCase(),
            volume: l.vol,
            avg_volume: Math.round(l.volAvg),
            ratio: +rt.toFixed(2),
            doi: l.doi,
          });
        }
      }
    }
    out.sort((a, b) => Number(b.ratio) - Number(a.ratio));
    return { symbol: sym, count: out.length, contracts: out.slice(0, 15) };
  }

  if (name === 'get_oi_delta') {
    return {
      symbol: sym,
      total_call_doi: l1.ceD,
      total_put_doi: l1.peD,
      buildup: l1.buildup,
      rows: (l1.rows || []).map((r: any) => ({
        strike: r.k,
        call_doi: r.ce?.doi ?? 0,
        put_doi: r.pe?.doi ?? 0,
      })),
    };
  }

  if (name === 'get_strategies') {
    return {
      symbol: sym,
      firing: strats.filter((s) => s.state === 'FIRE').length,
      strategies: strats.map((s) => ({
        id: s.id,
        name: s.name,
        state: s.state,
        score: s.score,
        side: s.side,
      })),
    };
  }

  return { error: 'UNKNOWN_TOOL', tool: name };
}
