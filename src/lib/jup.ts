// Jupiter Swap API v2, keyless (0.5 requests/s, 60 s sliding window). Read-only quotes only.
export const JUP_BASE = 'https://api.jup.ag/swap/v2';
export const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

let last = 0;
const MIN_GAP_MS = 2200; // stay under 0.5 rps

export interface JupResult { url: string; status: number; ms: number; bytes: number; json: any; fetched_at: string; headers: Record<string, string> }

export async function jupGet(path: string, params: Record<string, string>): Promise<JupResult> {
  const wait = last + MIN_GAP_MS - Date.now();
  if (wait > 0) await new Promise(r => setTimeout(r, wait));
  last = Date.now();
  const url = `${JUP_BASE}${path}?${new URLSearchParams(params)}`;
  const t0 = Date.now();
  const fetched_at = new Date().toISOString();
  const res = await fetch(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(15000) });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { json = text; }
  const headers: Record<string, string> = {};
  for (const h of ['x-ratelimit-remaining', 'x-ratelimit-current', 'x-ratelimit-reset', 'cache-control']) {
    const v = res.headers.get(h); if (v !== null) headers[h] = v;
  }
  return { url, status: res.status, ms: Date.now() - t0, bytes: text.length, json, fetched_at, headers };
}

/** Sell quote for `amountRaw` of `mint` into USDC, no taker (quote only, no transaction). */
export function quoteSell(mint: string, amountRaw: string, slippageBps = 100) {
  return jupGet('/order', { inputMint: mint, outputMint: USDC, amount: amountRaw, slippageBps: String(slippageBps) });
}
