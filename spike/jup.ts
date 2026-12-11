// Spike helper: Jupiter keyless calls, saved to spike/raw/<name>.json.
// Usage: node spike/jup.ts <name> <order|build> key=value [key=value ...]
import { writeFileSync, appendFileSync } from 'node:fs';
import { jupGet } from '../src/lib/jup.ts';

const [name, ep, ...kv] = process.argv.slice(2);
const params = Object.fromEntries(kv.map(s => { const i = s.indexOf('='); return [s.slice(0, i), s.slice(i + 1)]; }));
const r = await jupGet('/' + ep, params);
const dir = new URL('./raw/', import.meta.url).pathname;
writeFileSync(dir + name + '.json', JSON.stringify(r, null, 1));
const line = `${r.fetched_at} JUP ${r.status} ${r.ms}ms ${r.bytes}B ${r.url}`;
appendFileSync(dir + 'calls.log', line + '\n');
console.log(line, JSON.stringify(r.headers));
