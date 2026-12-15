# Exit Plan

**For a holder of a Solana token whose bag is large against its pool (pool reserve under about $50,000) and who
cannot watch it all day.**

**The stop test:** a -20% stop on this bag fills at about -S%; before any drop, the whole bag already sells at -G%.
The gap G is 1 - (Jupiter quote for selling the whole bag ÷ the value CoinGecko shows). Measured 11 Dec 2026 between
10:11 and 10:25 UTC: 100,000,000 MER was shown at $5,042 by CoinGecko and quoted 4,273 USDC on Jupiter, a 15% gap, so
a -20% stop on it fills near -32%; a LINDY bag worth about $75,000 at the CoinGecko price quoted 10,521 USDC, an 86%
gap. The gap moves: the same MER bag measured at 14:36 UTC the same day was 38.4% under (receipt below), and the
site always shows the gap at the moment you look.

**Live:** https://exit-plan.exitplan.workers.dev (paste any Solana wallet; the agent page replays a real liquidity pull)

```
git clone <repo> exit-plan && cd exit-plan && npm ci  # Node 22.18 or newer
npm run replay                                      # no keys: replays recorded real data at http://localhost:8787
cp .env.example .env                                # paste your CoinGecko key into CG_API_KEY
npm run dev                                         # paste any Solana wallet: paid, shown, real exit, stop test
npm run dry-run -- --wallet <address> --mint <mint> # prints "would sell ..." or why not; nothing is signed
```

`npm run replay` needs no key and no network for the replay itself: it runs the agent over a recorded, real
CoinGecko capture of a pool on 10 Dec 2026 where a liquidity provider took $38,130 out in one transaction, then
serves the site with that replay on the agent page. `npm test` runs the unit tests (84), including the key-leak check.
Node 22.18 or newer is required: the code is TypeScript run directly by Node's type stripping, with no build step
(`.npmrc` sets `engine-strict`, so `npm ci` stops on an older Node).

![The headline view for a MER holder](qa/desktop-home-mer.png)

## What it does

1. **Headline view.** Paste a wallet. For each long-tail bag (top 5 by shown value) one row: what you paid (CoinGecko
   wallet PnL), what a wallet app shows (CoinGecko wallet balances), what it would really sell for right now (a Jupiter
   quote for the whole bag), the gap, and the stop test. Details on expand: the largest slice that can leave within
   10% today, the pool's total reserve, liquidity-provider adds and removals in the last 24 hours, and a Jupiter link
   to sell a slice by hand. Every number carries a source badge (CoinGecko, Jupiter, Solana, or Ours when we computed
   it); tap it for the endpoint and the fetch time.
2. **Check this bag.** Runs the agent's own engine once, in dry-run, on that wallet and token with the three presets
   written out as sentences. It shows what each rule sees now, the verdict (sell, alert, nothing, or skipped and why),
   a receipt with its hash, and a **Download plan.json** button. The plan file runs unchanged with
   `npm run agent:dry-run -- --plan plan.json`.
3. **The agent.** A loop reads CoinGecko pool data and liquidity events, decides against typed rules, sizes each sale
   to what the pool can pay, and writes a hashed receipt for every decision, every skip included. No language model
   sits between the data and a trade. The agent page shows the live loop's tick summary (when it publishes), and the
   replay: the price chart, the liquidity removal, the moment the LP rule fired (13 s after the removal block, at 51.04%
   of the reserve), the -20% stop that never triggered, and the first "not priced" decision with its 11 repeats.
4. **Receipts.** Each receipt page recomputes the SHA-256 of the receipt's canonical JSON in your browser and shows
   whether it matches. Inputs carry their source, endpoint, fetch time and the hash of the raw response body.

![The agent page with the replay chart](qa/desktop-agent.png)

![A dry-run receipt with the in-browser hash check](qa/desktop-receipt-dryrun.png)

Mobile views are in `qa/` too.

## The rules (presets)

| Rule | Fires when | Does | Data |
|---|---|---|---|
| LP pull | liquidity providers take out, net, at least 30% of the pool's reserve within 60 minutes | sell up to 100% of the armed amount in at most 3 steps at least 5 minutes apart, never more than 25% under the CoinGecko price | CoinGecko liquidity events + pool reserve |
| Crowd exit | in the last hour at least 2 sellers per buyer, more sells than buys and at least 20 unique traders, on two polls at least 60 s apart | sell up to 50% in at most 2 steps at least 10 minutes apart, never more than 10% under | CoinGecko pool transaction counts |
| Gap alert | the armed amount would sell at least 25% under the CoinGecko price | alert only, at most once every 60 minutes | CoinGecko price + Jupiter quote |

Before any sale a gate checks that two sources agree: the CoinGecko pool price against the price implied by the
smallest Jupiter slice. The tolerance per pool comes from recorded data (`npm run thresholds`,
`config/thresholds.json`): the 95th percentile of the recorded difference at 2% of the reserve, plus 2 points, floor
5% (THUS 10%, INSCRIBOOR 11%, QWANTA 12%, QEPE 8.5%; 15% for pools without recorded data). The formula is a judgement
call, written down so it can be argued with. A sale is sized as the largest slice of 100, 50, 25, 10, 5, 2 or 1% whose
worst-case output stays inside the rule's floor; if none does, the decision is "skipped" with a receipt.

## How the CoinGecko API is used

| Endpoint | Plan | What it controls |
|---|---|---|
| `GET /onchain/wallets/{address}/balances` | Analyst | Display: the shown value and the balance on the headline view; the balance in the page's dry-run |
| `GET /onchain/wallets/{address}/pnl` | Analyst | Display: "you paid" (average buy price x balance); absent means "received, not bought" |
| `GET /onchain/networks/solana/pools/{pool}/liquidity_events` | Analyst | **Fires a rule:** LP pull (net removal against the reserve); display: LP adds and removals in 24 h |
| `GET /onchain/networks/solana/pools/multi/{addresses}` | Analyst | **Fires a rule:** Crowd exit (h1 buyers, sellers, unique traders); **sets the floor:** the reference price and reserve for every sale and the gate |
| `GET /onchain/networks/solana/pools/{pool}` | Analyst | Replay: the pool's reserve and price at capture time |
| `GET /onchain/networks/solana/tokens/{mint}/pools` | Analyst | Pins the pool (largest reserve) for a bag and a plan; display: the total reserve |
| `GET /onchain/networks/solana/pools/{pool}/ohlcv/minute` | Analyst | Replay: the price at each tick and the chart |
| `GET /onchain/networks/solana/pools/{pool}/trades` | Analyst | Replay: proves no trade happened after the removal, so the price really did not move |

**Keys tested: Analyst.** The key is sent in a request header only, never in a URL, and stays on the server: the
page talks to our API, never to CoinGecko. The wallet endpoints and liquidity events need the Analyst plan; on a lower
plan the affected rule says "unavailable on this key" instead of silently switching to something else.

## How Solana is used

- **Jupiter** (Solana's swap aggregator): `/swap/v2/order` quotes the whole bag for the headline view and the slice
  ladder; `/swap/v2/build` sizes each agent sale and returns the exact route the sale would take.
- **Solana RPC:** the CLI agent reads the wallet's token balance (`getTokenAccountsByOwner`) before every decision.
  The hosted page reads the balance from CoinGecko wallet balances instead, because public Solana RPC endpoints refuse
  requests from Cloudflare (tested: 403 or 429 from four of them); the receipt labels which source was used.
- **Devnet transactions:** with `--devnet` the agent signs and sends one real Solana **devnet** transaction per sell
  step that fires, carrying an SPL Memo with the step id and the decision receipt's hash (see "Devnet mode" below). It
  does not swap and sends nothing to mainnet.
- **Mainnet signing:** not in this build. The agent has its own wallet, `HX9msva8jJaJpgNy1iztP19GNZRB3agzTvevrDsRKrid`,
  shown on the agent page as "not yet funded" on mainnet. Live selling (signed Jupiter swap, the receipt hash in a memo,
  settlement read back over RPC) plugs into the same executor interface the dry-run executor uses. Every executor
  runs the same pre-send check first (`preflight` in `src/engine/executors.ts`): it refuses if the decision's oldest
  input is over 90 seconds old at sending time, or if the route rebuilt at sending time guarantees less than the
  receipt's minimum. A step that does not finish (sent without a recorded result, expired, failed, refused, or an
  executor error) pauses the plan at once and after a restart, so no second step is sent until a person looks.

### Devnet mode

```
npm run devnet -- --plan examples/devnet-demo-plan.json   # or: --wallet <address> --mint <mint>; add --ticks N
```

What it does: the decision is exactly the dry-run's (live mainnet CoinGecko pool data, Jupiter quotes and the wallet
balance, the same gate, sizing and receipt). When a sell step fires, the devnet executor runs the same pre-send check,
then sends one transaction on Solana devnet from the agent's hot wallet with an SPL Memo
(`MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr`) such as
`exit-plan v1 step=devnet-demo:gap-sell:1 receipt=<64-hex receipt hash> sell=<tokens> min_usdc=<USDC minimum>`, waits
for confirmation, and records the step as `DEVNET` with the signature and an explorer link
(`https://explorer.solana.com/tx/<signature>?cluster=devnet`). Anyone can check that the memo's receipt hash matches
the receipt file the agent wrote.

What it does not do: it sells no tokens (Jupiter has no devnet, so there is no swap), and it never sends to mainnet:
before sending it reads the RPC's genesis hash and refuses unless it is devnet's
(`EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG`). It also refuses when the wallet holds under 0.0001 devnet SOL.
Mainnet selling is not in this build.

The wallet secret is read at runtime from `EXITPLAN_DEVNET_KEY` (base58), which `bin/devnet-env.sh` fills from the
server's secret store; the CLI removes it from its environment as soon as it is read, and `scripts/check-no-key.sh`
also fails if that secret's value appears in any tracked file, local data or the git history. Runs go to
`runs/devnet/`. `examples/devnet-demo-plan.json` is the example LINDY wallet with one rule, a sell when the armed 5%
would sell 1% or more under the CoinGecko price, so a step fires on ordinary data and the devnet path can be seen.
The wallet needs devnet SOL first (https://faucet.solana.com; the RPC airdrop on api.devnet.solana.com is closed).

**Recorded run (15 Dec 2026, 20:11 UTC):** the gap-sell rule fired on live data (the armed LINDY amount would sell
22.24% under the CoinGecko price), receipt `cc12a5efb53977cbfa72b6e96a972c137bfd960dedb8952806c3d62141e20059`, devnet
transaction
[`4c2HPKGc…PnxJwZG6`](https://explorer.solana.com/tx/4c2HPKGc1pgFj6cNKT3LwfzcXXCmLSGZpbEdMBJhfq56wrbAnMrp9MQo4pvE7hofhUrYzkLnKEviFBbFPnxJwZG6?cluster=devnet)
(slot 533458028), memo:
`exit-plan v1 step=devnet-demo:gap-sell:1 receipt=cc12a5efb53977cbfa72b6e96a972c137bfd960dedb8952806c3d62141e20059 sell=2061462.642916 min_usdc=270.751732`.

## How this differs from Mayday and mark-to-exit

Mayday (mekleo2/Mayday) is a non-custodial auto-exit: a scoped SPL approval for the full balance, armed by a Blink,
that sells 100% into USDC or xStocks when a Jupiter exit-value tape drops from its peak or when CoinGecko's
`reserve_in_usd` falls 35% (its README, read 11 Dec). It is live on mainnet, and its custody model is better than our
demo's dedicated hot wallet. mark-to-exit (arifintahu, entered in the Trading track) is a read-only report that models
exit value from CoinGecko's 2% depth figure and marks tokens without that figure as unmeasurable. The headline "the
shown value is not the exit value" is theirs as much as ours, and "sell for me when liquidity leaves" is Mayday's
category. What Exit Plan adds is narrower and we claim only this: (1) the stop test, which turns the gap into the
question a holder actually asks, "what does my stop really fill at", for any pasted wallet, with what they paid from
CoinGecko's wallet PnL; (2) selling by slices sized against the pool and a floor, where Mayday sells everything;
(3) triggers on who is leaving (LP removal events, unique sellers against buyers) and not on a price or reserve figure
that has already fallen; (4) evidence a judge can check without trusting us: a keyless replay of recorded real data
and a hash on every receipt, recomputed in your browser. We do not compare on speed or polish.

## Limits

- **It will not beat a one-slot liquidity pull.** Measured on 11 Dec: trades reached CoinGecko within 0 to 3 seconds
  of the chain; pool figures are cached for up to 30 seconds; the agent reads pool data and liquidity events once per
  tick, every 30 seconds by default (`--every`). It is for slow bleeds, staged LP removals and forgotten bags.
- **PumpSwap pools from pump.fun have burned LP**, so they show no liquidity events and the LP rule does not apply
  there. CoinGecko reports liquidity events on Meteora DAMM v2 and PumpSwap only; other DEXes read "not available".
- **Custody:** the demo agent uses a dedicated hot wallet that holds only the demo bag and about 0.02 SOL. Worst case
  if that key leaks: that one small bag. A scoped token delegate is the next step.
- **No hosted arming for strangers.** The site runs the engine once, in dry-run, for any wallet; it never holds a
  stranger's plan or key. To run a plan, download it and run it yourself.
- **The replay's sale is "not priced":** no Jupiter quote was recorded for that pool at that moment, so the replay
  shows the decision and its receipt but claims no dollar figure.
- **Cloudflare free plan CPU:** the dry-run check measured 6 to 38 ms of CPU per request on the live Worker, against
  a nominal 10 ms on the free plan. All requests completed; under heavy load some could be cut off, and the page
  then shows an error for that check.

What ran where, exactly. No unattended agent loop is running yet; these are all the agent runs on record.

- **Dry-run on live data, 11 Dec 2026, 14:06-14:07 UTC:** the LINDY bag in wallet GELC1…FghS, 2 ticks 30 s apart.
  Receipt `18f11550d42a6284…` (kept in the local run folder, not published).
- **Dry-run on live data, 11 Dec 2026, 14:36-14:37 UTC:** the MER bag in wallet ArTb…YnMX, 2 ticks 30 s apart,
  published to the site. Receipt
  [`0ed5e803f2b2392f…`](https://exit-plan.exitplan.workers.dev/r/0ed5e803f2b2392f79e11fc1ad81304f7318d71e2434467397fc72bd4a14abe5).
- **Replay of recorded real data** (NEURABRAIN pool, 10 Dec 2026 09:40-10:50 UTC): 142 ticks, `npm run replay`.

| Rule | Dry-run, live data (the 4 ticks above) | Replay | Signed on mainnet |
|---|---|---|---|
| LP pull | evaluated 4 times; not fired (no liquidity removed in the last 60 min on either pool) | fired at 09:51:00Z, 13 s after a $38,130 removal (51.04% of the reserve); the sale is "not priced" | not yet |
| Crowd exit | evaluated 4 times; not fired (sellers per buyer 0.2 on LINDY, 0.48 on MER) | not evaluated (trade counts were not recorded) | not yet |
| Gap alert | fired once per run: LINDY 85.98% under, MER 38.42% under; the second tick of each run was inside the cooldown | not priced (no recorded quote) | not applicable (alert only) |

## Hosting and the daily call cap

The live site is one Cloudflare Worker (`worker/`) on the free plan: the built page as static assets, the API
(`src/web/api.ts`, the same code `npm run dev` runs locally), and one SQLite-backed Durable Object that holds:

- **A hard daily cap on CoinGecko calls: 3,000 a day** (UTC). Visitors can use 2,400; the rest is kept for refreshing
  the stored examples. Before a request runs it reserves its true worst-case number of calls, every call retried
  twice (wallet 12, bag 6, check 9), atomically in the Durable Object, and gives back what it did not use, to the same
  day it was taken from. Past the cap, a wallet lookup shows the last stored example and says why. A lookup that runs
  out of its own reservation (CoinGecko failing repeatedly) says that instead.
- **A site-wide limit per 10 minutes:** visitors together may use 300 CoinGecko calls in any 10-minute window, so a
  burst from many addresses cannot spend the day in minutes.
- **Per-visitor limits:** wallet lookups 8 per 10 minutes and 40 a day, quotes 15 and 100, bag details 16 and 80,
  checks 4 and 20. A visitor is an IPv4 address, or an IPv6 /64 network (rotating addresses inside one /64 does not
  reset the limits). Only an HMAC of the address, keyed by a Worker secret and the day, is stored; the address itself
  is never stored, and the stored value cannot be reversed without the secret.
- **One queue for Jupiter**: calls are spaced 2.2 s apart across all visitors (Jupiter's keyless limit), and a
  request that would wait more than 45 s is refused rather than held.
- **A cache:** results are kept 60 seconds; a cron trigger every 20 minutes refreshes one of the two example wallets
  in turn (so each is at most 40 minutes old). A check reuses the wallet lookup's balances when they are under a
  minute old.
- **Logs:** only the Worker's own JSON lines are kept (no key, no address). Cloudflare's invocation logs and traces
  are off and query strings are redacted, so no request or response header is stored.

The key is a Worker secret. Deploy (needs a Cloudflare API token in the environment):

```
(cd worker && npm ci && npx wrangler types)  # once: wrangler and its generated types, kept out of the main install
npm run deploy        # builds the page, runs the key-leak check, then wrangler deploy
```

Secrets are set once from the `worker/` folder with `npx wrangler secret put CG_API_KEY`, `IP_HASH_KEY` (any long
random string) and `EXITPLAN_PUSH_TOKEN` (used when the agent publishes its ticks to the site).

The agent can publish its tick summary and receipts to the site: set `EXITPLAN_PUBLISH_URL` and
`EXITPLAN_PUSH_TOKEN`, then `npm run agent:dry-run -- --plan plan.json`. The site stores a receipt only under its own
hash, at most 50 receipts per push and 1 MB per body.

## Key safety

- `.env` is git-ignored; `.env.example` holds names only.
- `scripts/check-no-key.sh` fails if the key's value appears in any tracked or staged file, any commit in the git
  history, the built page, the Worker bundle, or local data (recorder output, raw captures, runs, fixtures), and if the
  built page mentions the CoinGecko API host or key header at all. It prints file names (and commit:path) only, and
  hands the key to grep through a private file, never on a command line. It runs as a unit test
  (`test/key-check.test.ts`, which plants a fake key, including one committed and then removed), as the git
  pre-commit hook (tracked in `.githooks/`, switched on by `npm ci`), and before every deploy.
- The recorder and the fixture builder strip request headers; receipts hold the request path and a hash of the
  response body, never a header.

## New work

All code here was written during the event, 10 to 15 December 2026: the day-0 spike and pool recorder (10-11 Dec),
the engine, receipts and keyless replay (11 Dec), the site, the Worker and this README (11-13 Dec), and the devnet
executor (15 Dec). The recorded
fixture is a real capture from 10-11 Dec 2026 with CoinGecko attribution.

Data provided by [CoinGecko](https://www.coingecko.com). Sell quotes by Jupiter. Not financial advice.
