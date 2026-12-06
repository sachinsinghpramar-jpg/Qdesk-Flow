# Qdesk Flow V2 · GAMMA GRID PRO (Cloudflare Workers Edition)

- **Live V2 Worker:** `qdesk-flow` (`qdesk-flow-db` on Cloudflare D1)
- **Preserved V1 Snapshot:** `gamma-grid-pro` (`gamma-grid-db`, Git tag `v1-gamma-grid-pro`)

**Production Indian F&O Options Analytics, Self-Learning AI, and Guardrailed Live Trading Platform** running natively on **Cloudflare Workers + Static Assets + Durable Objects (SQLite) + Cloudflare D1**, connected directly to **Angel One SmartAPI & SmartStream WebSocket V2**.

- **Zero Fake Data:** All simulated/synthetic feed logic (`SIM`, `synthDay`, `SYN-*` tokens) has been completely removed. When NSE is closed, only last real broker closing quotes and historical candles (`CLOSED SNAPSHOT`) are shown.
- **Same-Origin Architecture:** No external Render bridge, no browser CORS blocks, and full server-side SmartStream V2 WebSocket header authentication inside a stateful Cloudflare Durable Object (`TradingHubDO`).
- **Live Trade Guardrails:**
  - **Explicit Master Arm Switch (`armed: false` by default):** Live trading runs **only when explicitly armed** by the user, plus an instant **Emergency Kill Switch** (`Disarm + Optional Square-Off`).
  - **Hard 10 Trades/Day Limit:** Enforced server-side inside Durable Object & Cloudflare D1 (`HARD_DAILY_TRADE_CAP = 10` on `daily_trade_counters`), while always allowing exit `SELL` orders.
  - **BUY CE / BUY PE Only (NIFTY First):** Entries strictly buy liquid Index Options (`NIFTY_FIRST`, `NIFTY_ONLY`, or `BANKNIFTY_ONLY`) after liquidity, bid-ask spread, delta band, wall-clearance, indicator confluence, RMS margin, and NSE `0.05` tick-size validation.

---

## Key Architecture & Modules

| Module | Path | Purpose |
|---|---|---|
| Cloudflare Entrypoint & Copilot | [src/index.ts](src/index.ts) | Routes `/api/*`, `/api/mcp/*`, `/api/ai/ask`, scheduled 5-min cron, and static asset fallback |
| Stateful Trading Hub | [src/durable/TradingHubDO.ts](src/durable/TradingHubDO.ts) | Angel One session, SmartStream outbound WS proxy, live order lifecycle, SL/T1/T2/15:15 square-off, auto D1 schema bootstrap |
| Angel One REST & TOTP | [src/angel/client.ts](src/angel/client.ts) | SmartAPI REST client (`totBuyQuan`/`totSellQuan`), WebCrypto HMAC-SHA1 TOTP, auto JWT refresh |
| SmartStream Binary Parser | [src/angel/binary.ts](src/angel/binary.ts) | Mode 1 (LTP), Mode 2 (QUOTE), and Mode 3 (SNAP_QUOTE: OI + 5-level depth) little-endian parser |
| Streaming ScripMaster | [src/angel/master.ts](src/angel/master.ts) | Chunked `ReadableStream` parser keeping `OpenAPIScripMaster.json` under Worker 128 MB RAM limit |
| Generalized BSM & Parity | [src/quant/bsm.ts](src/quant/bsm.ts) | Weekly synthetic forward via Put-Call Parity `F = K + e^(rT)(C - P)`, `r = 0.065`, exact Greeks & IV |
| GEX / DEX / VEX / CHEX | [src/quant/exposure.ts](src/quant/exposure.ts) | Unit-accurate exposure in ₹ Cr (without lot double-count), flow-based dealer sign, interpolated Zero-Gamma Flip |
| Indicators & Session Time | [src/quant/indicators.ts](src/quant/indicators.ts), [src/quant/time.ts](src/quant/time.ts) | Timezone-independent IST clock, session-reset VWAP, Wilder RSI/ATR, ORB, SuperTrend(10,3), `0.05` tick rounding |
| Strategy & Option Buy Engine | [src/quant/strategies.ts](src/quant/strategies.ts), [src/quant/deskEngine.ts](src/quant/deskEngine.ts) | 10 playbooks, consensus voting, strike/liquidity/spread selection, risk-based lot sizing |
| Self-Learning Daily AI | [src/quant/learning.ts](src/quant/learning.ts) | 16-feature online logistic L2 model, 15m live market forward learning, Purged Walk-Forward CV, daily D1 lessons |
| Read-Only MCP Tools | [src/mcp/server.ts](src/mcp/server.ts) | 10 MCP tools exposing live levels, GEX profile, AI skill state, and D1 history |
| UI (15 Tabs) | [index.html](index.html), [src/client/app.ts](src/client/app.ts), [src/client/charts.ts](src/client/charts.ts) | `Live Trade`, `Desk`, `Momentum`, `Exposure`, `Surface`, `Strategies`, `Chain`, `Screener`, `History`, `Backtest`, `AI Learning`, `AI Copilot`, `Alerts`, `MCP`, `Ops & Health` |

---

## Quick Start (Local Development)

Requires **Node.js `>= 22.18`** (uses `cf` CLI + `workerd` + Vitest).

```bash
npm install
npm run typecheck
npm test
npm run build
npm run dev
```

On Windows PowerShell where script execution policy blocks `.ps1` wrappers, use `.cmd`:

```powershell
npm.cmd run typecheck
npm.cmd test
npm.cmd run build
npm.cmd run dev
```

Open the local URL printed by `cf dev` (typically `http://localhost:5173`), click **⚙ Angel Connect**, and authenticate with your SmartAPI API Key, Client Code, MPIN, and TOTP secret or 6-digit code.

---

## Deployment & Docs

- Architecture & mathematical audit notes: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)
- Cloudflare Workers + D1 + GitHub Actions deployment guide: [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md)
- Automated CI/CD workflow: [.github/workflows/deploy.yml](.github/workflows/deploy.yml)
