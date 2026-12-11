// Replay fixture: one pool, a few hours, only the fields the engine reads, with attribution, dates and the sha256 of
// every raw response it was cut from (spec 8 "What goes in the repo"). Built by build-fixture.ts from replay-raw/.
import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { LiquidityEvent, DecStr } from '../lib/schemas.ts';

const Ref = z.object({ request: z.string(), fetched_at: z.string(), body_sha256: z.string().regex(/^[0-9a-f]{64}$/) }).strict();
export type Ref = z.infer<typeof Ref>;

export const Fixture = z.object({
  v: z.literal(1),
  name: z.string(),
  attribution: z.string(),
  description: z.string(),
  /** Time range the data covers (block times), and when it was fetched. */
  recorded: z.object({ from: z.string(), to: z.string(), fetched: z.string() }).strict(),
  replay: z.object({ from: z.string(), to: z.string(), tick_s: z.number().int().positive(),
    event_lag_s: z.number().nonnegative(), event_lag_basis: z.string() }).strict(),
  pool: z.object({ address: z.string(), name: z.string(), dex: z.string(), base_mint: z.string(), quote_mint: z.string(),
    base_decimals: z.number().int(), created_at: z.string() }).strict(),
  sources: z.object({ pool: Ref, events: z.array(Ref), ohlcv: z.array(Ref), trades: z.array(Ref) }).strict(),
  /** The pool as CoinGecko returned it at fetch time. */
  pool_now: z.object({ reserve_in_usd: DecStr, base_token_price_usd: DecStr, quote_token_price_usd: DecStr }).strict(),
  /** From this moment on, the pool's token amounts no longer change (no later trade or liquidity event in the full
   *  histories), so the reserve fetched later stands for every replay moment after it. Before it: unknown. */
  reserve_known_from: z.string(),
  events: z.array(LiquidityEvent),
  /** Minute candles, ascending: [start unix s, open, high, low, close, volume USD]. Prices are USD per base token. */
  candles: z.array(z.tuple([z.number(), z.number(), z.number(), z.number(), z.number(), z.number()])),
  trades_summary: z.object({ count: z.number(), buys: z.number(), sells: z.number(), unique_wallets: z.number(),
    first_at: z.string(), last_at: z.string(),
    last_trades: z.array(z.object({ block_timestamp: z.string(), kind: z.string(), tx_from_address: z.string(), volume_in_usd: z.string(), tx_hash: z.string() }).strict()) }).strict(),
  /** Recorded Jupiter quotes (none for a backfill: CoinGecko history has no quotes). */
  quotes: z.array(z.object({ as_of: z.string(), amount_raw: z.string(), out_raw: z.string(), threshold_raw: z.string(), ref: Ref }).strict()),
  paper_bag: z.object({ amount_raw: z.string().regex(/^\d+$/), decimals: z.number().int(), note: z.string() }).strict(),
}).strict();
export type Fixture = z.infer<typeof Fixture>;

export const DEFAULT_FIXTURE = new URL('../../fixtures/neurabrain-2026-12-10.json', import.meta.url).pathname;

export function loadFixture(file = DEFAULT_FIXTURE): { fx: Fixture; text: string } {
  const text = readFileSync(file, 'utf8');
  return { fx: Fixture.parse(JSON.parse(text)), text };
}

export const bannerOf = (fx: Fixture) =>
  `REPLAY of real CoinGecko responses (fetched ${fx.recorded.fetched}) covering ${fx.replay.from} to ${fx.replay.to}, pool ${fx.pool.address}. `
  + `${fx.quotes.length ? 'Paper sells priced from recorded Jupiter quotes.' : 'No Jupiter quotes were recorded, so paper sells are not priced.'} No transactions were sent.`;
