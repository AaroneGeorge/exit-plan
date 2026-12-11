// Fail-closed gate (spec 5c). Pure checks; any failure ends the tick as "SKIPPED: <reason>".
import type { FetchError, Mode } from '../types.ts';
import type { QuoteMeta } from './sizing.ts';

export const MAX_AGE_S = 90;
const FUTURE_SLACK_S = 5;
export const DEFAULT_PRICE_TOLERANCE_PCT = 15;

export type GateResult = { ok: true } | { ok: false; reason: string };

export function checkFetches(errors: FetchError[]): GateResult {
  const budget = errors.find(e => e.kind === 'budget');
  if (budget) return { ok: false, reason: `budget: ${budget.message}; the loop pauses until the next UTC day` };
  const e = errors[0];
  if (!e) return { ok: true };
  return { ok: false, reason: `${e.source} ${e.endpoint} failed (${e.kind}${e.status ? ` ${e.status}` : ''}): ${e.message}` };
}

/** Every input must stand for a moment at most 90 s before the decision, and not after it. */
export function checkAges(now: Date, inputs: { name: string; as_of: string }[], maxAgeS = MAX_AGE_S): GateResult {
  for (const i of inputs) {
    const age = (now.getTime() - Date.parse(i.as_of)) / 1000;
    if (!Number.isFinite(age)) return { ok: false, reason: `input ${i.name} has no valid time` };
    if (age > maxAgeS) return { ok: false, reason: `input ${i.name} is ${Math.round(age)} s old (limit ${maxAgeS} s)` };
    if (age < -FUTURE_SLACK_S) return { ok: false, reason: `input ${i.name} is dated ${Math.round(-age)} s in the future` };
  }
  return { ok: true };
}

/** The mint comes only from the plan: the pinned pool must trade it and the wallet must hold it. */
export function checkMint(a: { mint: string; pool: string; base_mint: string; quote_mint: string; balance_raw: bigint }): GateResult {
  if (a.base_mint !== a.mint && a.quote_mint !== a.mint) return { ok: false, reason: `pool ${a.pool} does not trade mint ${a.mint}` };
  if (a.balance_raw <= 0n) return { ok: false, reason: `the wallet holds no ${a.mint}` };
  return { ok: true };
}

export type Agreement =
  | { status: 'pass' | 'fail'; diff_pct: number; implied_usd: number; tolerance_pct: number; probe: QuoteMeta }
  | { status: 'unavailable'; reason: string };

/**
 * Two sources agree: the CoinGecko pool price against the price implied by a small Jupiter sell quote.
 * `probe` is that quote (tokens in, USDC out). The quote includes fee and impact, so implied <= price is normal.
 */
export function priceAgreement(cgPrice: number | null, probe: { tokens: number; out_usdc: number; env: QuoteMeta } | { missing: string },
  tolerancePct: number): Agreement {
  if (cgPrice === null || cgPrice <= 0) return { status: 'unavailable', reason: 'no CoinGecko price' };
  if ('missing' in probe) return { status: 'unavailable', reason: probe.missing };
  if (probe.tokens <= 0) return { status: 'unavailable', reason: 'probe size is zero' };
  const implied = probe.out_usdc / probe.tokens;
  const diff = Math.abs(1 - implied / cgPrice) * 100;
  return { status: diff <= tolerancePct ? 'pass' : 'fail', diff_pct: Math.round(diff * 100) / 100, implied_usd: implied, tolerance_pct: tolerancePct, probe: probe.env };
}

/** Live and dry-run need agreement; replay may run without a recorded quote, and then every sale is "not priced". */
export function checkAgreement(a: Agreement, mode: Mode): GateResult {
  if (a.status !== 'unavailable') {
    return a.status === 'pass' ? { ok: true } : { ok: false, reason: `CoinGecko price and Jupiter disagree by ${a.diff_pct}% (tolerance ${a.tolerance_pct}%)` };
  }
  if (mode === 'replay') return { ok: true };
  return { ok: false, reason: `price check unavailable: ${a.reason}` };
}
