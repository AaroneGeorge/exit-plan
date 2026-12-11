// Slice sizing (spec 5b step 4): of what the rule may still sell, try 100, 50, 25, 10, 5, 2, 1% and take the first
// slice whose worst-case output (Jupiter otherAmountThreshold at 100 bps, from /build) is at least
// slice x CoinGecko price x (1 - max_loss_vs_mark_pct). The quote function is injected, so this runs unchanged in
// live, dry-run and replay.
import type { Derived, Envelope } from '../types.ts';

export const LADDER = [100, 50, 25, 10, 5, 2, 1] as const;
export const USDC_DECIMALS = 6;

export type QuoteMeta = Pick<Envelope<unknown>, 'source' | 'endpoint' | 'request' | 'fetched_at' | 'as_of' | 'body_sha256' | 'label' | 'note'>;
export type SliceQuote =
  | { ok: true; out_raw: bigint; threshold_raw: bigint; env: QuoteMeta }
  | { ok: false; missing: string };

export interface SizeIn {
  remaining_raw: bigint;
  decimals: number;
  price_usd: number;
  max_loss_vs_mark_pct: number;
  quote: (amount_raw: bigint) => Promise<SliceQuote>;
}

export interface Tried { pct: number; amount_raw: string; floor_usd: number; worst_usdc: number | null; passed: boolean; note?: string }
export type SizeOut =
  | { ok: true; pct: number; amount_raw: bigint; min_out_raw: bigint; floor_usd: number; worst_usdc: number; quote: QuoteMeta; tried: Tried[]; derived: Derived[] }
  | { ok: false; reason: string; tried: Tried[]; derived: Derived[] };

export const toTokens = (raw: bigint, decimals: number) => Number(raw) / 10 ** decimals;
export const pctOf = (raw: bigint, pct: number) => (raw * BigInt(Math.round(pct * 100))) / 10_000n;
const r2 = (n: number) => Math.round(n * 100) / 100;

export async function sizeStep(i: SizeIn): Promise<SizeOut> {
  const tried: Tried[] = [];
  const floorFor = (raw: bigint) => toTokens(raw, i.decimals) * i.price_usd * (1 - i.max_loss_vs_mark_pct / 100);
  const derivedFor = (): Derived[] => [{ name: 'slices_tried', value: tried.map(t => `${t.pct}%:${t.passed ? 'pass' : t.worst_usdc === null ? 'no quote' : 'fail'}`).join(' '),
    source: 'ours', formula: 'first slice of 100, 50, 25, 10, 5, 2, 1% of what the rule may still sell whose worst-case output >= floor' }];
  if (i.remaining_raw <= 0n) return { ok: false, reason: 'nothing left for this rule to sell', tried, derived: derivedFor() };
  for (const pct of LADDER) {
    const amount = pctOf(i.remaining_raw, pct);
    if (amount <= 0n) continue;
    const floor = floorFor(amount);
    const q = await i.quote(amount);
    if (!q.ok) {
      tried.push({ pct, amount_raw: amount.toString(), floor_usd: r2(floor), worst_usdc: null, passed: false, note: q.missing });
      // A missing or failed quote ends the search: never size a sale on a guess (fail closed).
      return { ok: false, reason: q.missing, tried, derived: derivedFor() };
    }
    const worst = toTokens(q.threshold_raw, USDC_DECIMALS);
    const passed = worst >= floor;
    tried.push({ pct, amount_raw: amount.toString(), floor_usd: r2(floor), worst_usdc: r2(worst), passed });
    if (passed) {
      return { ok: true, pct, amount_raw: amount, min_out_raw: q.threshold_raw, floor_usd: floor, worst_usdc: worst, quote: q.env, tried,
        derived: [...derivedFor(), { name: 'floor_usd', value: r2(floor), source: 'ours',
          formula: `slice tokens x CoinGecko price x (1 - ${i.max_loss_vs_mark_pct}/100)` }] };
    }
  }
  return { ok: false, reason: 'pool cannot pay the floor', tried, derived: derivedFor() };
}
