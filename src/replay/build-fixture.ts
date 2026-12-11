// Cuts a replay fixture from a local backfill (replay-raw/<name>/, written by backfill.ts). Keyless.
// Run: node src/replay/build-fixture.ts neurabrain fixtures/neurabrain-2026-12-10.json
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { Fixture, type Ref } from './fixture.ts';
import { LiquidityEvent } from '../lib/schemas.ts';
import { assertNoKey } from '../lib/cg.ts';

const [name, out] = process.argv.slice(2);
if (!name || !out) { console.error('usage: build-fixture.ts <raw name> <out.json>'); process.exit(2); }
const dir = new URL(`../../replay-raw/${name}/`, import.meta.url).pathname;
const read = (f: string) => JSON.parse(readFileSync(dir + f, 'utf8'));
const files = readdirSync(dir).sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
const ref = (r: any): Ref => ({ request: r.request, fetched_at: r.fetched_at, body_sha256: r.body_sha256 });
const group = (prefix: string) => files.filter(f => f.startsWith(prefix)).map(read);

const pool = read('pool.json');
const pa = pool.body.data.attributes;
const rel = pool.body.data.relationships;
const included: any[] = pool.body.included ?? [];
const baseId = rel.base_token.data.id, quoteId = rel.quote_token.data.id;
const baseTok = included.find(t => t.id === baseId);

const evPages = group('events-'), ohPages = group('ohlcv-'), trPages = group('trades-');
// Keep only the event fields the engine reads (the schema passes the rest through, so strip explicitly).
const keep = ['block_number', 'block_timestamp', 'tx_hash', 'tx_from_address', 'kind', 'base_token_address', 'base_token_amount',
  'quote_token_address', 'quote_token_amount', 'base_token_price_in_usd', 'quote_token_price_in_usd', 'volume_in_usd'];
const events = evPages.flatMap(p => p.body.data).map((e: any) => LiquidityEvent.parse({ id: e.id, type: e.type,
  attributes: Object.fromEntries(keep.map(k => [k, e.attributes[k]])) }))
  .sort((a, b) => Date.parse(a.attributes.block_timestamp) - Date.parse(b.attributes.block_timestamp));
const candles = ohPages.flatMap(p => p.body.data.attributes.ohlcv_list as number[][])
  .sort((a, b) => a[0] - b[0]) as [number, number, number, number, number, number][];
const trades = trPages.flatMap(p => p.body.data.map((t: any) => t.attributes))
  .sort((a: any, b: any) => Date.parse(a.block_timestamp) - Date.parse(b.block_timestamp) || a.block_number - b.block_number);

const iso = (ms: number) => new Date(ms).toISOString().replace('.000Z', 'Z');
const lastTradeAt = Date.parse(trades.at(-1).block_timestamp);
const lastEventAt = Math.max(...events.map(e => Date.parse(e.attributes.block_timestamp)));
const lastChange = Math.max(lastTradeAt, lastEventAt);
const firstRemove = events.find(e => e.attributes.kind === 'remove');
const createdAt = Date.parse(pa.pool_created_at);
const from = Math.floor(createdAt / 60_000) * 60_000;
const to = (firstRemove ? Date.parse(firstRemove.attributes.block_timestamp) : lastChange) + 60 * 60_000;
const decimals: number = baseTok.attributes.decimals;
const fetched = [pool, ...evPages, ...ohPages, ...trPages].map(p => p.fetched_at).sort();

const fx = Fixture.parse({
  v: 1,
  name,
  attribution: 'Data provided by CoinGecko (https://www.coingecko.com): onchain pool, liquidity events, minute OHLCV and trades endpoints. Trimmed excerpt for a replay test.',
  description: `${pa.name} on ${rel.dex.data.id}: the pool opened ${pa.pool_created_at}, traded ${trades.length} times, and `
    + (firstRemove ? `a liquidity provider removed $${Number(firstRemove.attributes.volume_in_usd).toFixed(0)} at ${firstRemove.attributes.block_timestamp}. ` : '')
    + `The last trade in CoinGecko's full trade history is at ${iso(lastTradeAt)}.`,
  recorded: { from: pa.pool_created_at, to: iso(lastChange), fetched: `${fetched[0]} to ${fetched.at(-1)}` },
  replay: { from: iso(from), to: iso(to), tick_s: 30, event_lag_s: 3,
    event_lag_basis: 'an event is visible to a poll 3 s after its block: trades reached CoinGecko within 0-3 s in the spike (SPIKE-2); the recorder measures events (seen_lag_s)' },
  pool: { address: pa.address, name: pa.name, dex: rel.dex.data.id, base_mint: baseId.replace(/^solana_/, ''),
    quote_mint: quoteId.replace(/^solana_/, ''), base_decimals: decimals, created_at: pa.pool_created_at },
  sources: { pool: ref(pool), events: evPages.map(ref), ohlcv: ohPages.map(ref), trades: trPages.map(ref) },
  pool_now: { reserve_in_usd: pa.reserve_in_usd, base_token_price_usd: pa.base_token_price_usd, quote_token_price_usd: pa.quote_token_price_usd },
  reserve_known_from: iso(lastChange),
  events,
  candles,
  trades_summary: { count: trades.length, buys: trades.filter((t: any) => t.kind === 'buy').length, sells: trades.filter((t: any) => t.kind === 'sell').length,
    unique_wallets: new Set(trades.map((t: any) => t.tx_from_address)).size, first_at: trades[0].block_timestamp, last_at: trades.at(-1).block_timestamp,
    last_trades: trades.slice(-5).map((t: any) => ({ block_timestamp: t.block_timestamp, kind: t.kind, tx_from_address: t.tx_from_address,
      volume_in_usd: t.volume_in_usd, tx_hash: t.tx_hash })) },
  quotes: [],
  paper_bag: { amount_raw: (10_000_000n * 10n ** BigInt(decimals)).toString(), decimals,
    note: 'A paper bag of 10,000,000 tokens that exists only in this replay (about $324 at the last price). No wallet holds it.' },
});
const text = JSON.stringify(fx, null, 1) + '\n';
assertNoKey(text);
writeFileSync(out, text);
console.log(`wrote ${out}: ${events.length} events, ${candles.length} candles, ${trades.length} trades summarised, ${text.length} bytes`);
console.log(fx.description);
