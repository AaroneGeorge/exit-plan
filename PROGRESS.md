# Progress log (times IST)

- 2026-12-11 16:05: engine half (A1-A4) started from spec v2 (`../research/05-spec-v2.md`).
- 2026-12-11 16:14: NEURABRAIN backfill fetched (11 CoinGecko calls): pool now, 1 liquidity event, 11 minute candles,
  2,274 trades (7-day lookback, cursor ended). Raw bodies in `replay-raw/neurabrain/` (git-ignored). Finding: pool opened
  2026-12-10 09:40:02Z, traded for 10 minutes (price 0.0000118 -> 0.0000323), the only liquidity event is a $38,130
  `remove` at 09:50:47Z, in the same second as the last trade. No trade since, so the price never moved again.
- 2026-12-11 16:18: A1 (types, envelope fetcher, zod schemas, call counter) and A2 (three triggers, presets, plan
  schema, sentence print-back) done; 23 unit tests on the spike samples pass. Finding: `locked_liquidity_percentage` is
  100.0 on FUNNY (burned LP), QEPE and LINDY (both have LP events), so it cannot confirm "LP burned".
- 2026-12-11 18:57: A3 done: tick loop (fetch -> fail-closed gate -> triggers -> slice sizing on /build -> receipt
  hashed before execution -> dry-run/paper executor), JSONL step ledger and tick log, rule state rebuilt from the
  ledger, lock per plan, CLI (`check-plan`, `make-plan`, `dry-run`, `run`, `replay`, `summary`). Live dry-run on the
  example wallet GELC1 (LINDY, DAMM v2): gate passes (CoinGecko vs Jupiter 5.1-5.9%), gap alert fires at 85.5%.
  Ladder checked live with a stage-1 style rule (`exit_gap` 2%, 20% of the bag, floor 25%): 100% and 50% fail, 25% passes.
  Finding: `unique_traders` can be null in pool counts (seen in LINDY's pool list); schema and rule handle it.
- 2026-12-11 18:57: A4 done: fixture `fixtures/neurabrain-2026-12-10.json` (12 KB, attribution, raw-body hashes);
  `npm run replay` (keyless): lp-pull fires at 09:51:00Z, 13 s after the removal block, at 51.04% of the reserve; the
  sale is "not priced" (no quote recorded); a -20% price stop never triggers (no trade after the removal).
- 2026-12-11 19:00: bug fixed: the age gate measured inputs against the tick start, so a quote fetched over 5 s later
  (Jupiter pacing) read as "from the future". Ages and decisions now use the moment after the last fetch; test added.
- 2026-12-11 19:00: thresholds from 2.7 h of recorder data (`npm run thresholds`, `config/thresholds.json`): price
  tolerance THUS 10%, INSCRIBOOR 11%, QWANTA 12%, QEPE 8.5% (p95 of the 2%-of-reserve quote difference + 2, floor 5);
  demo lp_removed threshold 5% (THUS removals of 5.88%, 5.64%, 5.05% of reserve on 10-11 Dec; reserve approximated
  for events older than the recorder). Re-run on Sunday night and Monday before arming.
- 2026-12-11 19:00: CoinGecko calls used by this work: 27 (backfill 11, dry-runs and pool lookups 16).
