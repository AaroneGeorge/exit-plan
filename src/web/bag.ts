// Row data that needs more calls: the whole-bag Jupiter quote (one per row), and on expand the slice ladder,
// the pinned pool and its LP status (spec 3a). Jupiter /order with no taker: a quote only, never a transaction.
import { cgFetch, jupFetch, type FetchOpts } from '../lib/envelope.ts';
import { JupOrder, LiquidityEvents, TokenPools, dec, type PoolData } from '../lib/schemas.ts';
import { LADDER, pctOf, toTokens, USDC_DECIMALS } from '../engine/sizing.ts';
import { USDC_MINT } from '../engine/sources.ts';
import { refOf } from './lookup.ts';
import type { BagResult, LpStatus, QuoteResult, SliceStep, SourceRef } from './types.ts';

export const ORDER_LABEL = 'Jupiter';
export const SLICE_WITHIN_PCT = 10;
export const EVENT_DEXES = ['pumpswap', 'meteora-damm-v2'];

const r2 = (n: number) => Math.round(n * 100) / 100;

/** Sell quote for `amount_raw` of `mint` into USDC: Jupiter /order, no taker (spec 3a "You would get"). */
export async function quoteWhole(mint: string, amount_raw: string, opts: FetchOpts = {}): Promise<QuoteResult> {
  const t0 = Date.now();
  const r = await jupFetch('/order', { inputMint: mint, outputMint: USDC_MINT, amount: amount_raw, slippageBps: '100' }, JupOrder,
    { ...opts, tag: 'page-quote', label: ORDER_LABEL });
  const ms = Date.now() - t0;
  if (!r.ok) {
    // Jupiter answers 4xx when it finds no route: a finding about the token, not an error of ours.
    const noRoute = r.error.kind === 'http' && r.error.status !== undefined && r.error.status >= 400 && r.error.status < 500 && r.error.status !== 429;
    return { ok: false, mint, amount_raw, no_route: noRoute, ms,
      message: noRoute ? 'no route: cannot be sold through Jupiter now' : `Jupiter did not answer (${r.error.kind}${r.error.status ? ` ${r.error.status}` : ''})` };
  }
  const v = r.env.value;
  const impact = v.priceImpactPct === null || v.priceImpactPct === undefined ? null : Number(v.priceImpactPct) * 100;
  return { ok: true, mint, amount_raw, out_usdc: toTokens(BigInt(v.outAmount), USDC_DECIMALS), min_out_usdc: toTokens(BigInt(v.otherAmountThreshold), USDC_DECIMALS),
    router: v.router ?? null, route: v.routePlan.map(p => p.swapInfo.label ?? '?'), price_impact_pct: impact !== null && Number.isFinite(impact) ? r2(impact) : null,
    ref: refOf(r.env), ms };
}

/** The pool to pin: CoinGecko's pool list for the token, largest reserve first (same rule as the CLI). */
export async function pinPool(mint: string, opts: FetchOpts = {}): Promise<{ pool: PoolData; ref: SourceRef } | { error: string; budget: boolean }> {
  const r = await cgFetch(`/onchain/networks/solana/tokens/${mint}/pools`, 'GET /onchain/networks/solana/tokens/{mint}/pools', TokenPools, { ...opts, tag: 'page-bag' });
  if (!r.ok) return { error: `CoinGecko token pools: ${r.error.message}`, budget: r.error.kind === 'budget' };
  const best = [...r.env.value.data].sort((a, b) => (dec(b.attributes.reserve_in_usd) ?? 0) - (dec(a.attributes.reserve_in_usd) ?? 0))[0];
  return best ? { pool: best, ref: refOf(r.env) } : { error: 'CoinGecko lists no pool for this token', budget: false };
}

export async function lpStatus(mint: string, now: Date, opts: FetchOpts = {}, pinned?: { pool: PoolData; ref: SourceRef }): Promise<LpStatus> {
  const p = pinned ?? await pinPool(mint, opts);
  if ('error' in p) return { pool: null, sentence: `Pool unknown: ${p.error}.`, events_24h: null, ref: null };
  const a = p.pool.attributes;
  const dex = p.pool.relationships.dex.data?.id ?? null;
  const pool = { address: a.address, name: a.name, dex, reserve_usd: dec(a.reserve_in_usd), ref: p.ref };
  if (!dex || !EVENT_DEXES.includes(dex)) {
    return { pool, events_24h: null, ref: null,
      sentence: `CoinGecko reports liquidity events only on PumpSwap and Meteora DAMM v2; this pool is on ${dex ?? 'an unknown DEX'}, so the LP-pull rule cannot watch it.` };
  }
  const r = await cgFetch(`/onchain/networks/solana/pools/${a.address}/liquidity_events?per_page=50`,
    'GET /onchain/networks/solana/pools/{pool}/liquidity_events', LiquidityEvents, { ...opts, tag: 'page-bag' });
  if (!r.ok) return { pool, events_24h: null, ref: null, sentence: `Liquidity events unavailable: ${r.error.message}.` };
  const list = r.env.value.data;
  if (list.length === 0) {
    return { pool, events_24h: { adds: 0, removes: 0, added_usd: 0, removed_usd: 0 }, ref: refOf(r.env),
      sentence: dex === 'pumpswap'
        ? 'No liquidity events on this pool. On pump.fun-graduated pools the LP is burned, so none are possible.'
        : 'No liquidity events on this pool yet.' };
  }
  const since = now.getTime() - 24 * 3600_000;
  const day = list.filter(e => Date.parse(e.attributes.block_timestamp) >= since);
  const sum = (k: 'add' | 'remove') => day.filter(e => e.attributes.kind === k).reduce((s, e) => s + (dec(e.attributes.volume_in_usd) ?? 0), 0);
  const ev = { adds: day.filter(e => e.attributes.kind === 'add').length, removes: day.filter(e => e.attributes.kind === 'remove').length,
    added_usd: r2(sum('add')), removed_usd: r2(sum('remove')) };
  const usd = (n: number) => `$${Math.round(n).toLocaleString('en-US')}`;
  const sentence = day.length === 0
    ? `No liquidity events in 24 h; the last one was a ${list[0].attributes.kind} on ${list[0].attributes.block_timestamp.slice(0, 10)}.`
    : `${day.length}${day.length === 50 ? '+' : ''} liquidity ${day.length === 1 ? 'event' : 'events'} in 24 h: ${ev.adds} ${ev.adds === 1 ? 'add' : 'adds'} (${usd(ev.added_usd)}), `
      + `${ev.removes} ${ev.removes === 1 ? 'removal' : 'removals'} (${usd(ev.removed_usd)}).`;
  return { pool, events_24h: ev, ref: refOf(r.env), sentence };
}

/**
 * Largest slice within 10% of the shown value: the first of 100, 50, 25, 10, 5, 2, 1% of the bag whose Jupiter quote is
 * at most 10% under its share of the shown value. `whole` is the row's 100% quote when the page already has it.
 */
export async function sliceLadder(mint: string, balance_raw: string, shown_usd: number, opts: FetchOpts = {},
  whole?: QuoteResult): Promise<BagResult['slice']> {
  const steps: SliceStep[] = [];
  const all = BigInt(balance_raw);
  let ref: SourceRef | null = null;
  for (const pct of LADDER) {
    const amount = pctOf(all, pct);
    if (amount <= 0n) continue;
    const q = pct === 100 && whole && whole.amount_raw === balance_raw ? whole : await quoteWhole(mint, amount.toString(), opts);
    if (!q.ok) {
      steps.push({ pct, amount_raw: amount.toString(), out_usdc: null, gap_pct: null, passed: false, note: q.message });
      if (!q.no_route) break; // Jupiter did not answer: stop rather than guess
      continue;
    }
    ref = ref ?? q.ref;
    const shownSlice = shown_usd * (Number(amount) / Number(all));
    const gap = (1 - q.out_usdc / shownSlice) * 100;
    const passed = gap <= SLICE_WITHIN_PCT;
    steps.push({ pct, amount_raw: amount.toString(), out_usdc: r2(q.out_usdc), gap_pct: r2(gap), passed });
    if (passed) break;
  }
  const best = steps.find(s => s.passed) ?? null;
  const usd = (n: number) => `$${n < 10 ? n.toFixed(2) : Math.round(n).toLocaleString('en-US')}`;
  const sentence = best
    ? best.pct === 100 ? `The whole bag can leave within ${SLICE_WITHIN_PCT}% of the shown value today.`
      : `Only about ${usd(best.out_usdc!)} of this bag (${best.pct}%) can leave within ${SLICE_WITHIN_PCT}% today.`
    : steps.length && steps.every(s => s.out_usdc === null)
      ? `No quote: ${steps.at(-1)!.note}.`
      : `None of the tested slices (down to 1% of the bag) leaves within ${SLICE_WITHIN_PCT}% today.`;
  return { within_pct: SLICE_WITHIN_PCT, steps, best, sentence, ref };
}

export const sellLink = (mint: string) => `https://jup.ag/swap?sell=${mint}&buy=${USDC_MINT}`;
