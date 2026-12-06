# Architecture & Indian NSE F&O Quant Audit

## 1. Fixes Over Legacy Single-File Web Page

### Connection & Infrastructure Fixes
1. **External Proxy Removed:** Replaced external `gamma-grid-bridge.onrender.com` calls with same-origin Worker routes (`/api/*`, `/api/ws`), removing cold-start timeouts and browser CORS errors.
2. **SmartStream WebSocket V2 Authentication:** Browser `WebSocket` cannot attach custom HTTP headers. `TradingHubDO` initiates the upstream `fetch('https://smartapisocket.angelone.in/smart-stream', { headers: { Upgrade: 'websocket', Authorization, 'x-api-key', 'x-client-code', 'x-feed-token' } })` and broadcasts parsed ticks to browser WebSockets via `WebSocketPair`.
3. **Angel One Field Corrections:** Fixed `totBuyQuan` and `totSellQuan` mapping in REST `FULL` mode responses (previously read wrong keys `totBuyQty`/`totSellQty`).
4. **Memory-Safe Streaming ScripMaster:** `OpenAPIScripMaster.json` (~40 MB) is streamed incrementally using `TextDecoderStream` / byte chunk scanner inside [src/angel/master.ts](src/angel/master.ts), keeping Worker heap well within Cloudflare's 128 MB memory limit.

### Quantitative & Trading Logic Fixes
1. **No Lot Double-Counting in Exposure:** Angel One API already delivers `opnInterest` in absolute quantity/units. Legacy code multiplied by `lot` (`65` for NIFTY, `30` for BANKNIFTY) again, inflating GEX/DEX/VEX/CHEX by 30x–65x, and mutated `< 3000` OI values. Corrected in [src/quant/exposure.ts](src/quant/exposure.ts).
2. **Weekly Synthetic Forward via Put-Call Parity:** Weekly NIFTY/BANKNIFTY options have no weekly futures contract. Legacy pricing fed monthly futures directly into weekly IV/Greeks, skewing deep ITM/OTM values. [src/quant/bsm.ts](src/quant/bsm.ts) solves implied forward `F = K + exp(r*T) * (C - P)` across near-ATM pairs (`r = 0.065`) and eliminates risk-free rate double-counting in `d1`.
3. **Corrected Dealer Gamma Sign & Zero-Gamma Flip:**
   - In `flow` mode, aggressive net buying (`doi > 0` with positive order-book aggression) implies customers are long options and market makers are net short gamma (`-1`), while aggressive writing yields net long dealer gamma (`+1`).
   - Zero-Gamma Flip (`solveZeroGammaFlip`) sweeps spot across `+/- span%` to find the interpolated spot price where `NetGEX(S)` crosses zero.
4. **Timezone-Independent IST Session Calendar:** [src/quant/time.ts](src/quant/time.ts) computes exact IST calendar timestamps regardless of edge isolate/browser timezone (`09:15–15:30` market open, `09:20–15:05` entry window, `15:15` intraday square-off).

---

## 2. SmartStream V2 Binary Packet Offsets ([src/angel/binary.ts](src/angel/binary.ts))

- Byte `0`: Subscription mode (`1` = LTP, `2` = QUOTE, `3` = SNAP_QUOTE)
- Byte `1`: Exchange type (`13` uses divisor `1e7`, equities/NFO use `100`)
- Bytes `2..26`: Null-terminated token string
- Bytes `35..43`: `int64 LE` Exchange timestamp (ms)
- Bytes `43..51`: `int64 LE` LTP (`price / divisor`)
- Bytes `59..123`: ATP (`59`), Volume (`67`), TBQ (`75`, `float64 LE`), TSQ (`83`, `float64 LE`), Open (`91`), High (`99`), Low (`107`), Close (`115`)
- Bytes `131..139`: `int64 LE` Open Interest (units)
- Bytes `147..347`: Best-5 Buy/Sell depth (`10 x 20` bytes: `int16 flag`, `int64 qty`, `int64 price / divisor`, `int16 orders`)

---

## 3. 10 Directional Option-Buying Playbooks ([src/quant/strategies.ts](src/quant/strategies.ts))

1. `FLIP_REVERT` — Gamma Flip Reversion (`BUY_CE` below flip in positive gamma + RSI < 45)
2. `NEG_BREAK` — Negative γ ORB Breakout (`BUY_CE`/`BUY_PE` with 15m ORB breakout + trend regime)
3. `WALL_FADE` — Call Wall Rejection (`BUY_PE` near call wall rejection)
4. `PUT_BOUNCE` — Put Wall Support Bounce (`BUY_CE` off put wall hold)
5. `PIN_PLAY` — Max Pain Pin Drift (Fixed: directionally buys CE or PE *toward* max pain on expiry day)
6. `DEX_FLOW` — DEX Flow Momentum
7. `VANNA_SQUEEZE` — Vanna Squeeze
8. `CHARM_DRIFT` — Charm Drift (`DTE < 1.5`)
9. `MOM_SURGE` — Momentum Surge
10. `SKEW_REVERSAL` — IV Skew Exhaustion

All live trades enforce `BUY_CE` / `BUY_PE` entries only, `NIFTY_FIRST` priority (switchable to `NIFTY_ONLY` or `BANKNIFTY_ONLY`), `0.05` NSE tick-size rounding, RMS margin verification, max 10 entries/day (`HARD_DAILY_TRADE_CAP`), SL -> T1 Breakeven + Trailing SL -> T2, and mandatory `15:15 IST` square-off for intraday products.

---

## 4. Self-Learning Daily AI & Storage ([src/quant/learning.ts](src/quant/learning.ts), [migrations/0001_init.sql](migrations/0001_init.sql))

- **16 Normalized Features:** Regime alignment, SuperTrend, Negative Gamma, Flip align, Wall clearance, PCR bias, Breadth, RSI zone, VWAP distance, OI build-up, DEX flow, Composite momentum, Squeeze, IV skew, Session window, and Conviction.
- **Two Real Learning Streams (No Simulation):**
  1. Every 5 minutes during live market hours, `TradingHubDO` saves real market snapshots into D1 `market_observations`, then evaluates actual 15-minute forward index returns (adjusted for option spread/theta hurdle `0.08%`).
  2. Closed live trades feed actual realized R-multiples directly from `live_orders`.
- **Walk-Forward Gate:** Out-of-sample confidence boost activates only after `runPurgedWalkForwardCv` validates >= 60% positive purged & embargoed OOS folds.

---

## 5. Read-Only MCP Tools ([src/mcp/server.ts](src/mcp/server.ts))

Exposed via `GET /api/mcp/tools` and `POST /api/mcp/call`:
`get_walls`, `get_gex_profile`, `get_momentum`, `get_exposure`, `get_unusual`, `get_oi_delta`, `get_strategies`, `get_trading_status`, `get_ai_skill`, `get_history`.
