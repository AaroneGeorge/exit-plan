# Progress log (times IST)

- 2026-12-11 16:05: engine half (A1-A4) started from spec v2 (`../research/05-spec-v2.md`).
- 2026-12-11 16:14: NEURABRAIN backfill fetched (11 CoinGecko calls): pool now, 1 liquidity event, 11 minute candles,
  2,274 trades (7-day lookback, cursor ended). Raw bodies in `replay-raw/neurabrain/` (git-ignored). Finding: pool opened
  2026-12-10 09:40:02Z, traded for 10 minutes (price 0.0000118 -> 0.0000323), the only liquidity event is a $38,130
  `remove` at 09:50:47Z, in the same second as the last trade. No trade since, so the price never moved again.
- 2026-12-11 16:18: A1 (types, envelope fetcher, zod schemas, call counter) and A2 (three triggers, presets, plan
  schema, sentence print-back) done; 23 unit tests on the spike samples pass. Finding: `locked_liquidity_percentage` is
  100.0 on FUNNY (burned LP), QEPE and LINDY (both have LP events), so it cannot confirm "LP burned".
