# Exit Plan: day-0 spike results

Run Fri 11 Dec 2026, 10:11-10:25 UTC, against spec `research/05-spec-v1.md` section 15.
CoinGecko: Analyst key, `https://pro-api.coingecko.com/api/v3`, header `x-cg-pro-api-key` only (loaded by
`bin/with-cg-key.sh` into the process environment; never in a URL, log or file). Jupiter: keyless `https://api.jup.ag/swap/v2`.
Calls used by the spike: **59 CoinGecko**, **10 Jupiter** (quotes only, no taker, nothing signed). Every call is listed
in `spike/raw/calls.log` (local only, git-ignored). Trimmed real responses: `spike/samples/` (bodies only, no headers).
Solana RPC: public `api.mainnet-beta.solana.com`, read-only (`getSignaturesForAddress`, `getAccountInfo`).

Timing over the spike (average per endpoint): liquidity_events 401 ms, pools/{pool} 529 ms, pools/multi 448 ms,
trades 663 ms (300 rows = 287-298 KB), token info 475 ms, top_holders 471 ms, megafilter 782 ms (20 pools = 39 KB),
wallet balances 1,714 ms, wallet pnl 708 ms (100 token_stats = 52 KB). Jupiter /order 217-590 ms. No 429s.

DEX ids (from `GET /onchain/networks/solana/dexes`): PumpSwap = `pumpswap`, Meteora DAMM v2 = `meteora-damm-v2`.

---

## SPIKE-1: liquidity events (PumpSwap, Meteora DAMM v2)

- Request: `GET /onchain/networks/solana/pools/{pool}/liquidity_events?per_page=50`, 18 pools (6 PumpSwap, 12 DAMM v2).
- Status: **200 on every pool**. Response `{data: [...], meta: {next_cursor}}`; `next_cursor` null on the last page.
- Fields returned (as documented): `block_number, block_timestamp, tx_hash, tx_from_address, kind (add|remove),
  base_token_address, base_token_amount, quote_token_address, quote_token_amount, base_token_price_in_usd,
  quote_token_price_in_usd, volume_in_usd`. Item `id` = `solana_<block>_<tx>_<ix>_<n>`, usable as a dedupe key.
  `volume_in_usd` comes as a string with ~70 digits after the point: parse as decimal, never `===` compare.
- Size: 39 B (empty) to 9.8 KB (11 events). Cache: `cache-control: max-age=0, private` (not cached at the edge).
- What the data shows:
  - **pump.fun-graduated PumpSwap pools have no events at all** (FUNNY, ERIC, RUMORS, SHRINCS, UEI, NETWORK: 0
    events, not even the migration deposit). Their LP is burned, so nobody can remove it. Hand-made PumpSwap pools do
    have events (QEPE/WBTC 3, CCC/BTC 3).
  - **DAMM v2 pools have real LP activity**: THUS/SOL 32 events from 6 LPs (newest 14 min old), INSCRIBOOR/WBTC 23
    from 6 LPs (newest 9 min old), QWANTA/SOL 11 from 3 LPs, LINDY 11.
  - A real large removal in history: **NEURABRAIN/SOL (DAMM v2, pool `4NbsTiEpzcKmcHBnSfrXiFZtuo39zRpHF2zAS2Amj9TP`)
    `remove` of $38,130 at 2026-12-10T09:50:47Z**, tx `2ubCY6ugRVxqN6mD7VhFnH8FowX8MsbhGEouZ1mqdjDXyHSRisfPPdwG9Hg8nwNa44C1zNQfReaADujCd23eDF6x`.
    That pool has had 0 trades in the 6 h since. It is the first backfill candidate if the recorder catches nothing (R3).
- Lateness (event block time to first appearance): not measurable in a one-off call; the recorder writes
  `seen_lag_s` for every new event (`recorder/data/events-*.jsonl`, `backlog:false` rows). Trades, from the same
  indexer, appear within 0-3 s (SPIKE-2).
- **Verdict: PASS.** The endpoint is live on our key, with the documented fields.
- **Spec decision:** `lp_removed` stays P0 (no `reserve_drop` swap needed). New constraint: on a pump.fun-graduated
  PumpSwap pool the rule can never fire, so the screen must say "LP is burned: no liquidity events possible", not
  "no removals". The recorded drain will most likely come from DAMM v2, so 3 of the 4 recorder pools are DAMM v2.

## SPIKE-2: freshness

- Request: three rounds 25 s apart on QEPE/WBTC (busy PumpSwap pool): `GET .../pools/{pool}/trades?per_page=5`,
  `GET .../pools/{pool}`, and the same moment RPC `getSignaturesForAddress(pool, limit 10)`.
- Result: newest CoinGecko trade vs. newest successful chain transaction on the pool: **lag 0 s, 0 s, 3 s** (trade
  ages at fetch 21 s, 11 s, 10 s, which is just the time since the last swap). `reserve_in_usd` stayed the same for
  26 s, then changed (49,243.13, then 49,342.04 on round 3).
- Cache headers: pool and pools/multi: `cache-control: max-age=30, public, must-revalidate, s-maxage=10`;
  megafilter `max-age=30, s-maxage=30`; dexes `s-maxage=60`; **trades and liquidity_events `max-age=0, private`**.
  No `age` header was returned; `cf-cache-status: MISS` on all calls seen.
- **Verdict: PASS.** Trades are near real time; pool aggregates may be up to about 10-30 s old.
- **Spec decision:** the 90 s fetch-age gate in 3c is enough. README "Limits" can state measured numbers: "trades
  reached CoinGecko within 3 s of the chain in our test; pool figures are cached for up to 30 s". Keep polling pool
  data at 30 s, not faster (the cache makes faster polls pointless).

## SPIKE-3: wallet balances and PnL

- Requests: `GET /onchain/wallets/{address}/balances?networks=solana` and `GET /onchain/wallets/{address}/pnl?networks=solana`
  (and `&page=2`) on two top holders of thin tokens: `GELC1pQXrrEDvJc9YVcKVQo7LQogCZVCma7oC8rDFghS` (holds 42% of LINDY)
  and `ArTbfyWWNBLkDhU2ar8RBEPDHkEv6jVWJTwxjDnVYnMX` (holds 10% of MER).
- Status 200. Balances shape: `data.attributes.{wallet_address, total_value_usd, total_holdings, networks[{network,
  value_usd, holdings, last_updated_at}], balances[]}`; each balance: `network, address, token_type (native|spl),
  name, symbol, decimals, coingecko_coin_id, balance_raw, balance, price_usd, value_usd, h24_price_change_percentage,
  total_reserve_in_usd`. 1.4-6.2 KB, **1.6-1.9 s** (slowest endpoint).
- Nulls: unknown tokens (NFTs, dust) come with empty `symbol`, null `price_usd`, `value_usd` and `total_reserve_in_usd`.
  **New case: LINDY in GELC1 has `price_usd` = 0.000178 but `value_usd` = null** (balance 419,989,953 → about
  $75,000 at that price, against `total_reserve_in_usd` 12,786). MER in ArTb (about $5,042, reserve 8,520) does get a
  value. GUESS from 2 rows: CoinGecko withholds `value_usd` when the holding is worth more than the token's reserve.
- `total_reserve_in_usd` is about half the pool's `reserve_in_usd` (LINDY 12,786 vs pool 25,014; MER 8,520 vs pool
  15,330). GUESS: token-side reserve only, summed over pools. Not the same number as the pool reserve.
- PnL shape: `data.attributes.{total_realized_pnl_usd, total_unrealized_pnl_usd, total_tokens, networks[], token_stats[]}`;
  token_stats fields: `address, name, symbol, decimals, network, average_buy_price_usd, average_sell_price_usd,
  total_buy_count, total_buy_token_amount, total_buy_usd, total_sell_count, total_sell_token_amount, total_sell_usd,
  realized_pnl_usd, unrealized_pnl_usd`. **100 tokens per page** (ArTb: 113 tokens = 2 pages). A token that was
  received, not bought, is **absent** (MER is on neither page; GELC1 has `token_stats: []`).
- 50-holding cap: balances take `per_page` (default 50) and `page`, so it is a page size, not a hard cap. Not hit
  here (19 holdings max).
- **Verdict: PASS, with two rule changes.**
- **Spec decisions:** (1) Section 2: `value_usd` null with a price present is **not** "no CoinGecko price". Show
  "CoinGecko gives no value for this bag (worth more than its reserve)" plus balance × `price_usd` labelled
  **Ours (CoinGecko price × balance)**. That row is the strongest gap example, so the label must be exact.
  (2) The "Pool reserve" column either uses the pool's `reserve_in_usd` (one extra call per bag) or is labelled with
  CoinGecko's own name, "total reserve (CoinGecko)". It must not be called "pool reserve". (3) Cost column: page
  through `/pnl` (up to 2-3 pages); "no buy history" means absent on all pages.

## SPIKE-4: pool data, unique traders, buy/sell split

- Request: `GET /onchain/networks/solana/pools/multi/{6 addresses}` (one call, 10 KB) and `GET .../pools/{pool}?include=base_token,quote_token,dex`.
- Fields: `address, name, pool_name, pool_created_at, pool_fee_percentage, reserve_in_usd, locked_liquidity_percentage
  (null on DAMM v2), base/quote token prices, fdv_usd, market_cap_usd, price_change_percentage{m5..h24},
  volume_usd{m5,m15,m30,h1,h6,h24}, transactions{m5,m15,m30,h1,h6,h24}{buys, sells, buyers, sellers, unique_traders}`.
- `unique_traders` is present on every thin pool tried, all windows. It is the union of buyers and sellers
  (QEPE h1: buyers 122, sellers 157, unique 245).
- **No buy/sell volume split in REST**: `volume_usd` is one total per window.
- Bot-wash is visible: FUNNY h24 37,323 buys from 37,833 unique traders; NAUGHTY 18,010 buys from 17,961 buyers.
- **Verdict: PASS.**
- **Spec decision:** `sell_pressure` stays as written (counts, not volume). Add one guard: skip pools where
  `buys ≈ buyers` and `sells ≈ sellers` across thousands of trades (one-shot wallets, bot wash), because there
  `min_unique_traders` proves nothing. A sell-volume share would need the trades endpoint (summing `volume_in_usd`
  by `kind`).

## SPIKE-5: anomalous trades

- Requests: `GET .../pools/{pool}/trades?per_page=300` with and without `include_anomalous=true` on LINDY, FUNNY, QEPE.
- Trade fields: `block_number, block_timestamp, tx_hash, tx_from_address, kind (buy|sell), from_token_address,
  to_token_address, from_token_amount, to_token_amount, price_from_in_usd, price_to_in_usd,
  price_from_in_currency_token, price_to_in_currency_token, volume_in_usd, is_anomalous`. `meta.next_cursor` is
  returned (base64 JSON; paging works with `per_page` on Analyst). `trading_period` enum: `1d, 7d, 30d`.
- Default vs `include_anomalous=true`: LINDY and FUNNY identical (0 anomalous). **QEPE: 1 anomalous trade** (a buy of
  $0 volume at 10:21:23Z) appears only with the flag, so the parameter works and the default excludes it.
- Pool counts vs. trade rows in the same window (QEPE, last 15 min): pool `m15` = 50 buys / 45 sells / 30 buyers /
  37 sellers; trade rows = 58 buys / 58 sells / 34 buyers / 45 sellers (116 rows, 116 distinct tx). Pool counts run
  15-25% lower. That is not per-transaction counting, and not anomalous exclusion (only 1 anomalous trade). Most
  likely the pool aggregate updates on its own cycle (SPIKE-2 cache).
- **Verdict: PARTIAL.** The anomalous flag and its exclusion work. Whether pool counts exclude anomalous trades
  cannot be told apart from the aggregation lag.
- **Spec decision:** a rule takes its counts from one source only: `sell_pressure` uses pool `transactions`, and
  its receipt shows those counts. Trade rows appear as evidence (who sold) and are never summed into the same
  number. Receipts keep "trades flagged anomalous by CoinGecko are excluded".

## SPIKE-6: top holders and the insider join

- Requests: `GET /onchain/networks/solana/tokens/{mint}/top_holders?holders=40` and `.../tokens/{mint}/info` on LINDY and MER.
- Status 200, 6 KB. Shape: `data.attributes.{last_updated_at, holders[{rank, address, label, amount, percentage, value}]}`.
- `last_updated_at`: 2026-12-11T09:42:44Z at fetch 10:14 (**about 32 min old**). Token info `holders.last_updated` matches.
- **Pool accounts are not labelled:** `HLnpSz9h2S4hiLQ43rnSD9XkcUThA7B8hQMKmDaiTLcC` is #1 or #2 holder of both
  tokens with `label: null`. It is the Meteora DAMM v2 pool authority: a system-owned account with 181,712 SOL that
  holds the vault balances of every DAMM v2 pool. All labels were null on both tokens.
- `address` is the owner wallet, not the token account (`getAccountInfo` owner = System Program for #1-#3).
- Join with trades: 5 of the 40 LINDY holders appear as `tx_from_address` in the last 300 LINDY trades, so the
  insider join yields real matches.
- Token info: `developer_address` and `developer_holding_percentage` null for non-launchpad tokens and set for
  launchpad ones (THUS, QWANTA, QEPE). `freeze_authority` / `mint_authority` come back as **`"no"` or `null`**
  depending on the token.
- **Verdict: PASS for P1 `insider_exit`**, with a denylist.
- **Spec decisions:** (1) Drop from the insider list: the pool address, the pool's vault owners and a pinned list of
  DEX authorities (DAMM v2 `HLnpSz9h…`; add the PumpSwap pool PDA per pool). The `label` field cannot be relied on.
  (2) Stale limit: tighten from 24 h to 2 h (observed age is about 30 min). (3) Treat `"no"` and `null` as no authority.

## SPIKE-7: Jupiter order (no taker) and build (taker)

- `GET /swap/v2/order?inputMint&outputMint=USDC&amount&slippageBps=100` with no taker: 200, 1.3-1.9 KB, 217-590 ms.
  Fields: `inAmount, outAmount, otherAmountThreshold, priceImpactPct, priceImpact, inUsdValue, outUsdValue,
  swapUsdValue, router (okx|metis|…), routePlan[].swapInfo.label, slippageBps, swapMode, feeBps, platformFee,
  requestId, taker (null), transaction (null), gasless, signature/prioritization/rent fee fields`.
  **`transaction` is null without a taker**, as the docs say.
- `GET /swap/v2/build?...&taker=<wallet>`: 200, 54 KB. Fields: `computeBudgetInstructions[], setupInstructions[]
  (ATA program), swapInstruction, cleanupInstruction (null here), otherInstructions[], tipInstruction,
  addressesByLookupTableAddress (4 tables, 192-255 addresses each), blockhashWithMetadata, inAmount, outAmount,
  otherAmountThreshold, priceImpactPct, routePlan, slippageBps, swapMode, transactionVersion`.
  **Swap program id `JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4`**; the swap instruction has 76 accounts (v0 + ALTs).
- Real gap numbers (beat 1 material): GELC1's whole LINDY bag (419,989,953.7 LINDY) → **10,521 USDC** (okx route,
  price impact -85.7%) against about $75,000 at the CoinGecko price, a **gap of about 86%**. A 10% slice → 4,562 USDC,
  a 38% gap. ArTb's MER bag (100,000,000 MER) → **4,273 USDC** against CoinGecko `value_usd` $5,042, a **15% gap**.
- `destinationTokenAccount` was not exercised. **Simulated pull-and-swap: NOT DONE**: it needs an armed delegate on
  a funded token account, which this task excluded (no wallets, no transactions). Moves to build track B, day 1.
- **Verdict: PASS for quotes and build shape; simulation pending.**
- **Spec decisions:** (1) Pin `JUP6LkbZ…` in the pre-send program allow-list. (2) The floor check must use the
  **/build** quote, which routes Metis only. /order may route through OKX or JupiterZ and quote better than what
  /build can execute, so the headline view (/order) and the executor (/build) can show different numbers. Label the
  executor's quote "Jupiter (Metis route)". (3) With 76 swap accounts, ask /build for `maxAccounts` around 50 (or
  `transactionVersion=1`) to leave room for TransferChecked, ATA create/close and the memo in one transaction.

## SPIKE-8: megafilter, recorder pools, example wallets

- Request: `GET /onchain/pools/megafilter?networks=solana&dexes=<pumpswap|meteora-damm-v2>&reserve_in_usd_min=2000
  &reserve_in_usd_max=50000&pool_created_hour_min=24&tx_count_min=100&tx_count_duration=24h&sells_min=30
  &sells_duration=24h&sort=h24_tx_count_desc&include=base_token,quote_token` → 200, 20 pools each (one page), 39 KB, 0.6-1.2 s.
  Pool attributes as in SPIKE-4, plus `included` tokens (decimals, address) with `include=base_token`.
- Recorder pools picked (LP events seen in the last hour, several LPs, no freeze authority, no transfer fee):

  | Pool | DEX | Address | Mint | Reserve | LP events (LPs) |
  |---|---|---|---|---|---|
  | THUS / SOL | meteora-damm-v2 | `8J9QuufdFm8YQ11JCnG3Vj8KU2xLm7HVUmH5wdSP6yK2` | `5moAEe9WVezdNXGVAq5cQg4V8sdoSyBvC6MXpeY4EAZk` | $9.2k | 32 (6) |
  | INSCRIBOOR / WBTC | meteora-damm-v2 | `91b1aAtR5vYuc1EDYcAWQg8gvFWbdLCKpLzKFZQp3nPE` | `3WYmcE3JC61otswaiD1nJw9zg8etxtrYWHRqsxm8ETCH` | $28.0k | 23 (6) |
  | QWANTA / SOL | meteora-damm-v2 | `8Byu8dkuX39ceHrsqJyGVsmUYQ2xaqNw17xdxmERuxTN` | `BBrfbq5MpD2z6eurn9TrSsJWNEmgMEmdZYbRjZRXQRUr` | $5.6k | 11 (3) |
  | QEPE / WBTC | pumpswap | `ctAdHpqLb6XFdKMjhKHRnv28uP6pe3f66ABUDv7CKhG` | `A5uLjxNRJEJeR7gUGYGJJePXkFC6Wijq7neJnh3s5AaL` (Token-2022, metadata only) | $49k | 3 (1) |

- Example wallets with a large real gap ("Try an example" buttons): `GELC1pQXrrEDvJc9YVcKVQo7LQogCZVCma7oC8rDFghS`
  (LINDY, about 86%; CoinGecko `value_usd` null, see SPIKE-3) and `ArTbfyWWNBLkDhU2ar8RBEPDHkEv6jVWJTwxjDnVYnMX`
  (MER, 15%, CoinGecko-valued). Both are re-checked on filming day.
- **Verdict: PASS.**
- **Spec decision:** the brief caps the recorder at 2-4 pools (spec section 7 said about 20), with a lighter
  schedule (below). Fewer pools lowers the chance of catching a drain, so the NEURABRAIN backfill (SPIKE-1) matters more.

## SPIKE-9: public Blink client

- `https://dial.to` returns a Cloudflare challenge (403) to a plain client; `actions-registry.dial.to` does not
  resolve. A third-party page (Solana Compass, checked 10 Nov 2026) reports dial.to showing "deployment paused".
  Solana's docs still describe the Dialect registry and say unregistered links render as plain URLs.
  Not tested with a self-hosted Action (none exists yet).
- **Verdict: FAIL / unverified.** Do not depend on a third-party Blink client.
- **Spec decision:** take the section 5 fallback now. Our `/arm/<id>` page renders the Action. README wording:
  "Solana Action endpoints, rendered on our page". Retest once on build day with a deployed `actions.json` if time allows.

## SPIKE-10: demo token and a rule that is true today

- Request: megafilter as in SPIKE-8 with `reserve_in_usd_min=300&reserve_in_usd_max=2000&pool_created_hour_min=48&tx_count_min=20`
  on both DEXes, then token info, `tokens/{mint}/pools` and RPC mint checks on the shortlist, and $10 Jupiter sell quotes.
- Rejected: NEXUSR/SOL (DAMM v2, $318): **Token-2022 with `transferFeeConfig`**, 17 holders. AU79 (`AT13…`): its top
  pool is a $205k Raydium pool, so it is not thin. Many PumpSwap rows are bot-wash (buyers = buys).
- **Shortlist: Cutebob / SOL, PumpSwap, pool `DW5BQBPzPVsgtvYf6VGhxAGP8gd4wSCj1hpEFkZFqCmv`, mint
  `GkjTMB4BGMaAeNN2YWruLP3g27b6ty96wwZPqD7dYWGb`**: reserve $1,745 (its only live pool), created 2026-12-04, 2,796 trades
  in 24 h (451 buyers, 453 sellers), Token-2022 with metadata extensions only, freeze and mint authority "no", 85
  holders (top 10 hold 84.8%). $10 sell → 9.81 USDC, a **2.3% gap**. Its LP is burned, so `lp_removed` cannot fire on it.
  Backup: RNLD/SOL (DAMM v2, `5Kv5xqpmf4c7PLGpUqsAp8uMvZe21KSxn1fQDmSvxnLq`, $1,415, 0.2% gap; freeze/fee not yet checked).
- Rule true today: **none at an honest threshold.** For a $10 bag in a $300-$2,000 pool, `exit_gap` is 0.2-7%;
  `sell_pressure` (≥2 sellers per buyer, ≥20 unique traders) is not true for either pick today.
- **Verdict: OPEN.** The token is shortlisted; the rule must be chosen on buy day (Mon 14 Dec) from that day's data.
- **Spec decision:** on Monday rerun this query and pick the rule then. A floor-honest option that is nearly always
  true is `exit_gap` with `min_gap_pct: 2` on a pool under $2k. That is low but real (fee plus impact); the video
  must state the threshold. Alternatively choose a DAMM v2 demo token so that all three P0 rules can run live.

---

## Recorder (spec section 7)

- `recorder/record.ts`, run by the user unit `exitplan-recorder.service` (copy in `recorder/exitplan-recorder.service`),
  `Restart=always`, `MemoryMax=256M`, `CPUQuota=25%`, linger enabled so it survives logout and reboot.
- Schedule: `pools/multi` for all 4 pools every 120 s. Per pool every 360 s: `liquidity_events?per_page=50`,
  `trades?per_page=100` (cursor follow-up of at most 2 pages when the whole page is new), and two Jupiter sell quotes
  fixed at 2% and 10% of the starting reserve. A pool goes "hot" (deep poll every 120 s for 30 min) on a new
  `remove` event or a 10% reserve drop from its 30-minute high.
- Output: `recorder/data/{pools,events,trades,quotes,hot,errors,budget}-YYYY-MM-DD.jsonl` (git-ignored). Every row
  carries `source`, `endpoint` and `fetched_at`; events and trades also carry `seen_lag_s`, with `backlog` marking the
  first page. State (dedupe ids, fixed quote sizes, call counters) lives in `recorder/state/state.json`, written atomically.
- Budget: planned **2,640 CoinGecko calls/day = 79,200 per 30 days = 15.8% of the 500k plan**. Hard cap
  `CG_DAILY_CAP=4000`/day (24% of plan per 30 days at worst); the hot mode is bounded by it. Jupiter: about 1,920
  quotes/day (0.02 rps, keyless limit 0.5). `budget-*.jsonl` logs calls per day and the projected 30-day use every hour.
- Status: see the run report; check with `systemctl --user status exitplan-recorder` and `journalctl --user -u exitplan-recorder`.

## Summary of spec changes

1. `lp_removed` stays P0 (SPIKE-1 pass); pump.fun-graduated PumpSwap pools show "LP burned, rule not applicable".
2. Headline view: `value_usd` null with a price present gets its own wording and an "Ours" computed value;
   `total_reserve_in_usd` is not the pool reserve; the cost column pages `/pnl`, and absent means no buy history.
3. Arm-time mint check over RPC (Token-2022 extensions: transfer fee, transfer hook); CoinGecko info has no fee field.
4. `insider_exit`: DEX-authority denylist, stale limit 2 h.
5. One count source per rule; bot-wash guard on `sell_pressure`.
6. Executor floor uses the /build (Metis) quote; pin the `JUP6LkbZ…` program; `maxAccounts` for the atomic transaction.
7. No third-party Blink client: our arm page is the only surface.
8. Recorder: 4 pools, light schedule; NEURABRAIN's $38k removal on 10 Dec is the first backfill candidate.
9. Demo rule chosen on buy day; Cutebob/SOL shortlisted.
