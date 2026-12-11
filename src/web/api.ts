// The page's API, written once against web-standard Request/Response. Two hosts supply the Platform: the Node server
// (src/web/server.ts, `npm run dev` with your own key) and the Cloudflare Worker (worker/index.ts, the live URL), where
// the key is a Worker secret and a Durable Object holds the per-IP limits, the daily call cap and the Jupiter queue.
// The CoinGecko key never leaves the server: no route returns it, and requests carry it in a header only (lib/cg.ts).
import type { CallCounter } from '../lib/budget.ts';
import { lookupWallet, LookupError, ADDRESS_RE } from './lookup.ts';
import { quoteWhole, lpStatus, sliceLadder, sellLink, pinPool } from './bag.ts';
import { checkBag, type CachedBalance } from './check.ts';
import { EXAMPLES, isExample } from './examples.ts';
import type { AgentFeed, ApiError, BagResult, CheckResult, QuoteResult, SiteStatus, WalletResult } from './types.ts';
import type { Receipt } from '../types.ts';
import { canonicalJson, sha256HexWeb } from '../lib/canonical.ts';

export type Kind = 'wallet' | 'quote' | 'bag' | 'check';

/**
 * CoinGecko calls reserved per request kind, the true worst case with every call retried twice; unused calls are given
 * back. Wallet: balances + 3 PnL pages. Bag: token pools + liquidity events. Check: pools + liquidity events + balances.
 */
export const CG_RESERVE: Record<Kind, number> = { wallet: 12, quote: 0, bag: 6, check: 9 };
/** Most receipts one agent push may carry, and the largest body accepted. */
export const PUSH_MAX_RECEIPTS = 50;
export const PUSH_MAX_BYTES = 1_000_000;
/** The bag-details cache key includes the shown value the ladder is measured against, so one caller cannot set it for another. */
export const bagKey = (mint: string, balance_raw: string, shown_usd: number) => `bag:${mint}:${balance_raw}:${shown_usd.toFixed(2)}`;
/** How fresh a wallet lookup's balances must be for a check to reuse them instead of calling CoinGecko again. */
const REUSE_BALANCE_S = 60;

export type Admission =
  | { ok: true; counter: CallCounter; done: () => Promise<void> }
  | { ok: false; code: 'limit' | 'budget'; message: string; retry_after_s?: number };

export interface Platform {
  keyless: boolean;
  /** Per-IP limit for this kind, then reserve `cg` CoinGecko calls from the daily cap. */
  admit(ip: string, kind: Kind, cg: number): Promise<Admission>;
  cacheGet<T>(key: string): Promise<T | null>;
  /** ttl_s 0 = keep until replaced. */
  cachePut(key: string, value: unknown, ttl_s: number): Promise<void>;
  status(): Promise<Pick<SiteStatus, 'budget' | 'queue'>>;
  agentWallet: string;
  /** Bearer token the agent host uses to publish its ticks; unset = publishing is off. */
  pushToken?: string;
  timingSafeEqual(a: string, b: string): Promise<boolean>;
}

const TTL = { wallet: 60, quote: 60, bag: 60, check: 60 };
const json = (v: unknown, status = 200, extra: Record<string, string> = {}) =>
  new Response(JSON.stringify(v), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...extra } });
const fail = (code: ApiError['code'], error: string, status: number, retry_after_s?: number) =>
  json({ error, code, ...(retry_after_s ? { retry_after_s } : {}) } satisfies ApiError, status, retry_after_s ? { 'retry-after': String(retry_after_s) } : {});

const HASH_RE = /^[0-9a-f]{64}$/;
const RAW_RE = /^\d{1,30}$/;

async function storedExample(p: Platform, wallet: string): Promise<WalletResult | null> {
  return p.cacheGet<WalletResult>(`example:${wallet}`);
}

/** When a stranger's lookup is refused, show the last stored example instead, saying why (spec 3c). */
async function fallback(p: Platform, reason: 'limit' | 'budget', message: string, retry?: number): Promise<Response> {
  for (const e of EXAMPLES) {
    const ex = await storedExample(p, e.wallet);
    if (ex) return json({ ...ex, stored: { reason, message: `${message} Showing the last stored example (${e.label}) instead.` } } satisfies WalletResult);
  }
  return fail(reason, message, 429, retry);
}

export async function handleApi(req: Request, p: Platform, ip: string): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname.replace(/\/+$/, '');
  try {
    if (req.method === 'GET' && path === '/api/status') {
      const s = await p.status();
      const examples = await Promise.all(EXAMPLES.map(async e => ({ wallet: e.wallet, label: e.label, fetched_at: (await storedExample(p, e.wallet))?.fetched_at ?? null })));
      return json({ keyless: p.keyless, ...s, examples, agent_wallet: p.agentWallet } satisfies SiteStatus);
    }

    const walletMatch = path.match(/^\/api\/wallet\/([^/]+)$/);
    if (req.method === 'GET' && walletMatch) {
      const wallet = walletMatch[1];
      if (!ADDRESS_RE.test(wallet)) return fail('bad_request', 'That is not a Solana wallet address (base58, 32 to 44 characters).', 400);
      if (isExample(wallet)) {
        const ex = await storedExample(p, wallet);
        if (ex) return json({ ...ex, stored: { reason: 'example', message: 'Stored example, refreshed by the server at least every 40 minutes.' } } satisfies WalletResult);
      }
      const hit = await p.cacheGet<WalletResult>(`wallet:${wallet}`);
      if (hit) return json(hit);
      if (p.keyless) return fail('keyless', 'This server runs without a CoinGecko key, so wallet lookups are off. Add CG_API_KEY to .env and run npm run dev.', 503);
      const a = await p.admit(ip, 'wallet', CG_RESERVE.wallet);
      if (!a.ok) return fallback(p, a.code, a.message, a.retry_after_s);
      try {
        const r = await lookupWallet(wallet, { counter: a.counter });
        await p.cachePut(`wallet:${wallet}`, r, TTL.wallet);
        return json(r);
      } catch (e) {
        if (e instanceof LookupError && e.code === 'budget') {
          // Admission succeeded, so the day's cap was fine: this one request used every call it may make (retries included).
          return fail('upstream', `This lookup needed more than the ${CG_RESERVE.wallet} CoinGecko calls one request may make (CoinGecko kept failing and retries ran out). Try again in a minute.`, 503, 60);
        }
        throw e;
      } finally { await a.done(); }
    }

    if (req.method === 'GET' && path === '/api/quote') {
      const mint = url.searchParams.get('mint') ?? '';
      const amount = url.searchParams.get('amount') ?? '';
      if (!ADDRESS_RE.test(mint) || !RAW_RE.test(amount) || amount === '0') return fail('bad_request', 'mint and amount (raw integer) are required', 400);
      const key = `quote:${mint}:${amount}`;
      const hit = await p.cacheGet<QuoteResult>(key);
      if (hit) return json(hit);
      const a = await p.admit(ip, 'quote', 0);
      if (!a.ok) return fail(a.code, a.message, 429, a.retry_after_s);
      try {
        const q = await quoteWhole(mint, amount);
        if (q.ok || q.no_route) await p.cachePut(key, q, TTL.quote);
        return json(q);
      } finally { await a.done(); }
    }

    if (req.method === 'GET' && path === '/api/bag') {
      const mint = url.searchParams.get('mint') ?? '';
      const balance = url.searchParams.get('balance_raw') ?? '';
      const shown = Number(url.searchParams.get('shown_usd'));
      if (!ADDRESS_RE.test(mint) || !RAW_RE.test(balance) || balance === '0' || !(shown > 0) || !Number.isFinite(shown)) {
        return fail('bad_request', 'mint, balance_raw and shown_usd are required', 400);
      }
      const key = bagKey(mint, balance, shown);
      const hit = await p.cacheGet<BagResult>(key);
      if (hit) return json(hit);
      if (p.keyless) return fail('keyless', 'No CoinGecko key on this server.', 503);
      const a = await p.admit(ip, 'bag', CG_RESERVE.bag);
      if (!a.ok) return fail(a.code, a.message, 429, a.retry_after_s);
      try {
        const r = await bagDetails(mint, balance, shown, a.counter, await p.cacheGet<QuoteResult>(`quote:${mint}:${balance}`) ?? undefined);
        await p.cachePut(key, r, TTL.bag);
        return json(r);
      } finally { await a.done(); }
    }

    if (req.method === 'POST' && path === '/api/check') {
      let body: { wallet?: string; mint?: string; pool?: string };
      try { body = await req.json() as typeof body; } catch { return fail('bad_request', 'JSON body expected', 400); }
      if (!body || typeof body !== 'object') return fail('bad_request', 'JSON object expected', 400);
      const { wallet = '', mint = '', pool = '' } = body;
      if (![wallet, mint, pool].every(x => ADDRESS_RE.test(x))) return fail('bad_request', 'wallet, mint and pool addresses are required', 400);
      const key = `check:${wallet}:${mint}:${pool}`;
      const hit = await p.cacheGet<CheckResult>(key);
      if (hit) return json(hit);
      if (p.keyless) return fail('keyless', 'No CoinGecko key on this server.', 503);
      const a = await p.admit(ip, 'check', CG_RESERVE.check);
      if (!a.ok) return fail(a.code, a.message, 429, a.retry_after_s);
      try {
        const r = await checkBag({ wallet, mint, pool, counter: a.counter, cached: await freshBalance(p, wallet, mint) });
        await p.cachePut(key, r, TTL.check);
        return json(r);
      } finally { await a.done(); }
    }

    if (req.method === 'GET' && path === '/api/agent') {
      const feed = await p.cacheGet<AgentFeed>('agent:feed');
      return json(feed ?? { none: true, agent_wallet: { address: p.agentWallet, status: 'not yet funded' } });
    }

    const rMatch = path.match(/^\/api\/receipt\/([^/]+)$/);
    if (req.method === 'GET' && rMatch) {
      if (!HASH_RE.test(rMatch[1])) return fail('bad_request', 'a receipt hash is 64 hex characters', 400);
      const r = await p.cacheGet<Receipt>(`receipt:${rMatch[1]}`);
      return r ? json(r) : fail('not_found', 'No receipt with this hash on this server.', 404);
    }

    if (req.method === 'POST' && path === '/api/agent/push') {
      const auth = req.headers.get('authorization') ?? '';
      if (!p.pushToken || !auth.startsWith('Bearer ') || !(await p.timingSafeEqual(auth.slice(7), p.pushToken))) return fail('bad_request', 'not allowed', 403);
      if (Number(req.headers.get('content-length') ?? 0) > PUSH_MAX_BYTES) return fail('bad_request', `body over ${PUSH_MAX_BYTES} bytes`, 413);
      const text = await req.text();
      if (text.length > PUSH_MAX_BYTES) return fail('bad_request', `body over ${PUSH_MAX_BYTES} bytes`, 413);
      let body: { feed?: AgentFeed; receipts?: Record<string, Receipt> };
      try { body = JSON.parse(text) as typeof body; } catch { return fail('bad_request', 'JSON body expected', 400); }
      if (!body || typeof body !== 'object' || !body.feed || typeof body.feed !== 'object') return fail('bad_request', 'feed expected', 400);
      if (Object.keys(body.receipts ?? {}).length > PUSH_MAX_RECEIPTS) return fail('bad_request', `at most ${PUSH_MAX_RECEIPTS} receipts per push`, 413);
      // A receipt is stored only under its own hash, so the receipt page's check means what it says.
      let stored = 0;
      for (const [h, r] of Object.entries(body.receipts ?? {})) {
        if (HASH_RE.test(h) && r && typeof r === 'object' && await sha256HexWeb(canonicalJson(r)) === h) { await p.cachePut(`receipt:${h}`, r, 0); stored++; }
      }
      await p.cachePut('agent:feed', body.feed, 0);
      return json({ ok: true, receipts_stored: stored });
    }

    return fail('not_found', 'no such API route', 404);
  } catch (e) {
    console.error(JSON.stringify({ message: 'api error', path, error: e instanceof Error ? e.message : String(e) }));
    return fail('internal', 'Something went wrong on our side; try again in a minute.', 500);
  }
}

/** Expand data for one row: pinned pool, LP status, slice ladder, sell link. */
export async function bagDetails(mint: string, balance_raw: string, shown_usd: number, counter: CallCounter, whole?: QuoteResult): Promise<BagResult> {
  const pinned = await pinPool(mint, { counter });
  const lp = await lpStatus(mint, new Date(), { counter }, 'error' in pinned ? undefined : pinned);
  const slice = await sliceLadder(mint, balance_raw, shown_usd, {}, whole);
  return { mint, lp, slice, sell_link: sellLink(mint) };
}

/** Refreshes the stored example wallets (cron on the Worker, a timer on the Node server). */
/** The wallet lookup's balance for this mint, if that lookup ran under a minute ago (cached per wallet for 60 s). */
export async function freshBalance(p: Platform, wallet: string, mint: string): Promise<CachedBalance | undefined> {
  const w = await p.cacheGet<WalletResult>(`wallet:${wallet}`) ?? (isExample(wallet) ? await storedExample(p, wallet) : null);
  const row = w?.rows.find(r => r.mint === mint);
  if (!w?.balances_meta || !row || (Date.now() - Date.parse(w.balances_meta.as_of)) / 1000 > REUSE_BALANCE_S) return undefined;
  return { amount_raw: row.balance_raw, decimals: row.decimals, meta: w.balances_meta };
}

/** Refreshes the stored example wallets; `only` picks some of them (the Worker's cron does one per run, alternating). */
export async function refreshExamples(p: Platform, counterFor: (n: number) => Promise<{ counter: CallCounter; done: () => Promise<void> } | null>,
  only: readonly { wallet: string }[] = EXAMPLES) {
  for (const e of only) {
    const c = await counterFor(CG_RESERVE.wallet + CG_RESERVE.bag);
    if (!c) return;
    try {
      const r = await lookupWallet(e.wallet, { counter: c.counter });
      const quotes: Record<string, QuoteResult> = {};
      for (const row of r.rows) {
        const q = await quoteWhole(row.mint, row.balance_raw);
        quotes[row.mint] = q;
        if (q.ok || q.no_route) await p.cachePut(`quote:${row.mint}:${row.balance_raw}`, q, TTL.quote);
      }
      // The first row's expand data too, so the example opens without waiting.
      const top = r.rows[0];
      if (top) await p.cachePut(bagKey(top.mint, top.balance_raw, top.shown_usd), await bagDetails(top.mint, top.balance_raw, top.shown_usd, c.counter, quotes[top.mint]), 25 * 60);
      await p.cachePut(`example:${e.wallet}`, { ...r, quotes } satisfies WalletResult, 0);
      console.log(JSON.stringify({ message: 'example refreshed', wallet: e.wallet, rows: r.rows.length }));
    } catch (err) {
      console.error(JSON.stringify({ message: 'example refresh failed', wallet: e.wallet, error: err instanceof Error ? err.message : String(err) }));
    } finally { await c.done(); }
  }
}
