// Local host for the page: `npm run dev` (with CG_API_KEY in .env) or `npm run replay` (keyless: the agent page and
// the replay work; wallet lookups say a key is needed). Serves the built page from web/dist and the API from api.ts.
// Same routes and limits as the Cloudflare Worker; the daily budget is the CLI's file counter (state/).
import { createServer, type IncomingMessage } from 'node:http';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { extname, join, normalize } from 'node:path';
import { timingSafeEqual as tse } from 'node:crypto';
import { handleApi, type Platform } from './api.ts';
import { MemoryLimiter, SITE_DAILY_CAP, ipKey } from './limits.ts';
import { buildReplayData } from './replay-data.ts';
import { fileCounter } from '../lib/budget.ts';
import { hasCgKey } from '../lib/cg.ts';
import { AGENT_WALLET } from './agent-wallet.ts';

if (existsSync('.env')) process.loadEnvFile('.env');
if (!process.env.CG_KEY && process.env.CG_API_KEY) process.env.CG_KEY = process.env.CG_API_KEY;

const PORT = Number(process.env.PORT || 8787);
const DIST = new URL('../../web/dist/', import.meta.url).pathname;
const budget = Number(process.env.CG_DAILY_CALL_BUDGET || SITE_DAILY_CAP);
const counter = fileCounter(undefined, budget);
const limiter = new MemoryLimiter();
const cache = new Map<string, { v: unknown; exp: number }>();

const platform: Platform = {
  keyless: !hasCgKey(),
  async admit(ip, kind, cg) {
    const l = limiter.hit(ipKey(ip), kind);
    if (!l.ok) return { ok: false, code: 'limit', message: l.message, retry_after_s: l.retry_after_s };
    if (cg > 0 && counter.used() + cg > budget) return { ok: false, code: 'budget', message: `Today's CoinGecko budget on this server is used up (${counter.used()} of ${budget}).` };
    return { ok: true, counter, done: async () => {} };
  },
  async cacheGet<T>(k: string) { const e = cache.get(k); if (!e) return null; if (e.exp && e.exp < Date.now()) { cache.delete(k); return null; } return e.v as T; },
  async cachePut(k, v, ttl) { cache.set(k, { v, exp: ttl ? Date.now() + ttl * 1000 : 0 }); },
  async status() { return { budget: { used: counter.used(), cap: budget, public_cap: budget, day: new Date().toISOString().slice(0, 10) }, queue: { waiting: 0, gap_ms: process.env.JUP_API_KEY ? 1100 : 2200 } }; },
  agentWallet: process.env.AGENT_WALLET || AGENT_WALLET,
  pushToken: process.env.EXITPLAN_PUSH_TOKEN || undefined,
  async timingSafeEqual(a, b) { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && tse(x, y); },
};

const TYPES: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.txt': 'text/plain' };

async function toRequest(req: IncomingMessage): Promise<Request> {
  const chunks: Buffer[] = [];
  if (req.method === 'POST') for await (const c of req) { chunks.push(c as Buffer); if (chunks.reduce((n, b) => n + b.length, 0) > 2_000_000) break; }
  return new Request(`http://localhost${req.url}`, { method: req.method, headers: req.headers as Record<string, string>,
    ...(req.method === 'POST' ? { body: Buffer.concat(chunks) } : {}) });
}

console.log('building the replay data from the fixture (keyless)...');
const replayJson = JSON.stringify(await buildReplayData());

createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://localhost');
  if (url.pathname.startsWith('/api/')) {
    const r = await handleApi(await toRequest(req), platform, req.socket.remoteAddress ?? 'local');
    res.writeHead(r.status, Object.fromEntries(r.headers));
    res.end(Buffer.from(await r.arrayBuffer()));
    return;
  }
  if (url.pathname === '/data/replay.json') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(replayJson); return; }
  if (!existsSync(DIST + 'index.html')) { res.writeHead(503, { 'content-type': 'text/plain' }); res.end('The page is not built yet: run npm run build:web'); return; }
  const rel = normalize(decodeURIComponent(url.pathname)).replace(/^(\.\.[/\\])+/, '');
  let file = join(DIST, rel);
  if (!file.startsWith(DIST) || !existsSync(file) || statSync(file).isDirectory()) file = DIST + 'index.html'; // single-page app routes
  res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream' });
  res.end(readFileSync(file));
}).listen(PORT, () => {
  console.log(`Exit Plan at http://localhost:${PORT}  (${platform.keyless ? 'KEYLESS: replay and agent page only; put CG_API_KEY in .env for wallet lookups' : 'CoinGecko key loaded from the environment; it stays on this server'})`);
});
