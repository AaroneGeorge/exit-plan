// Spike helper: one CoinGecko GET, saved raw to spike/raw/<name>.json, one summary line printed,
// and a line appended to spike/raw/calls.log. Usage: node spike/cg.ts <name> <path> [<name> <path> ...]
import { appendFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { cgGet, assertNoKey } from '../src/lib/cg.ts';

const args = process.argv.slice(2);
if (args.length < 2 || args.length % 2) { console.error('usage: cg.ts <name> <path> [<name> <path> ...]'); process.exit(2); }
const dir = new URL('./raw/', import.meta.url).pathname;
mkdirSync(dir, { recursive: true });

for (let i = 0; i < args.length; i += 2) {
const name = args[i], path = args[i + 1];
const r = await cgGet(path);
const out = JSON.stringify({ path: r.path, status: r.status, ms: r.ms, bytes: r.bytes, fetched_at: r.fetched_at,
  headers: r.headers, body: r.json ?? r.text }, null, 1);
assertNoKey(out);
writeFileSync(dir + name + '.json', out);
const line = `${r.fetched_at} ${r.status} ${r.ms}ms ${r.bytes}B ${r.path}`;
appendFileSync(dir + 'calls.log', line + '\n');
console.log(line, JSON.stringify(r.headers));
}
