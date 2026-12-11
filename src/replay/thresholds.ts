// Tuned numbers from the recorder's own data (spec 5c "Two sources agree", spec 13 stage 2). Read-only on
// recorder/data and recorder/state; writes config/thresholds.json. Keyless, no network. Re-run before arming.
//   node src/replay/thresholds.ts [--dry]
// 1. Price tolerance per pool: the 95th percentile of |1 - Jupiter implied price / CoinGecko price| over the
//    recorder's 2%-of-reserve quotes, plus 2 points, floor 5% (formula from spec 5c; the formula itself is a guess).
// 2. LP threshold for the demo plan: the highest net-removal share (60-minute window) that occurred at least twice,
//    counting overlapping windows once.
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { thresholdsFile, type Thresholds } from '../engine/config.ts';
const THRESHOLDS_FILE = thresholdsFile();
import { DEFAULT_PRICE_TOLERANCE_PCT } from '../engine/gate.ts';

const REC = new URL('../../recorder/', import.meta.url).pathname;
const rows = (kind: string) => readdirSync(REC + 'data').filter(f => f.startsWith(`${kind}-`) && f.endsWith('.jsonl')).sort()
  .flatMap(f => readFileSync(`${REC}data/${f}`, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)));
const state = existsSync(REC + 'state/state.json') ? JSON.parse(readFileSync(REC + 'state/state.json', 'utf8')) : { pools: {} };
const poolsCfg: { name: string; address: string; dex: string }[] = JSON.parse(readFileSync(REC + 'pools.json', 'utf8')).pools;

export function percentile(xs: number[], p: number): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const idx = Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1));
  return s[idx];
}
const r2 = (n: number) => Math.round(n * 100) / 100;

const poolRows = rows('pools');
const quoteRows = rows('quotes').filter(q => q.status === 200 && q.outAmount && !q.error);
const eventRows = rows('events');

// Nearest pool snapshot at or before t (within 180 s: the recorder polls pools every 120 s).
function snapAt(pool: string, t: number, maxGapS = 180) {
  let best: any = null;
  for (const r of poolRows) {
    if (r.pool !== pool) continue;
    const rt = Date.parse(r.fetched_at);
    if (rt <= t + 5000 && t - rt <= maxGapS * 1000 && (!best || rt > Date.parse(best.fetched_at))) best = r;
  }
  return best;
}

const byPool: Thresholds['price_tolerance_pct']['by_pool'] = {};
const report: string[] = [];
for (const p of poolsCfg) {
  const dec = state.pools[p.address]?.decimals;
  const diffs: Record<string, number[]> = { '2pct': [], '10pct': [] };
  for (const q of quoteRows.filter(x => x.pool === p.address)) {
    const snap = snapAt(p.address, Date.parse(q.fetched_at));
    const cg = Number(snap?.base_token_price_usd);
    if (!snap || !(cg > 0) || dec === undefined) continue;
    const implied = (Number(q.outAmount) / 1e6) / (Number(q.inAmount) / 10 ** dec);
    diffs[q.size]?.push(Math.abs(1 - implied / cg) * 100);
  }
  const p95 = percentile(diffs['2pct'], 95);
  const pct = p95 === null ? DEFAULT_PRICE_TOLERANCE_PCT : Math.max(5, Math.ceil((p95 + 2) * 2) / 2);
  byPool[p.address] = { pct, samples: diffs['2pct'].length, p95_diff_pct: p95 === null ? null : r2(p95),
    reason: p95 === null ? 'no recorded quotes: spec default' : `p95 ${r2(p95)}% over ${diffs['2pct'].length} quotes at 2% of the reserve, +2 points, floor 5%` };
  report.push(`${p.name.padEnd(18)} tolerance ${String(pct).padStart(5)}%  (2% size: n=${diffs['2pct'].length}, median ${r2(percentile(diffs['2pct'], 50) ?? NaN)}%, p95 ${r2(p95 ?? NaN)}%;`
    + ` 10% size: median ${r2(percentile(diffs['10pct'], 50) ?? NaN)}%, p95 ${r2(percentile(diffs['10pct'], 95) ?? NaN)}%)`);
}

// LP removals: net share per removal over a 60-minute window, reserve from the nearest snapshot.
interface Episode { pool: string; name: string; at: string; net_usd: number; reserve_usd: number; share_pct: number; reserve_basis: string }
const episodes: Episode[] = [];
const firstSnap = new Map<string, any>();
for (const r of poolRows) if (!firstSnap.has(r.pool)) firstSnap.set(r.pool, r);
for (const p of poolsCfg) {
  const evs = eventRows.filter(e => e.pool === p.address).sort((a, b) => Date.parse(a.block_timestamp) - Date.parse(b.block_timestamp));
  let lastEnd = -Infinity; let cur: Episode | null = null;
  for (const e of evs.filter(x => x.kind === 'remove')) {
    const t = Date.parse(e.block_timestamp);
    const win = evs.filter(x => { const xt = Date.parse(x.block_timestamp); return xt > t - 3600_000 && xt <= t; });
    const net = win.reduce((s, x) => s + (x.kind === 'remove' ? 1 : -1) * Number(x.volume_in_usd ?? 0), 0);
    const snap = snapAt(p.address, t, 600);
    const reserve = Number((snap ?? firstSnap.get(p.address))?.reserve_in_usd);
    if (!(reserve > 0) || net <= 0) continue;
    const ep: Episode = { pool: p.address, name: p.name, at: e.block_timestamp, net_usd: r2(net), reserve_usd: r2(reserve),
      share_pct: r2(net / (reserve + net) * 100),
      reserve_basis: snap ? 'recorded snapshot within 10 min' : `first recorded reserve (${firstSnap.get(p.address)?.fetched_at}); the event is older than the recorder` };
    // Overlapping windows are one episode: keep its largest share.
    if (cur && t - lastEnd < 3600_000) { if (ep.share_pct > cur.share_pct) Object.assign(cur, ep); }
    else { cur = ep; episodes.push(cur); }
    lastEnd = t;
  }
}
const shares = episodes.map(e => e.share_pct).sort((a, b) => b - a);
const second = shares.length >= 2 ? Math.floor(shares[1]) : null;

const out: Thresholds = {
  computed_at: new Date().toISOString(),
  price_tolerance_pct: { default: DEFAULT_PRICE_TOLERANCE_PCT, by_pool: byPool },
  lp_removed_demo_pct: { value: second,
    reason: second === null ? 'fewer than two removal episodes recorded'
      : `second-largest net-removal share among ${episodes.length} episodes across the recorder pools (the highest share that occurred at least twice), rounded down; `
      + 'reserve for events older than the recorder is approximated by the first recorded reserve' },
};

console.log(`recorder data: ${poolRows.length} pool snapshots, ${quoteRows.length} quotes, ${eventRows.length} liquidity events (${eventRows.filter(e => !e.backlog).length} seen live)`);
console.log('\nTwo-sources price tolerance (Jupiter implied vs CoinGecko pool price):');
for (const l of report) console.log('  ' + l);
console.log('\nLP removal episodes (net removed in 60 min / (reserve + net)):');
for (const e of [...episodes].sort((a, b) => b.share_pct - a.share_pct)) console.log(`  ${e.name.padEnd(18)} ${e.at}  $${e.net_usd} of $${e.reserve_usd} = ${e.share_pct}%  [${e.reserve_basis.startsWith('recorded') ? 'reserve recorded' : 'reserve approximated'}]`);
console.log(`\nlp_removed demo threshold: ${second ?? 'n/a'}% (${out.lp_removed_demo_pct!.reason})`);
const seenLags = eventRows.filter(e => !e.backlog).map(e => e.seen_lag_s);
console.log(`liquidity events seen live: ${seenLags.length}, seen_lag_s ${JSON.stringify(seenLags)} (includes up to 360 s of poll interval)`);
if (!process.argv.includes('--dry')) { writeFileSync(THRESHOLDS_FILE, JSON.stringify(out, null, 2) + '\n'); console.log(`wrote ${THRESHOLDS_FILE}`); }
