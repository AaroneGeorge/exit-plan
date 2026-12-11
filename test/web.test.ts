// The page's API and wallet rows (spec 3, 3c): validation, keyless and limit paths, honest null cases, hash parity.
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { sample } from './helpers.ts';

const queue: unknown[] = [];
vi.mock('../src/lib/envelope.ts', async (orig) => ({
  ...(await orig<typeof import('../src/lib/envelope.ts')>()),
  cgFetch: vi.fn(async () => queue.shift()),
}));

const { lookupWallet } = await import('../src/web/lookup.ts');
const { handleApi } = await import('../src/web/api.ts');
const { MemoryLimiter, IP_LIMITS } = await import('../src/web/limits.ts');
const { canonicalJson, sha256HexWeb } = await import('../src/lib/canonical.ts');
const { receiptHash } = await import('../src/engine/store.ts');
type Platform = import('../src/web/api.ts').Platform;

const ok = (name: string) => ({ ok: true, env: sample(name) });
const MER_WALLET = 'ArTbfyWWNBLkDhU2ar8RBEPDHkEv6jVWJTwxjDnVYnMX';
const LINDY_WALLET = 'GELC1pQXrrEDvJc9YVcKVQo7LQogCZVCma7oC8rDFghS';

beforeEach(() => { queue.length = 0; });

describe('wallet rows', () => {
  it('uses CoinGecko value_usd when present, leaves out SOL and USDC, and says "unknown" cost when PnL has no buy', async () => {
    queue.push(ok('cg-wallet-balances.json'), ok('cg-wallet-pnl.json'));
    const r = await lookupWallet(MER_WALLET);
    expect(r.rows.map(x => x.symbol)).toEqual(['MER']);
    expect(r.rows[0].shown_source).toBe('coingecko');
    expect(r.rows[0].shown_usd).toBeCloseTo(5042.41, 1);
    expect(r.rows[0].paid_usd).toBeNull(); // MER is not in the PnL token list: received, not bought
    expect(r.rest.excluded_stables).toBe(2);
    expect(r.rest.sentence).toContain('SOL or stablecoin');
  });

  it('computes shown = price x balance and labels it ours when CoinGecko returns no value', async () => {
    queue.push(ok('cg-wallet-balances-null-value.json'), { ok: false, error: { kind: 'http', message: '500' } });
    const r = await lookupWallet(LINDY_WALLET);
    const row = r.rows.find(x => x.symbol === 'LINDY')!;
    expect(row.value_usd).toBeNull();
    expect(row.shown_source).toBe('ours');
    expect(row.shown_usd).toBeCloseTo(row.price_usd * Number(row.balance), 6);
    expect(row.paid_usd).toBeNull();
    expect(r.pnl_pages).toBe(0); // PnL failed: the cost column stays unknown, the row still stands
  });
});

describe('limits', () => {
  it('allows the 10-minute quota, then refuses with a retry time, and resets in the next window', () => {
    const l = new MemoryLimiter();
    const t = Date.UTC(2026, 11, 11, 10, 0, 0);
    for (let i = 0; i < IP_LIMITS.check.per10min; i++) expect(l.hit('ip', 'check', t).ok).toBe(true);
    const no = l.hit('ip', 'check', t);
    expect(no.ok).toBe(false);
    if (!no.ok) expect(no.retry_after_s).toBe(600);
    expect(l.hit('other-ip', 'check', t).ok).toBe(true);
    expect(l.hit('ip', 'check', t + 600_000).ok).toBe(true);
  });
});

function platform(over: Partial<Platform> = {}, cache: Record<string, unknown> = {}): Platform {
  return {
    keyless: false, agentWallet: 'HX9msva8jJaJpgNy1iztP19GNZRB3agzTvevrDsRKrid', pushToken: 'secret-token',
    admit: async () => ({ ok: false, code: 'limit', message: 'Too many requests.', retry_after_s: 60 }),
    cacheGet: async <T>(k: string) => (cache[k] as T) ?? null,
    cachePut: async (k, v) => { cache[k] = v; },
    status: async () => ({ budget: { used: 0, cap: 3000, public_cap: 2400, day: '2026-12-11' }, queue: { waiting: 0 } } as never),
    timingSafeEqual: async (a, b) => a === b,
    ...over,
  };
}
const call = (p: Platform, path: string, init?: RequestInit) => handleApi(new Request(`http://x${path}`, init), p, '1.2.3.4');

describe('API', () => {
  it('rejects a malformed address, a null check body and an unknown route', async () => {
    const p = platform();
    expect((await call(p, '/api/wallet/not-an-address')).status).toBe(400);
    expect((await call(p, '/api/check', { method: 'POST', body: 'null' })).status).toBe(400);
    expect((await call(p, '/api/check', { method: 'POST', body: '{' })).status).toBe(400);
    expect((await call(p, '/api/receipt/xyz')).status).toBe(400);
    expect((await call(p, '/api/nope')).status).toBe(404);
  });

  it('says wallet lookups are off without a key, and never calls CoinGecko', async () => {
    const r = await call(platform({ keyless: true }), `/api/wallet/${MER_WALLET}`);
    expect(r.status).toBe(503);
    expect((await r.json() as any).code).toBe('keyless');
    expect(queue.length).toBe(0);
  });

  it('falls back to the stored example, saying why, when a visitor hits the limit', async () => {
    const stored = { wallet: LINDY_WALLET, fetched_at: '2026-12-11T10:00:00Z', rows: [], pnl_pages: 0, rest: { not_analysed: 0, no_price: 0, excluded_stables: 0, sentence: '' } };
    const r = await call(platform({}, { [`example:${LINDY_WALLET}`]: stored }), '/api/wallet/9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin');
    const body = await r.json() as any;
    expect(r.status).toBe(200);
    expect(body.stored.reason).toBe('limit');
    expect(body.stored.message).toContain('Showing the last stored example');
  });

  it('stores pushed receipts only under their own hash, and only with the token', async () => {
    const cache: Record<string, unknown> = {};
    const p = platform({}, cache);
    const r = { a: 1, b: [2, 3] };
    const good = await sha256HexWeb(canonicalJson(r));
    const bad = 'f'.repeat(64);
    const push = (auth: string) => call(p, '/api/agent/push', { method: 'POST', headers: { authorization: auth }, body: JSON.stringify({ feed: { ticks: [] }, receipts: { [good]: r, [bad]: r } }) });
    expect((await push('Bearer wrong')).status).toBe(403);
    const res = await (await push("Bearer secret-token")).json() as any;
    expect(res.receipts_stored).toBe(1);
    expect(cache[`receipt:${good}`]).toEqual(r);
    expect(cache[`receipt:${bad}`]).toBeUndefined();
  });
});

describe('receipt hash in the browser', () => {
  it('Web Crypto over canonical JSON equals the engine hash for every replay receipt', async () => {
    const { buildReplayData } = await import('../src/web/replay-data.ts');
    const d = await buildReplayData();
    const entries = Object.entries(d.receipts);
    expect(entries.length).toBeGreaterThan(0);
    for (const [h, r] of entries) {
      expect(receiptHash(r)).toBe(h);
      expect(await sha256HexWeb(canonicalJson(r))).toBe(h);
    }
  }, 60_000);
});
