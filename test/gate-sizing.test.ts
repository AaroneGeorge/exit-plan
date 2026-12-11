import { describe, expect, it } from 'vitest';
import { checkAges, checkAgreement, checkFetches, checkMint, priceAgreement } from '../src/engine/gate.ts';
import { pctOf, sizeStep, type SliceQuote } from '../src/engine/sizing.ts';
import type { FetchError } from '../src/types.ts';

const meta = { source: 'jupiter' as const, endpoint: 'GET /swap/v2/build', request: '/build?x', fetched_at: '2026-12-11T10:00:00Z', as_of: '2026-12-11T10:00:00Z', body_sha256: 'a'.repeat(64), label: 'Jupiter (Metis route)' };
const err = (kind: FetchError['kind'], status?: number): FetchError => ({ kind, source: 'coingecko', endpoint: 'GET /x', request: '/x', status, message: 'boom', at: '' });

describe('fail-closed gate', () => {
  it('any failed fetch skips the tick; a spent budget is named first', () => {
    expect(checkFetches([]).ok).toBe(true);
    const r = checkFetches([err('http', 500), err('budget')]);
    expect(r.ok).toBe(false); if (!r.ok) expect(r.reason).toMatch(/^budget/);
    const s = checkFetches([err('schema')]); if (!s.ok) expect(s.reason).toMatch(/schema/);
  });
  it('inputs older than 90 s or from the future fail', () => {
    const now = new Date('2026-12-11T10:01:30Z');
    expect(checkAges(now, [{ name: 'a', as_of: '2026-12-11T10:00:00Z' }]).ok).toBe(true);
    expect(checkAges(now, [{ name: 'a', as_of: '2026-12-11T09:59:59Z' }]).ok).toBe(false);
    expect(checkAges(now, [{ name: 'a', as_of: '2026-12-11T10:02:00Z' }]).ok).toBe(false);
    expect(checkAges(now, [{ name: 'a', as_of: 'garbage' }]).ok).toBe(false);
  });
  it('the mint must be in the pinned pool and in the wallet', () => {
    const base = { mint: 'M', pool: 'P', base_mint: 'M', quote_mint: 'SOL', balance_raw: 5n };
    expect(checkMint(base).ok).toBe(true);
    expect(checkMint({ ...base, quote_mint: 'M', base_mint: 'X' }).ok).toBe(true);
    expect(checkMint({ ...base, base_mint: 'X' }).ok).toBe(false);
    expect(checkMint({ ...base, balance_raw: 0n }).ok).toBe(false);
  });
  it('CoinGecko and Jupiter must agree within the tolerance; replay may run without a quote', () => {
    const pass = priceAgreement(0.0001732, { tokens: 1_000_000, out_usdc: 162.96, env: meta }, 15);
    expect(pass.status).toBe('pass'); if (pass.status !== 'unavailable') expect(pass.diff_pct).toBeCloseTo(5.91, 1);
    const fail = priceAgreement(1, { tokens: 100, out_usdc: 80, env: meta }, 15);
    expect(fail.status).toBe('fail'); expect(checkAgreement(fail, 'dry-run').ok).toBe(false);
    const none = priceAgreement(1, { missing: 'no quote' }, 15);
    expect(checkAgreement(none, 'dry-run').ok).toBe(false);
    expect(checkAgreement(none, 'live').ok).toBe(false);
    expect(checkAgreement(none, 'replay').ok).toBe(true);
    expect(priceAgreement(null, { tokens: 1, out_usdc: 1, env: meta }, 15).status).toBe('unavailable');
  });
});

/** Constant-product pool: tokens in -> USDC out, with 1% slippage on the threshold like /build at 100 bps. */
function cpQuote(tokenReserve: number, usdcReserve: number, decimals = 6, calls: bigint[] = []) {
  return async (amt: bigint): Promise<SliceQuote> => {
    calls.push(amt);
    const x = Number(amt) / 10 ** decimals;
    const out = (usdcReserve * x) / (tokenReserve + x);
    const outRaw = BigInt(Math.floor(out * 1e6));
    return { ok: true, out_raw: outRaw, threshold_raw: (outRaw * 99n) / 100n, env: meta };
  };
}

describe('slice sizing', () => {
  it('pctOf works on raw amounts', () => {
    expect(pctOf(1000n, 25)).toBe(250n);
    expect(pctOf(419989953699648n, 1)).toBe(4199899536996n);
    expect(pctOf(3n, 50)).toBe(1n);
  });
  it('takes the first slice of 100/50/25/10/5/2/1% whose worst case clears the floor', async () => {
    // Pool of 1,000,000 tokens and $1,000 (price $0.001); bag of 200,000 tokens ($200 shown).
    const calls: bigint[] = [];
    const r = await sizeStep({ remaining_raw: 200_000n * 10n ** 6n, decimals: 6, price_usd: 0.001, max_loss_vs_mark_pct: 10, quote: cpQuote(1_000_000, 1000, 6, calls) });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.pct).toBe(25);                       // 100% loses 17%, 50% 10%+, 25% about 6% with slippage
      expect(r.min_out_raw).toBeGreaterThan(0n);
      expect(r.worst_usdc).toBeGreaterThanOrEqual(r.floor_usd);
      expect(r.tried.map(t => t.passed)).toEqual([false, false, true]);
    }
    expect(calls).toHaveLength(3);
  });
  it('none passes: "pool cannot pay the floor"', async () => {
    const r = await sizeStep({ remaining_raw: 10n ** 12n, decimals: 6, price_usd: 1, max_loss_vs_mark_pct: 1, quote: cpQuote(1, 1) });
    expect(r.ok).toBe(false); if (!r.ok) { expect(r.reason).toBe('pool cannot pay the floor'); expect(r.tried).toHaveLength(7); }
  });
  it('a missing quote stops the search (never sized on a guess)', async () => {
    const r = await sizeStep({ remaining_raw: 10n ** 9n, decimals: 6, price_usd: 1, max_loss_vs_mark_pct: 25, quote: async () => ({ ok: false, missing: 'not priced' }) });
    expect(r.ok).toBe(false); if (!r.ok) { expect(r.reason).toBe('not priced'); expect(r.derived[0].value).toBe('100%:no quote'); }
  });
  it('nothing left to sell', async () => {
    const r = await sizeStep({ remaining_raw: 0n, decimals: 6, price_usd: 1, max_loss_vs_mark_pct: 25, quote: cpQuote(1, 1) });
    expect(r.ok).toBe(false);
  });
});
