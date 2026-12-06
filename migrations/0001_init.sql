-- GAMMA GRID PRO — Cloudflare D1 Schema (Real Market Data, Live Trading & Self-Learning AI)

CREATE TABLE IF NOT EXISTS daily_trade_counters (
  ist_date TEXT PRIMARY KEY,
  trade_count INTEGER NOT NULL DEFAULT 0,
  realized_pnl REAL NOT NULL DEFAULT 0,
  wins INTEGER NOT NULL DEFAULT 0,
  losses INTEGER NOT NULL DEFAULT 0,
  armed INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS live_orders (
  id TEXT PRIMARY KEY,
  ist_date TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  underlying TEXT NOT NULL,           -- NIFTY | BANKNIFTY
  tradingsymbol TEXT NOT NULL,
  symboltoken TEXT NOT NULL,
  side TEXT NOT NULL,                 -- BUY_CE | BUY_PE
  transaction_type TEXT NOT NULL,     -- BUY | SELL
  quantity INTEGER NOT NULL,
  lots INTEGER NOT NULL,
  lot_size INTEGER NOT NULL,
  order_type TEXT NOT NULL,           -- LIMIT | MARKET
  product_type TEXT NOT NULL,         -- INTRADAY | CARRYFORWARD
  trigger_source TEXT NOT NULL,       -- AUTO_ARMED | MANUAL_CLICK | SL_EXIT | TARGET_EXIT | EOD_SQUAREOFF | KILL_SWITCH
  strategy TEXT NOT NULL,
  requested_price REAL NOT NULL,
  fill_price REAL,
  sl_price REAL,
  t1_price REAL,
  t2_price REAL,
  trailing_sl REAL,
  broker_order_id TEXT,
  unique_order_id TEXT,
  broker_status TEXT NOT NULL,        -- PENDING | OPEN | COMPLETE | REJECTED | CANCELLED | FAILED
  rejection_reason TEXT,
  status TEXT NOT NULL,               -- ACTIVE | T1 | TARGET | SL | EXIT | REJECTED | CANCELLED
  exit_price REAL,
  exit_order_id TEXT,
  pnl REAL,
  r_multiple REAL,
  score INTEGER,
  ai_prob REAL,
  state_vec_json TEXT,
  reasons_json TEXT
);

CREATE INDEX IF NOT EXISTS idx_live_orders_date ON live_orders(ist_date, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_live_orders_status ON live_orders(status, underlying);

CREATE TABLE IF NOT EXISTS market_observations (
  id TEXT PRIMARY KEY,
  ist_date TEXT NOT NULL,
  observed_at INTEGER NOT NULL,
  underlying TEXT NOT NULL,
  spot REAL NOT NULL,
  futures REAL NOT NULL,
  atm_strike INTEGER NOT NULL,
  ce_ltp REAL,
  pe_ltp REAL,
  net_gex_cr REAL NOT NULL,
  net_dex_cr REAL NOT NULL,
  gamma_flip REAL,
  momentum_score REAL NOT NULL,
  regime TEXT NOT NULL,
  candidate_side TEXT NOT NULL,       -- BUY_CE | BUY_PE
  state_vec_json TEXT NOT NULL,
  horizon_min INTEGER NOT NULL DEFAULT 15,
  evaluated INTEGER NOT NULL DEFAULT 0,
  spot_after REAL,
  option_return_r REAL,
  label_win INTEGER,
  evaluated_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_obs_pending ON market_observations(evaluated, observed_at);
CREATE INDEX IF NOT EXISTS idx_obs_date ON market_observations(ist_date, underlying);

CREATE TABLE IF NOT EXISTS ai_model_state (
  model_id TEXT PRIMARY KEY,
  version INTEGER NOT NULL,
  weights_json TEXT NOT NULL,
  bias REAL NOT NULL,
  strategy_stats_json TEXT NOT NULL,
  total_samples INTEGER NOT NULL DEFAULT 0,
  trade_samples INTEGER NOT NULL DEFAULT 0,
  market_samples INTEGER NOT NULL DEFAULT 0,
  wins INTEGER NOT NULL DEFAULT 0,
  losses INTEGER NOT NULL DEFAULT 0,
  sum_r REAL NOT NULL DEFAULT 0,
  consec_loss INTEGER NOT NULL DEFAULT 0,
  epsilon REAL NOT NULL DEFAULT 0.15,
  lr REAL NOT NULL DEFAULT 0.06,
  cv_ready INTEGER NOT NULL DEFAULT 0,
  cv_folds INTEGER NOT NULL DEFAULT 0,
  cv_pos_folds INTEGER NOT NULL DEFAULT 0,
  cv_summary_json TEXT,
  curve_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS daily_lessons (
  id TEXT PRIMARY KEY,
  ist_date TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  underlying TEXT NOT NULL,
  source TEXT NOT NULL,               -- LIVE_MARKET | TRADE_OUTCOME | EOD_REVIEW
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  win_rate REAL,
  expectancy_r REAL,
  sample_count INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_lessons_created ON daily_lessons(created_at DESC);

CREATE TABLE IF NOT EXISTS chain_snapshots (
  id TEXT PRIMARY KEY,
  ist_date TEXT NOT NULL,
  captured_at INTEGER NOT NULL,
  underlying TEXT NOT NULL,
  spot REAL NOT NULL,
  futures REAL,
  contracts INTEGER NOT NULL,
  coverage REAL NOT NULL,
  net_gex_cr REAL NOT NULL,
  net_dex_cr REAL NOT NULL,
  gamma_flip REAL,
  call_wall INTEGER,
  put_wall INTEGER,
  max_pain INTEGER,
  momentum_score REAL,
  regime TEXT NOT NULL,
  payload_json TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_snaps_date ON chain_snapshots(ist_date, underlying, captured_at DESC);

CREATE TABLE IF NOT EXISTS alert_dispatch_log (
  id TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL,
  rule TEXT NOT NULL,
  underlying TEXT,
  message TEXT NOT NULL,
  telegram_status TEXT NOT NULL,
  push_status TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS scrip_master_cache (
  cache_key TEXT PRIMARY KEY,
  ist_date TEXT NOT NULL,
  fetched_at INTEGER NOT NULL,
  instrument_count INTEGER NOT NULL,
  payload_json TEXT NOT NULL
);
