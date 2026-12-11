// Exit Plan recorder (spec section 7): snapshots a few thin pools so a real LP drain can be replayed later.
// Light by design: one pools/multi call per POOL_EVERY_S, and per pool every DEEP_EVERY_S one liquidity_events
// call, one trades call and two Jupiter sell quotes. A pool turns "hot" (deep poll every pool cycle for 30 min)
// when a new `remove` event appears or its reserve falls 10% below its recent high.
// Restart-safe: all progress lives in recorder/state/state.json (atomic writes); data is append-only JSONL.
// Hard daily CoinGecko call cap (CG_DAILY_CAP); calls per day and the 30-day projection go to data/budget.jsonl.
// Run with the key in env only: bin/with-cg-key.sh node recorder/record.ts
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { cgGet, cgKey, assertNoKey } from '../src/lib/cg.ts';
import { quoteSell } from '../src/lib/jup.ts';

try { cgKey(); } catch (e) { console.error(String(e)); process.exit(1); } // fail fast; systemd restarts later
const ROOT = new URL('./', import.meta.url).pathname;
const DATA = ROOT + 'data/';
const STATE_DIR = ROOT + 'state/';
const STATE_FILE = STATE_DIR + 'state.json';
mkdirSync(DATA, { recursive: true });
mkdirSync(STATE_DIR, { recursive: true });

const POOL_EVERY_S = Number(process.env.POOL_EVERY_S ?? 120);
const DEEP_EVERY_S = Number(process.env.DEEP_EVERY_S ?? 360);
const HOT_MIN = Number(process.env.HOT_MIN ?? 30);
const CG_DAILY_CAP = Number(process.env.CG_DAILY_CAP ?? 4000);
const MONTHLY_PLAN = 500_000;
const SEEN_CAP = 3000;


interface Pool { name: string; dex: string; address: string; mint: string }
const POOLS: Pool[] = JSON.parse(readFileSync(ROOT + 'pools.json', 'utf8')).pools;
// Steady state without hot pools: 1 pools/multi per pool cycle + (events + trades) per pool per deep cycle.
const PLANNED_PER_DAY = Math.round(86400 / POOL_EVERY_S + 86400 / DEEP_EVERY_S * POOLS.length * 2);

interface PoolState {
  seenEvents: string[]; seenTrades: string[]; lastDeep: number; hotUntil: number;
  reserves: { t: number; r: number }[]; decimals?: number; quoteRaw?: { p2: string; p10: string; basis: string };
  eventsPrimed: boolean;
}
interface State { day: string; cg: number; jup: number; firstCallAt?: number; byDay: Record<string, { cg: number; jup: number }>;
  startedAt: string; lastBudgetLog: number; pools: Record<string, PoolState> }

const today = () => new Date().toISOString().slice(0, 10);
const log = (...a: unknown[]) => console.log(new Date().toISOString(), ...a);

function loadState(): State {
  if (existsSync(STATE_FILE)) return JSON.parse(readFileSync(STATE_FILE, 'utf8'));
  return { day: today(), cg: 0, jup: 0, byDay: {}, startedAt: new Date().toISOString(), lastBudgetLog: 0, pools: {} };
}
const st = loadState();
st.firstCallAt ??= Date.now();
for (const p of POOLS) st.pools[p.address] ??= { seenEvents: [], seenTrades: [], lastDeep: 0, hotUntil: 0, reserves: [], eventsPrimed: false };

function saveState() {
  const s = JSON.stringify(st);
  assertNoKey(s);
  writeFileSync(STATE_FILE + '.tmp', s);
  renameSync(STATE_FILE + '.tmp', STATE_FILE);
}

function append(kind: string, rec: object) {
  const line = JSON.stringify(rec);
  assertNoKey(line);
  appendFileSync(`${DATA}${kind}-${today()}.jsonl`, line + '\n');
}

function rollDay() {
  const d = today();
  if (st.day !== d) { st.byDay[st.day] = { cg: st.cg, jup: st.jup }; st.day = d; st.cg = 0; st.jup = 0; st.firstCallAt = Date.now(); }
}

function budgetLine() {
  const now = new Date();
  // Observed rate since the first call of this UTC day (or since this state began), floored at 1 hour of elapsed time.
  const since = Math.max(Date.parse(st.day + 'T00:00:00Z'), st.firstCallAt ?? Date.parse(st.startedAt));
  const projDay = Math.round(st.cg / Math.max((now.getTime() - since) / 86_400_000, 1 / 24));
  return { at: now.toISOString(), day: st.day, cg_calls_today: st.cg, jup_calls_today: st.jup, cg_daily_cap: CG_DAILY_CAP,
    planned_cg_per_day: PLANNED_PER_DAY, projected_cg_today: projDay, projected_cg_30d: projDay * 30, plan_monthly: MONTHLY_PLAN,
    projected_pct_of_plan: +(projDay * 30 / MONTHLY_PLAN * 100).toFixed(1), by_day: st.byDay };
}

let sleepUntilCap = false;
async function cg(path: string) {
  rollDay();
  if (st.cg >= CG_DAILY_CAP) { if (!sleepUntilCap) log('daily CoinGecko cap reached, pausing until UTC midnight'); sleepUntilCap = true; return null; }
  sleepUntilCap = false;
  st.cg++;
  try {
    const r = await cgGet(path);
    if (r.status === 429) {
      const wait = Number(r.headers['retry-after'] ?? 60);
      append('errors', { at: r.fetched_at, source: 'coingecko', path, status: 429, wait_s: wait });
      await new Promise(res => setTimeout(res, Math.min(wait, 300) * 1000));
      return null;
    }
    if (r.status !== 200) { append('errors', { at: r.fetched_at, source: 'coingecko', path, status: r.status, body: r.text.slice(0, 300) }); return null; }
    return r;
  } catch (e) {
    append('errors', { at: new Date().toISOString(), source: 'coingecko', path, error: String(e) });
    return null;
  }
}

function pushSeen(arr: string[], id: string) { arr.push(id); if (arr.length > SEEN_CAP) arr.splice(0, arr.length - SEEN_CAP); }

async function poolCycle() {
  const addrs = POOLS.map(p => p.address).join(',');
  const r = await cg(`/onchain/networks/solana/pools/multi/${addrs}`);
  if (!r) return;
  const now = Date.now();
  for (const d of (r.json as any).data ?? []) {
    const a = d.attributes;
    const ps = st.pools[a.address];
    if (!ps) continue;
    append('pools', { source: 'coingecko', endpoint: 'GET /onchain/networks/solana/pools/multi/{addresses}', fetched_at: r.fetched_at,
      pool: a.address, name: a.name, reserve_in_usd: a.reserve_in_usd, base_token_price_usd: a.base_token_price_usd,
      quote_token_price_usd: a.quote_token_price_usd, price_change_percentage: a.price_change_percentage,
      transactions: a.transactions, volume_usd: a.volume_usd, locked_liquidity_percentage: a.locked_liquidity_percentage });
    const res = Number(a.reserve_in_usd);
    if (Number.isFinite(res)) {
      ps.reserves.push({ t: now, r: res });
      ps.reserves = ps.reserves.filter(x => now - x.t < 30 * 60_000);
      const hi = Math.max(...ps.reserves.map(x => x.r));
      if (res < 0.9 * hi && ps.hotUntil < now) { ps.hotUntil = now + HOT_MIN * 60_000; log(`HOT ${a.name}: reserve ${res} < 90% of 30-min high ${hi}`); append('hot', { at: new Date().toISOString(), pool: a.address, reason: 'reserve_drop_10pct', reserve: res, high_30m: hi }); }
    }
    // Fix the two quote sizes once (2% and 10% of the starting reserve, in token units), so the series is comparable.
    if (!ps.quoteRaw && ps.decimals !== undefined && Number(a.base_token_price_usd) > 0 && Number.isFinite(res)) {
      const toRaw = (usd: number) => BigInt(Math.floor(usd / Number(a.base_token_price_usd) * 10 ** Math.min(ps.decimals!, 9))) * 10n ** BigInt(Math.max(ps.decimals! - 9, 0));
      ps.quoteRaw = { p2: toRaw(res * 0.02).toString(), p10: toRaw(res * 0.10).toString(), basis: `reserve ${res} USD at ${r.fetched_at}` };
    }
  }
}

async function ensureDecimals(p: Pool) {
  const ps = st.pools[p.address];
  if (ps.decimals !== undefined) return;
  const r = await cg(`/onchain/networks/solana/tokens/${p.mint}/info`);
  const dec = (r?.json as any)?.data?.attributes?.decimals;
  if (typeof dec === 'number') ps.decimals = dec;
}

async function deepCycle(p: Pool) {
  const ps = st.pools[p.address];
  const base = `/onchain/networks/solana/pools/${p.address}`;
  // Liquidity events (newest first). The first poll is the backlog: stored but flagged, so lag stats skip it.
  const ev = await cg(`${base}/liquidity_events?per_page=50`);
  if (ev) {
    const firstSeen = ev.fetched_at;
    let fresh = 0;
    for (const e of ((ev.json as any).data ?? []).slice().reverse()) {
      if (ps.seenEvents.includes(e.id)) continue;
      const lag = Math.round((Date.parse(firstSeen) - Date.parse(e.attributes.block_timestamp)) / 1000);
      append('events', { source: 'coingecko', endpoint: 'GET /onchain/networks/solana/pools/{pool}/liquidity_events', fetched_at: firstSeen,
        pool: p.address, name: p.name, backlog: !ps.eventsPrimed, seen_lag_s: lag, id: e.id, ...e.attributes });
      pushSeen(ps.seenEvents, e.id); fresh++;
      if (ps.eventsPrimed && e.attributes.kind === 'remove') {
        ps.hotUntil = Date.now() + HOT_MIN * 60_000;
        log(`HOT ${p.name}: remove event ${e.attributes.volume_in_usd} USD, seen ${lag}s after block`);
        append('hot', { at: firstSeen, pool: p.address, reason: 'remove_event', event_id: e.id });
      }
    }
    if (fresh) log(`${p.name}: ${fresh} new liquidity events`);
    ps.eventsPrimed = true;
  }
  // Trades: page of 100 (Analyst per_page); follow the cursor at most 2 more pages if the whole page is new.
  let path = `${base}/trades?per_page=100`;
  for (let page = 0; page < 3; page++) {
    const tr = await cg(path);
    if (!tr) break;
    const data = (tr.json as any).data ?? [];
    let fresh = 0;
    for (const t of data.slice().reverse()) {
      if (ps.seenTrades.includes(t.id)) continue;
      append('trades', { source: 'coingecko', endpoint: 'GET /onchain/networks/solana/pools/{pool}/trades', fetched_at: tr.fetched_at,
        pool: p.address, backlog: ps.lastDeep === 0, seen_lag_s: Math.round((Date.parse(tr.fetched_at) - Date.parse(t.attributes.block_timestamp)) / 1000),
        id: t.id, ...t.attributes });
      pushSeen(ps.seenTrades, t.id); fresh++;
    }
    const cursor = (tr.json as any).meta?.next_cursor;
    if (fresh < data.length || !cursor || ps.lastDeep === 0) break;
    path = `${base}/trades?per_page=100&cursor=${encodeURIComponent(cursor)}`;
  }
  // Two Jupiter sell quotes of fixed size (keyless, read-only, no taker).
  if (ps.quoteRaw) {
    for (const [label, amt] of [['2pct', ps.quoteRaw.p2], ['10pct', ps.quoteRaw.p10]] as const) {
      try {
        st.jup++;
        const q = await quoteSell(p.mint, amt);
        const j = q.json ?? {};
        append('quotes', { source: 'jupiter', endpoint: 'GET /swap/v2/order (no taker)', fetched_at: q.fetched_at, status: q.status,
          pool: p.address, mint: p.mint, size: label, size_basis: ps.quoteRaw.basis, inAmount: j.inAmount ?? amt, outAmount: j.outAmount ?? null,
          otherAmountThreshold: j.otherAmountThreshold ?? null, inUsdValue: j.inUsdValue ?? null, outUsdValue: j.outUsdValue ?? null,
          priceImpactPct: j.priceImpactPct ?? null, router: j.router ?? null, route: (j.routePlan ?? []).map((x: any) => x.swapInfo?.label),
          error: q.status === 200 ? (j.error ?? j.errorMessage ?? null) : String(typeof j === 'string' ? j.slice(0, 200) : JSON.stringify(j).slice(0, 200)) });
      } catch (e) { append('errors', { at: new Date().toISOString(), source: 'jupiter', pool: p.address, error: String(e) }); }
    }
  }
  ps.lastDeep = Date.now();
}

let stopping = false;
for (const sig of ['SIGTERM', 'SIGINT'] as const) process.on(sig, () => { stopping = true; log(`${sig}: saving state and exiting`); saveState(); process.exit(0); });

log(`recorder start: ${POOLS.length} pools, pool every ${POOL_EVERY_S}s, deep every ${DEEP_EVERY_S}s, cap ${CG_DAILY_CAP}/day; planned ${PLANNED_PER_DAY} CG calls/day = ${PLANNED_PER_DAY * 30}/30d (${(PLANNED_PER_DAY * 30 / MONTHLY_PLAN * 100).toFixed(1)}% of plan); state ${existsSync(STATE_FILE) ? 'resumed' : 'new'}`);
while (!stopping) {
  const t0 = Date.now();
  for (const p of POOLS) await ensureDecimals(p);
  await poolCycle();
  for (const p of POOLS) {
    const ps = st.pools[p.address];
    const hot = ps.hotUntil > Date.now();
    if (Date.now() - ps.lastDeep >= (hot ? POOL_EVERY_S : DEEP_EVERY_S) * 1000 - 5000) await deepCycle(p);
  }
  saveState();
  if (Date.now() - st.lastBudgetLog >= 3600_000) {
    st.lastBudgetLog = Date.now();
    const b = budgetLine();
    append('budget', b);
    log(`budget: ${b.cg_calls_today} CG calls today, projected ${b.projected_cg_today}/day = ${b.projected_cg_30d}/30d (${b.projected_pct_of_plan}% of plan); ${b.jup_calls_today} Jupiter`);
    saveState();
  }
  const wait = POOL_EVERY_S * 1000 - (Date.now() - t0);
  if (wait > 0) await new Promise(r => setTimeout(r, wait));
}
