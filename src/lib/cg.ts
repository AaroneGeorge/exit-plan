// Minimal CoinGecko Pro client: plain fetch, header auth only (spec 3c, 9).
// The key is read from process.env.CG_KEY, which a wrapper fills from lechu-secret at start.
// Nothing here ever logs, returns or writes the key.

export const CG_BASE = 'https://pro-api.coingecko.com/api/v3';

export interface CgResult {
  path: string;          // path + query, never contains the key
  status: number;
  ms: number;
  bytes: number;
  headers: Record<string, string>; // only a safe allow-list
  json: unknown;
  text: string;
  fetched_at: string;
}

const SAFE_HEADERS = ['cache-control', 'age', 'date', 'last-modified', 'etag', 'expires', 'x-ratelimit-remaining',
  'x-ratelimit-limit', 'x-ratelimit-reset', 'retry-after', 'cf-cache-status', 'content-type'];

export function cgKey(): string {
  const k = process.env.CG_KEY;
  if (!k || k.length < 10) throw new Error('CG_KEY is not set (run through bin/with-cg-key.sh)');
  return k;
}

/** Throws if the key value appears anywhere in s. Call before writing anything to disk. */
export function assertNoKey(s: string): void {
  const k = process.env.CG_KEY;
  if (k && k.length >= 10 && s.includes(k)) throw new Error('refusing to write: output contains the API key');
}

export async function cgGet(path: string, timeoutMs = 15000): Promise<CgResult> {
  if (/x_cg_pro_api_key|x-cg-pro-api-key/i.test(path)) throw new Error('key must not go in the query string');
  const t0 = Date.now();
  const fetched_at = new Date().toISOString();
  const res = await fetch(CG_BASE + path, {
    headers: { 'x-cg-pro-api-key': cgKey(), accept: 'application/json' },
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  const ms = Date.now() - t0;
  const headers: Record<string, string> = {};
  for (const h of SAFE_HEADERS) { const v = res.headers.get(h); if (v !== null) headers[h] = v; }
  let json: unknown = null;
  try { json = JSON.parse(text); } catch { /* non-JSON error body */ }
  assertNoKey(text);
  return { path, status: res.status, ms, bytes: text.length, headers, json, text, fetched_at };
}
