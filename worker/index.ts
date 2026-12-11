// Cloudflare host for the Exit Plan page. Static files are served by the assets binding; /api/* runs here.
// The CoinGecko key is the Worker secret CG_API_KEY: it is read on the server only and sent to CoinGecko in a header.
import { DurableObject } from 'cloudflare:workers';
import { handleApi, refreshExamples, type Platform } from '../src/web/api.ts';
import { IP_LIMITS, PUBLIC_CG_PER_10MIN, PUBLIC_DAILY_CAP, SITE_DAILY_CAP, ipKey, utcDay } from '../src/web/limits.ts';
import { EXAMPLES } from '../src/web/examples.ts';
import type { Kind } from '../src/web/api.ts';
import { memoryCounter } from '../src/lib/budget.ts';
import { setCgKeyProvider } from '../src/lib/cg.ts';
import { setJupGate } from '../src/lib/envelope.ts';

/** Jupiter's keyless limit is 0.5 requests a second for everyone using this site together (spec 3c). */
const JUP_GAP_MS = 2200;
/** Longer than this in the queue and a quote is refused ("busy") instead of hanging. */
const JUP_MAX_WAIT_MS = 45_000;

/** On success, where the reservation was booked, so the refund goes back to the same day and window. */
type Admit = { ok: true; day: string; w: number } | { ok: false; code: 'limit' | 'budget'; message: string; retry_after_s?: number };

/**
 * One global instance on purpose: the daily call cap and the Jupiter queue are global facts, and the cap must be
 * checked and taken in one atomic step. SQL calls are synchronous, so each method below runs without interleaving.
 */
export class Gate extends DurableObject<Env> {
  private nextJupAt = 0;
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS counters (day TEXT NOT NULL, k TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (day, k))');
      this.ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS cache (k TEXT PRIMARY KEY, v TEXT NOT NULL, exp INTEGER NOT NULL)');
    });
  }

  private get(day: string, k: string): number {
    const r = this.ctx.storage.sql.exec<{ n: number }>('SELECT n FROM counters WHERE day = ? AND k = ?', day, k).toArray();
    return r[0]?.n ?? 0;
  }
  private add(day: string, k: string, n: number): void {
    this.ctx.storage.sql.exec('INSERT INTO counters (day, k, n) VALUES (?, ?, ?) ON CONFLICT (day, k) DO UPDATE SET n = n + excluded.n', day, k, n);
  }

  /** Per-IP limit for `kind`, then reserve `cg` CoinGecko calls. Visitors stop at the public cap; the cron may use the rest. */
  admit(ipHash: string, kind: Kind | 'system', cg: number): Admit {
    const now = Date.now();
    const day = utcDay(new Date(now));
    if (kind !== 'system') {
      const lim = IP_LIMITS[kind];
      const w = Math.floor(now / 600_000);
      const dk = `ip:${kind}:${ipHash}`, wk = `ipw:${kind}:${ipHash}:${w}`;
      if (this.get(day, dk) >= lim.perDay) return { ok: false, code: 'limit', message: `Daily limit reached for this kind of request (${lim.perDay} a day per visitor).`, retry_after_s: 3600 };
      if (this.get(day, wk) >= lim.per10min) return { ok: false, code: 'limit', message: `Too many requests: ${lim.per10min} per 10 minutes per visitor.`, retry_after_s: Math.ceil(((w + 1) * 600_000 - now) / 1000) };
      this.add(day, dk, 1); this.add(day, wk, 1);
    }
    const w = Math.floor(now / 600_000);
    if (cg > 0) {
      const used = this.get(day, 'cg');
      const cap = kind === 'system' ? SITE_DAILY_CAP : PUBLIC_DAILY_CAP;
      if (used + cg > cap) return { ok: false, code: 'budget', message: `The site's daily CoinGecko budget is used up (${used} of ${cap} calls today; it resets at 00:00 UTC).` };
      if (kind !== 'system') {
        const recent = this.get(day, `cgw:${w}`);
        if (recent + cg > PUBLIC_CG_PER_10MIN) {
          return { ok: false, code: 'limit', message: `The site is busy: visitors used ${recent} CoinGecko calls in the last few minutes (limit ${PUBLIC_CG_PER_10MIN} per 10 minutes).`,
            retry_after_s: Math.ceil(((w + 1) * 600_000 - now) / 1000) };
        }
        this.add(day, `cgw:${w}`, cg);
      }
      this.add(day, 'cg', cg);
    }
    return { ok: true, day, w };
  }

  /** Gives back reserved calls that were not made, to the day and 10-minute window they were reserved in. */
  refund(n: number, day: string, w: number): void {
    if (n <= 0) return;
    this.add(day, 'cg', -n);
    if (this.get(day, `cgw:${w}`) > 0) this.add(day, `cgw:${w}`, -n);
  }

  /** The next Jupiter slot: how long this request waits, and how many are queued ahead of it. */
  jupSlot(): { wait_ms: number; ahead: number } {
    const now = Date.now();
    const at = Math.max(now, this.nextJupAt);
    const wait = at - now;
    if (wait > JUP_MAX_WAIT_MS) return { wait_ms: -1, ahead: Math.round(wait / JUP_GAP_MS) };
    this.nextJupAt = at + JUP_GAP_MS;
    return { wait_ms: wait, ahead: Math.round(wait / JUP_GAP_MS) };
  }

  cacheGet(k: string): string | null {
    const r = this.ctx.storage.sql.exec<{ v: string; exp: number }>('SELECT v, exp FROM cache WHERE k = ?', k).toArray()[0];
    if (!r) return null;
    if (r.exp && r.exp < Date.now()) { this.ctx.storage.sql.exec('DELETE FROM cache WHERE k = ?', k); return null; }
    return r.v;
  }
  cachePut(k: string, v: string, ttl_s: number): void {
    this.ctx.storage.sql.exec('INSERT INTO cache (k, v, exp) VALUES (?, ?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v, exp = excluded.exp',
      k, v, ttl_s ? Date.now() + ttl_s * 1000 : 0);
  }

  status(): { used: number; waiting: number } {
    return { used: this.get(utcDay(), 'cg'), waiting: Math.max(0, Math.round((this.nextJupAt - Date.now()) / JUP_GAP_MS)) };
  }

  /** Drops yesterday's counters and expired cache rows (keeps the agent feed and receipts, which never expire). */
  prune(): void {
    this.ctx.storage.sql.exec('DELETE FROM counters WHERE day < ?', utcDay(new Date(Date.now() - 2 * 86400_000)));
    this.ctx.storage.sql.exec('DELETE FROM cache WHERE exp > 0 AND exp < ?', Date.now());
  }
}

const gate = (env: Env) => env.GATE.get(env.GATE.idFromName('global'));
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

/** Wires the shared engine code to this Worker's secret and queue. Uses env only, never another request's objects. */
function wire(env: Env): void {
  setCgKeyProvider(() => env.CG_API_KEY);
  setJupGate(async () => {
    const s = await gate(env).jupSlot();
    if (s.wait_ms < 0) throw new Error(`Jupiter queue is full (${s.ahead} requests ahead); try again in a minute`);
    if (s.wait_ms > 0) await sleep(s.wait_ms);
  });
}

async function ipHash(ip: string, secret: string): Promise<string> {
  // Only a keyed hash of the visitor's address (IPv6 by its /64) is stored, never the address. The key is a Worker
  // secret, so the stored value cannot be reversed by hashing every possible address; the day changes it daily.
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const d = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${utcDay()}|${ipKey(ip)}`));
  return [...new Uint8Array(d)].slice(0, 12).map(b => b.toString(16).padStart(2, '0')).join('');
}

function platform(env: Env): Platform {
  const g = gate(env);
  return {
    keyless: !env.CG_API_KEY,
    async admit(ip, kind, cg) {
      const a = await g.admit(ip, kind, cg);
      if (!a.ok) return a;
      const counter = memoryCounter(cg);
      return { ok: true, counter, done: async () => { if (cg > 0) await g.refund(cg - counter.used(), a.day, a.w); } };
    },
    async cacheGet<T>(k: string) { const v = await g.cacheGet(k); return v === null ? null : JSON.parse(v) as T; },
    async cachePut(k, v, ttl) { await g.cachePut(k, JSON.stringify(v), ttl); },
    async status() {
      const s = await g.status();
      return { budget: { used: s.used, cap: SITE_DAILY_CAP, public_cap: PUBLIC_DAILY_CAP, day: utcDay() }, queue: { waiting: s.waiting, gap_ms: JUP_GAP_MS } };
    },
    agentWallet: env.AGENT_WALLET,
    pushToken: env.EXITPLAN_PUSH_TOKEN || undefined,
    async timingSafeEqual(a, b) {
      const x = new TextEncoder().encode(a), y = new TextEncoder().encode(b);
      return x.byteLength === y.byteLength && crypto.subtle.timingSafeEqual(x, y);
    },
  };
}

export default {
  async fetch(req, env) {
    wire(env);
    const ip = await ipHash(req.headers.get('cf-connecting-ip') ?? 'unknown', env.IP_HASH_KEY);
    return handleApi(req, platform(env), ip);
  },
  async scheduled(_ctrl, env, ctx) {
    wire(env);
    const g = gate(env);
    const p = platform(env);
    ctx.waitUntil((async () => {
      await g.prune();
      if (!env.CG_API_KEY) return;
      // One example per run, alternating, to keep each run's CPU time small (each stays under 40 minutes old).
      const turn = Math.floor(Date.now() / (20 * 60_000)) % EXAMPLES.length;
      await refreshExamples(p, async n => {
        const a = await g.admit('cron', 'system', n);
        if (!a.ok) { console.error(JSON.stringify({ message: 'example refresh skipped', reason: a.message })); return null; }
        const counter = memoryCounter(n);
        return { counter, done: async () => { await g.refund(n - counter.used(), a.day, a.w); } };
      }, [EXAMPLES[turn]]);
    })());
  },
} satisfies ExportedHandler<Env>;
