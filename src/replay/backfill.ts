// Fetches the raw CoinGecko history of one pool for a replay fixture (spec 8): the pool now, every liquidity
// event, minute OHLCV and trades (7-day lookback, cursor paging). Raw bodies go to replay-raw/<name>/ (git-ignored,
// CoinGecko terms: no republishing raw data); response headers are not stored. Each file keeps the body's sha256.
// Run: bin/with-cg-key.sh node src/replay/backfill.ts <name> <pool> [maxCalls]
import { mkdirSync, writeFileSync } from 'node:fs';
import { cgGet, assertNoKey } from '../lib/cg.ts';
import { sha256Hex } from '../lib/hash.ts';
import { fileCounter } from '../lib/budget.ts';

const [name, pool, maxArg] = process.argv.slice(2);
if (!name || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(pool ?? '')) { console.error('usage: backfill.ts <name> <pool> [maxCalls]'); process.exit(2); }
const MAX = Number(maxArg ?? 40);
const dir = new URL(`../../replay-raw/${name}/`, import.meta.url).pathname;
mkdirSync(dir, { recursive: true });
const counter = fileCounter();
let calls = 0;

async function get(file: string, path: string): Promise<any> {
  if (calls >= MAX) throw new Error(`call cap ${MAX} reached`);
  counter.take('backfill'); calls++;
  const r = await cgGet(path);
  const rec = { source: 'coingecko', request: `GET ${path}`, status: r.status, fetched_at: r.fetched_at,
    body_sha256: sha256Hex(r.text), body: r.json };
  const s = JSON.stringify(rec);
  assertNoKey(s);
  writeFileSync(dir + file, s);
  console.log(`${r.status} ${r.ms}ms ${r.bytes}B ${path.slice(0, 110)}`);
  if (r.status !== 200) throw new Error(`HTTP ${r.status} on ${path}`);
  return r.json;
}

const base = `/onchain/networks/solana/pools/${pool}`;
const info = await get('pool.json', `${base}?include=base_token,quote_token,dex`);
const createdAt = Date.parse(info.data.attributes.pool_created_at);

let cursor: string | null = null; let page = 0;
do {
  const j = await get(`events-${page}.json`, `${base}/liquidity_events?per_page=50${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
  cursor = j.meta?.next_cursor ?? null; page++;
} while (cursor && page < 10);

let before = Math.floor(Date.now() / 1000); page = 0;
for (;;) {
  const j = await get(`ohlcv-${page}.json`, `${base}/ohlcv/minute?aggregate=1&limit=1000&currency=usd&token=base&before_timestamp=${before}`);
  const list: number[][] = j.data?.attributes?.ohlcv_list ?? [];
  page++;
  if (!list.length) break;
  const oldest = Math.min(...list.map(c => c[0]));
  if (oldest * 1000 <= createdAt || page >= 4) break;
  before = oldest - 1;
}

cursor = null; page = 0;
do {
  const j = await get(`trades-${page}.json`, `${base}/trades?trading_period=7d&per_page=300${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
  cursor = j.meta?.next_cursor ?? null; page++;
} while (cursor && page < 20);

console.log(`done: ${calls} CoinGecko calls, raw files in replay-raw/${name}/`);
