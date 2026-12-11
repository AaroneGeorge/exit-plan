// Where a tick's data comes from (spec 8: one engine; only the clock, the data source and the executor change).
// LiveSource serves live and dry-run; src/replay/source.ts serves recorded responses.
import type { Envelope, FetchError, Mode, Source } from '../types.ts';
import { cgFetch, jupFetch, rpcFetch, type FetchOpts } from '../lib/envelope.ts';
import { JupBuild, LiquidityEvents, PoolsMulti, RpcTokenAccounts, TokenPools, dec, mintOfId, type PoolData, type WindowKey } from '../lib/schemas.ts';
import type { CallCounter } from '../lib/budget.ts';
import type { SliceQuote } from './sizing.ts';

export const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
export const METIS_LABEL = 'Jupiter (Metis route)';

export type Meta = Omit<Envelope<unknown>, 'value'>;
export const metaOf = (e: Envelope<unknown>): Meta => { const { value: _v, ...m } = e; return m; };

type Counts = { buys: number; sells: number; buyers: number; sellers: number; unique_traders: number | null };
export interface PoolView {
  address: string;
  name: string;
  dex: string | null;
  base_mint: string;
  quote_mint: string;
  reserve_usd: number | null;
  base_price_usd: number | null;
  quote_price_usd: number | null;
  counts: Partial<Record<WindowKey, Counts | null>> | null;
  /** Where each field came from. Live: one pools/multi response for all. Replay: may differ per field. */
  reserve_env: Meta;
  price_env: Meta;
  counts_env: Meta;
}
export interface BalanceView { amount_raw: bigint; decimals: number | null; env: Meta }

export type Res<T> = ({ ok: true } & T) | { ok: false; error: FetchError };
export type EventsRes = Res<{ env: Envelope<LiquidityEvents> }> | { ok: true; unavailable: string };
export interface CallCounts { coingecko: number; jupiter: number; solana: number }

export interface DataSource {
  readonly mode: Mode;
  now(): Date;
  pools(addresses: string[]): Promise<Res<{ pools: Map<string, PoolView> }>>;
  events(pool: string, dex: string | null): Promise<EventsRes>;
  balance(wallet: string, mint: string): Promise<Res<{ bal: BalanceView }>>;
  /** Sell `amount_raw` of `mint` for USDC through the route the executor can run (/build, Metis), 100 bps. */
  quote(mint: string, amount_raw: bigint, taker: string): Promise<SliceQuote>;
  calls(): CallCounts;
}

export function poolView(d: PoolData, env: Meta): PoolView {
  const a = d.attributes;
  return {
    address: a.address, name: a.name, dex: d.relationships.dex.data?.id ?? null,
    base_mint: mintOfId(d.relationships.base_token.data?.id), quote_mint: mintOfId(d.relationships.quote_token.data?.id),
    reserve_usd: dec(a.reserve_in_usd), base_price_usd: dec(a.base_token_price_usd), quote_price_usd: dec(a.quote_token_price_usd),
    counts: a.transactions ?? null, reserve_env: env, price_env: env, counts_env: env,
  };
}

/** The CoinGecko price of `mint` in this pool, whichever side it is on. */
export const priceOf = (p: PoolView, mint: string) => (p.base_mint === mint ? p.base_price_usd : p.quote_mint === mint ? p.quote_price_usd : null);

export class LiveSource implements DataSource {
  readonly mode: Mode;
  private cgCounter?: CallCounter;
  private n: CallCounts = { coingecko: 0, jupiter: 0, solana: 0 };
  private noEvents = new Map<string, string>();
  constructor(mode: 'live' | 'dry-run', cgCounter?: CallCounter) { this.mode = mode; this.cgCounter = cgCounter; }
  now() { return new Date(); }
  calls() { return { ...this.n }; }
  private opts(src: Source): FetchOpts {
    // Count every attempt (retries included) for the tick log; only CoinGecko counts against the daily budget.
    const inner = src === 'coingecko' ? this.cgCounter : undefined;
    const key = src === 'coingecko' ? 'coingecko' : src === 'jupiter' ? 'jupiter' : 'solana';
    return { counter: { take: (tag: string) => { inner?.take(tag); this.n[key]++; }, used: () => this.n[key], byTag: () => ({}) }, tag: `agent-${this.mode}` };
  }

  async pools(addresses: string[]) {
    const r = await cgFetch(`/onchain/networks/solana/pools/multi/${addresses.join(',')}`,
      'GET /onchain/networks/solana/pools/multi/{addresses}', PoolsMulti, this.opts('coingecko'));
    if (!r.ok) return r;
    const m = metaOf(r.env);
    return { ok: true as const, pools: new Map(r.env.value.data.map(d => [d.attributes.address, poolView(d, m)])) };
  }

  async events(pool: string, _dex: string | null): Promise<EventsRes> {
    const known = this.noEvents.get(pool);
    if (known) return { ok: true, unavailable: known };
    const r = await cgFetch(`/onchain/networks/solana/pools/${pool}/liquidity_events?per_page=50`,
      'GET /onchain/networks/solana/pools/{pool}/liquidity_events', LiquidityEvents, this.opts('coingecko'));
    if (r.ok) return r;
    // Decided once per pool and never swapped silently (spec 5c "Plan").
    if (r.error.status === 400) { this.noEvents.set(pool, 'not available on this DEX (CoinGecko reports liquidity events only on PumpSwap and Meteora DAMM v2)'); }
    if (r.error.status === 401 || r.error.status === 403) { this.noEvents.set(pool, 'unavailable on this key (liquidity events need the Analyst plan)'); }
    const now = this.noEvents.get(pool);
    return now ? { ok: true, unavailable: now } : r;
  }

  async balance(wallet: string, mint: string) {
    const r = await rpcFetch('getTokenAccountsByOwner', [wallet, { mint }, { encoding: 'jsonParsed', commitment: 'confirmed' }],
      RpcTokenAccounts, this.opts('solana'));
    if (!r.ok) return r;
    let amount = 0n; let decimals: number | null = null;
    for (const a of r.env.value.result.value) {
      const info = a.account.data.parsed.info;
      if (info.mint !== mint || info.owner !== wallet) continue;
      amount += BigInt(info.tokenAmount.amount); decimals = info.tokenAmount.decimals;
    }
    return { ok: true as const, bal: { amount_raw: amount, decimals, env: metaOf(r.env) } };
  }

  async quote(mint: string, amount_raw: bigint, taker: string): Promise<SliceQuote> {
    const r = await jupFetch('/build', { inputMint: mint, outputMint: USDC_MINT, amount: amount_raw.toString(), slippageBps: '100', taker },
      JupBuild, { ...this.opts('jupiter'), label: METIS_LABEL });
    if (!r.ok) return { ok: false, missing: `Jupiter /build failed (${r.error.kind}${r.error.status ? ` ${r.error.status}` : ''}): ${r.error.message}` };
    return { ok: true, out_raw: BigInt(r.env.value.outAmount), threshold_raw: BigInt(r.env.value.otherAmountThreshold), env: metaOf(r.env) };
  }
}

/** The pool to pin for a mint when the user gives none: CoinGecko's pool list for the token, largest reserve first. */
export async function resolvePool(mint: string, counter?: CallCounter): Promise<{ ok: true; pool: PoolData } | { ok: false; reason: string }> {
  const r = await cgFetch(`/onchain/networks/solana/tokens/${mint}/pools`, 'GET /onchain/networks/solana/tokens/{mint}/pools', TokenPools,
    { counter, tag: 'resolve-pool' });
  if (!r.ok) return { ok: false, reason: r.error.message };
  const best = [...r.env.value.data].sort((a, b) => (dec(b.attributes.reserve_in_usd) ?? 0) - (dec(a.attributes.reserve_in_usd) ?? 0))[0];
  return best ? { ok: true, pool: best } : { ok: false, reason: 'CoinGecko lists no pool for this mint' };
}
