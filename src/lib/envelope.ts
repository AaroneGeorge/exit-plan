// One fetch wrapper for all three sources (spec 5b step 1, 5c "HTTP and schema"): counts the call, times out after
// 5 s, retries at most twice (429: waits for Retry-After), validates with zod and returns the value inside an
// Envelope with the sha256 of the raw body. The CoinGecko key goes in a header only, through src/lib/cg.ts.
import type { z } from 'zod';
import { cgGet } from './cg.ts';
import { sha256Hex } from './hash.ts';
import { BudgetSpent, type CallCounter } from './budget.ts';
import type { Envelope, Fetched, FetchError, Source } from '../types.ts';

export const TIMEOUT_MS = 5000;
export const MAX_RETRIES = 2;
const MAX_RETRY_AFTER_S = 20;

interface RawResponse { status: number; text: string; retryAfter?: string | null; fetched_at: string }
export interface FetchOpts { counter?: CallCounter; tag?: string; label?: string; sleep?: (ms: number) => Promise<void> }

const realSleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

/** Shared retry, schema and envelope logic; `doFetch` performs one HTTP attempt. */
export async function enveloped<S extends z.ZodTypeAny>(
  source: Source, endpoint: string, request: string, schema: S,
  doFetch: () => Promise<RawResponse>, opts: FetchOpts = {},
): Promise<Fetched<z.infer<S>>> {
  const sleep = opts.sleep ?? realSleep;
  const fail = (kind: FetchError['kind'], message: string, status?: number): Fetched<never> =>
    ({ ok: false, error: { kind, source, endpoint, request, status, message, at: new Date().toISOString() } });
  let last: Fetched<never> | null = null;
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    if (opts.counter) {
      try { opts.counter.take(opts.tag ?? source); } catch (e) {
        if (e instanceof BudgetSpent) return fail('budget', e.message);
        throw e;
      }
    }
    let r: RawResponse;
    try { r = await doFetch(); } catch (e) {
      const timeout = e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError');
      last = fail(timeout ? 'timeout' : 'network', timeout ? `no answer in ${TIMEOUT_MS} ms` : String(e));
      await sleep(500);
      continue;
    }
    if (r.status === 429) {
      const wait = Math.min(Number(r.retryAfter ?? 2) || 2, MAX_RETRY_AFTER_S);
      last = fail('http', `429 rate limited (waited ${wait}s)`, 429);
      await sleep(wait * 1000);
      continue;
    }
    if (r.status >= 500) { last = fail('http', `HTTP ${r.status}`, r.status); await sleep(500); continue; }
    if (r.status !== 200) return fail('http', `HTTP ${r.status}: ${r.text.slice(0, 160)}`, r.status);
    let json: unknown;
    try { json = JSON.parse(r.text); } catch { return fail('schema', 'body is not JSON', r.status); }
    const parsed = schema.safeParse(json);
    if (!parsed.success) {
      const i = parsed.error.issues[0];
      return fail('schema', `schema: ${i.path.join('.') || '(root)'}: ${i.message}`, r.status);
    }
    const env: Envelope<z.infer<S>> = { value: parsed.data, source, endpoint, request, fetched_at: r.fetched_at,
      as_of: r.fetched_at, body_sha256: sha256Hex(r.text), status: r.status, ...(opts.label ? { label: opts.label } : {}) };
    return { ok: true, env };
  }
  return last!;
}

/** CoinGecko Pro (onchain). `path` is the concrete path+query; `endpoint` the templated one for display. */
export function cgFetch<S extends z.ZodTypeAny>(path: string, endpoint: string, schema: S, opts: FetchOpts = {}) {
  return enveloped('coingecko', endpoint, path, schema, async () => {
    const r = await cgGet(path, TIMEOUT_MS);
    return { status: r.status, text: r.text, retryAfter: r.headers['retry-after'], fetched_at: r.fetched_at };
  }, { tag: 'cg', ...opts });
}

// Jupiter keyless limit is 0.5 requests/s (1/s with the free key); one shared pacer per process.
export const JUP_BASE = 'https://api.jup.ag/swap/v2';
let jupLast = 0;
const jupKey = () => (typeof process !== 'undefined' ? process.env?.JUP_API_KEY : undefined);
const jupGap = () => (jupKey() ? 1100 : 2200);
/** Waits for this process's next Jupiter slot. A host with many processes (the Worker) replaces it with a shared queue. */
let jupGate: () => Promise<void> = async () => {
  const wait = jupLast + jupGap() - Date.now();
  if (wait > 0) await realSleep(wait);
  jupLast = Date.now();
};
export function setJupGate(g: () => Promise<void>): void { jupGate = g; }

export function jupFetch<S extends z.ZodTypeAny>(path: '/order' | '/build', params: Record<string, string>, schema: S, opts: FetchOpts = {}) {
  const request = `${path}?${new URLSearchParams(params)}`;
  return enveloped('jupiter', `GET /swap/v2${path}`, request, schema, async () => {
    await jupGate();
    const fetched_at = new Date().toISOString();
    const headers: Record<string, string> = { accept: 'application/json' };
    const k = jupKey();
    if (k) headers['x-api-key'] = k;
    const res = await fetch(JUP_BASE + request, { headers, signal: AbortSignal.timeout(TIMEOUT_MS) });
    return { status: res.status, text: await res.text(), retryAfter: res.headers.get('retry-after'), fetched_at };
  }, { tag: 'jup', ...opts });
}

export const RPC_URL = () => (typeof process !== 'undefined' ? process.env?.SOLANA_RPC_URL : undefined) || 'https://api.mainnet-beta.solana.com';

export function rpcFetch<S extends z.ZodTypeAny>(method: string, params: unknown[], schema: S, opts: FetchOpts = {}) {
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method, params });
  return enveloped('solana', `POST ${method}`, `${method} ${JSON.stringify(params)}`, schema, async () => {
    const fetched_at = new Date().toISOString();
    const res = await fetch(RPC_URL(), { method: 'POST', headers: { 'content-type': 'application/json' }, body,
      signal: AbortSignal.timeout(TIMEOUT_MS) });
    return { status: res.status, text: await res.text(), retryAfter: res.headers.get('retry-after'), fetched_at };
  }, { tag: 'rpc', ...opts });
}
