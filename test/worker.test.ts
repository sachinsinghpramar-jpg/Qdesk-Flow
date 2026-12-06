import { env, SELF } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { HARD_DAILY_TRADE_CAP } from '../src/durable/TradingHubDO';

describe('Cloudflare Worker + Durable Object + D1 Live Guardrails', () => {
  it('serves /api/health with DISARMED default and market phase', async () => {
    const resp = await SELF.fetch('https://example.com/api/health');
    expect(resp.status).toBe(200);
    const json = (await resp.json()) as any;
    expect(json.ok).toBe(true);
    expect(json.connected).toBe(false);
    expect(json.armed).toBe(false);
  });

  it('rejects incomplete Angel One login without returning fake session data', async () => {
    const resp = await SELF.fetch('https://example.com/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clientCode: 'S59676213' }),
    });
    expect(resp.status).toBe(400);
    const json = (await resp.json()) as any;
    expect(json.ok).toBe(false);
  });

  it('blocks arming and live trade placement when unauthenticated/disarmed', async () => {
    const armResp = await SELF.fetch('https://example.com/api/trade/arm', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ armed: true }),
    });
    expect(armResp.status).toBe(400);

    const placeResp = await SELF.fetch('https://example.com/api/trade/place', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ symbol: 'NIFTY', side: 'BUY_CE' }),
    });
    expect(placeResp.status).toBe(401);
  });

  it('enforces hard daily cap <= 10 trades/day in server config', async () => {
    const resp = await SELF.fetch('https://example.com/api/trade/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ maxTradesPerDay: 99, focusMode: 'NIFTY_FIRST' }),
    });
    expect(resp.status).toBe(200);
    const json = (await resp.json()) as any;
    expect(json.cfg.maxTradesPerDay).toBe(HARD_DAILY_TRADE_CAP);
    expect(json.cfg.focusMode).toBe('NIFTY_FIRST');
  });

  it('exposes real D1-backed MCP tools and AI status', async () => {
    const toolsResp = await SELF.fetch('https://example.com/api/mcp/tools');
    expect(toolsResp.status).toBe(200);
    const toolsJson = (await toolsResp.json()) as any;
    expect(toolsJson.tools.length).toBe(10);

    const callResp = await SELF.fetch('https://example.com/api/mcp/call', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'get_trading_status', arguments: {} }),
    });
    expect(callResp.status).toBe(200);
    const callJson = (await callResp.json()) as any;
    expect(callJson.result.hardCap).toBe(10);
    expect(callJson.result.armed).toBe(false);

    // Verify D1 schema tables exist cleanly
    const d1Check = await env.DB.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('daily_trade_counters','live_orders','market_observations','ai_model_state')"
    ).all();
    expect(d1Check.results.length).toBe(4);
  });
});
