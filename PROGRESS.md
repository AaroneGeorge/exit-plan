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
- 2026-12-11 19:40: B1, B2, D1 done. Headline page (paste a wallet: paid / shown / real exit / gap, stop test, slice
  ladder, LP status, sell link, "Check this bag" dry-run with Download plan.json), agent page (live tick summary when
  the agent publishes, replay chart with the LP removal, rule fired +13 s, -20% stop never reached, first "not priced"
  decision and its 11 repeats, timeline), receipt page (SHA-256 of canonical JSON recomputed in the browser). One API
  (`src/web/api.ts`) for both hosts: `npm run dev` (Node) and the Cloudflare Worker (`worker/`).
- 2026-12-11 19:40: live at https://exit-plan.exitplan.workers.dev (free plan). Key is a Worker secret. One Durable
  Object holds the hard daily cap (3,000 CoinGecko calls, 2,400 for visitors; worst case reserved before a request and
  refunded after), per-IP limits (hashed IP), the Jupiter queue (2.2 s spacing, refuse past 45 s) and the cache; cron
  every 20 min refreshes the two example wallets. Measured on the live Worker: lookup 2.7 s, quote 0.9 s, bag details
  8.8 s (slice quotes are paced), check 1.2-5.6 s; CPU 6-38 ms for a check, over the free plan's nominal 10 ms but all
  completed. The 5th check in 10 min from one IP got 429 as designed.
- 2026-12-11 19:40: findings: every keyless Solana RPC refuses Cloudflare (mainnet-beta 403, publicnode 429, drpc 400,
  leorpc 429), so the page's dry-run reads the balance from CoinGecko wallet balances and labels it; the CLI keeps RPC.
  Jupiter /order and /build work from a Worker. Jupiter's `swap?sell=<mint>&buy=<USDC>` link prefills the pair.
- 2026-12-11 19:40: key check extended: also scans the built page, the Worker bundle and `.wrangler`, fails if the
  page mentions the CoinGecko API host or key header, ignores `CG_KEY="$(...)"` lookups; runs as a test with a planted
  fake key. 60 tests pass. Agent can publish ticks to the site (`EXITPLAN_PUBLISH_URL`, `EXITPLAN_PUSH_TOKEN`); the
  site stores a receipt only under its own hash. Not started as a long-running job.
- 2026-12-11 19:40: CoinGecko calls used by this work: about 45 today (site tests 17 on the Worker, local tests and two
  published dry-run ticks the rest).
- 2026-12-11 20:15: review fixes, redeployed. Safety: a step that does not finish (SENT, EXPIRED, FAILED, REFUSED, or an
  executor error) pauses the plan in the running process, not only after a restart; a live step whose last line is
  PLANNED pauses on restart; executors run `preflight` (oldest input over 90 s at sending time, or a rebuilt route
  below the receipt's minimum, refuses). Abuse: IPv6 visitors keyed by /64, quotes 15 per 10 min, site-wide 300
  CoinGecko calls per 10 min, true worst-case reservations (wallet 12, bag 6, check 9) refunded to the day and window
  they came from, bag cache keyed by the shown value, pushes capped at 50 receipts and 1 MB, IP hash is an HMAC keyed
  by the Worker secret IP_HASH_KEY. CPU: the cron refreshes one example per run (alternating); a check reuses the
  wallet lookup's balances when under 60 s old (live: 2 CoinGecko calls instead of 3). Cloudflare invocation logs and
  traces off, query strings redacted (checked on the deployed settings). Key check also scans every commit in git
  history; pre-commit hook tracked in `.githooks/` (`npm ci` switches it on); `.npmrc` engine-strict for Node 22.18.
- 2026-12-11 20:15: README "what ran where" now lists only recorded runs: dry-run LINDY 14:06 UTC (gap alert 85.98%,
  receipt 18f11550, local) and MER 14:36 UTC (gap alert 38.42%, receipt 0ed5e803, on the site); LP pull and crowd exit
  evaluated 4 times, not fired. The 15% MER figure is dated (spike run, 10:11-10:25 UTC). Replay reserve note now says
  token amounts unchanged, USD value at 11 Dec prices (replay receipt hashes changed; first LP-pull receipt c0cfad41).
  77 tests pass. CoinGecko calls today by this work: about 60.
- 2026-12-15 20:15 UTC: devnet executor (`src/engine/devnet.ts`, `--devnet` on dry-run/run, `npm run devnet`): after the
  pre-send check it sends one Solana devnet transaction with an SPL Memo (step id, receipt hash, sell amount, USDC
  minimum) and records the step as DEVNET; refuses unless the RPC genesis hash is devnet's and the wallet can pay fees.
  No swap, no mainnet sending. Wallet secret from EXITPLAN_DEVNET_KEY via bin/devnet-env.sh; check-no-key.sh now
  also scans for that secret. Example plan examples/devnet-demo-plan.json fired on live data (exit gap 22.23%, receipt
  eaaaa8f7) and was refused for an unfunded wallet; the RPC airdrop on api.devnet.solana.com is closed (410), so the
  hot wallet needs devnet SOL from faucet.solana.com before a real devnet signature exists. 84 tests pass. CoinGecko
  calls by this work: 1.
- 2026-12-16 01:42 IST: devnet run recorded: tx 4c2HPKGc1pgFj6cNKT3LwfzcXXCmLSGZpbEdMBJhfq56wrbAnMrp9MQo4pvE7hofhUrYzkLnKEviFBbFPnxJwZG6 (slot 533458028), receipt cc12a5ef…, memo verified with getTransaction. Wallet funded with 0.05 devnet SOL from a test wallet (RPC airdrop is closed).
