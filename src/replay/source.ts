// DataSource over a fixture: the same engine reads recorded real responses on a replay clock (spec 8).
// Every value keeps the request, fetch time and body sha256 of the raw response it came from, and says in `note`
// when it stands for a moment other than its fetch time.
import type { Mode } from '../types.ts';
import type { DataSource, EventsRes, Meta, PoolView, Res, BalanceView, CallCounts } from '../engine/sources.ts';
import type { SliceQuote } from '../engine/sizing.ts';
import { sha256Hex } from '../lib/hash.ts';
import { dec } from '../lib/schemas.ts';
import type { Fixture, Ref } from './fixture.ts';

const iso = (ms: number) => new Date(ms).toISOString();

export class ReplaySource implements DataSource {
  readonly mode: Mode = 'replay';
  private fx: Fixture;
  private t: number;
  private fixtureSha: string;
  constructor(fx: Fixture, fixtureText: string) {
    this.fx = fx; this.t = Date.parse(fx.replay.from); this.fixtureSha = sha256Hex(fixtureText);
  }
  setClock(ms: number) { this.t = ms; }
  now() { return new Date(this.t); }
  calls(): CallCounts { return { coingecko: 0, jupiter: 0, solana: 0 }; }

  private meta(ref: Ref, endpoint: string, as_of: number, note?: string): Meta {
    return { source: 'coingecko', endpoint, request: ref.request, fetched_at: ref.fetched_at, as_of: iso(as_of), body_sha256: ref.body_sha256,
      status: 200, ...(note ? { note } : {}) };
  }

  /** Close of the last minute candle that ended at or before now. A minute without a candle had no trades. */
  private priceAt(): { price: number | null; meta: Meta } {
    const nowS = this.t / 1000;
    const closed = this.fx.candles.filter(c => c[0] + 60 <= nowS);
    const c = closed.at(-1);
    const ohlcvRef = this.fx.sources.ohlcv[0];
    const endpoint = 'GET /onchain/networks/solana/pools/{pool}/ohlcv/minute';
    if (!c) return { price: null, meta: this.meta(ohlcvRef, endpoint, this.t, 'no minute candle has closed yet') };
    const inProgress = this.fx.candles.some(k => k[0] <= nowS && nowS < k[0] + 60);
    // While a minute with trades is in progress the price is as of the last close; otherwise nothing traded since.
    return inProgress
      ? { price: c[4], meta: this.meta(ohlcvRef, endpoint, (c[0] + 60) * 1000, `close of the ${iso(c[0] * 1000)} minute candle`) }
      : { price: c[4], meta: this.meta(ohlcvRef, endpoint, this.t, `close of the ${iso(c[0] * 1000)} minute candle; no trade since (full trade history checked)`) };
  }

  async pools(addresses: string[]): Promise<Res<{ pools: Map<string, PoolView> }>> {
    const fx = this.fx;
    const m = new Map<string, PoolView>();
    if (!addresses.includes(fx.pool.address)) return { ok: true, pools: m };
    const { price, meta: priceMeta } = this.priceAt();
    const known = this.t >= Date.parse(fx.reserve_known_from);
    const reserveMeta = this.meta(fx.sources.pool, 'GET /onchain/networks/solana/pools/{pool}', this.t, known
      ? `fetched ${fx.sources.pool.fetched_at}; the pool's token amounts are unchanged since ${fx.reserve_known_from} because no trade or liquidity event happened after it (full histories checked), but the USD value is at the prices of that fetch, not of this moment`
      : `unknown at this moment: CoinGecko history has no reserve before ${fx.reserve_known_from}`);
    const countsMeta = this.meta(fx.sources.pool, 'GET /onchain/networks/solana/pools/multi/{addresses}', this.t,
      'not recorded: pool trade counts exist only for polls made at the time');
    m.set(fx.pool.address, { address: fx.pool.address, name: fx.pool.name, dex: fx.pool.dex, base_mint: fx.pool.base_mint,
      quote_mint: fx.pool.quote_mint, reserve_usd: known ? dec(fx.pool_now.reserve_in_usd) : null, base_price_usd: price,
      quote_price_usd: null, counts: null, reserve_env: reserveMeta, price_env: priceMeta, counts_env: countsMeta });
    return { ok: true, pools: m };
  }

  async events(pool: string): Promise<EventsRes> {
    if (pool !== this.fx.pool.address) return { ok: true, unavailable: 'pool not in this fixture' };
    const lag = this.fx.replay.event_lag_s * 1000;
    const visible = this.fx.events.filter(e => Date.parse(e.attributes.block_timestamp) + lag <= this.t).reverse(); // newest first, as the API
    const ref = this.fx.sources.events[0];
    const meta = this.meta(ref, 'GET /onchain/networks/solana/pools/{pool}/liquidity_events', this.t,
      `events with block time at least ${this.fx.replay.event_lag_s} s before this moment`);
    return { ok: true, env: { ...meta, value: { data: visible, meta: { next_cursor: null } } } };
  }

  async balance(wallet: string, mint: string): Promise<Res<{ bal: BalanceView }>> {
    const bag = this.fx.paper_bag;
    const held = wallet === 'paper' && mint === this.fx.pool.base_mint;
    return { ok: true, bal: { amount_raw: held ? BigInt(bag.amount_raw) : 0n, decimals: bag.decimals, env: {
      source: 'ours', endpoint: 'paper bag (replay fixture)', request: `fixture sha256 ${this.fixtureSha}`, fetched_at: iso(this.t), as_of: iso(this.t),
      body_sha256: this.fixtureSha, status: 200, note: bag.note } } };
  }

  async quote(_mint: string, amount_raw: bigint): Promise<SliceQuote> {
    const q = this.fx.quotes.find(x => x.amount_raw === amount_raw.toString() && this.t - Date.parse(x.as_of) >= 0 && this.t - Date.parse(x.as_of) <= 90_000);
    if (!q) return { ok: false, missing: 'not priced: no Jupiter quote was recorded for this amount at this moment' };
    return { ok: true, out_raw: BigInt(q.out_raw), threshold_raw: BigInt(q.threshold_raw), env: { source: 'jupiter', endpoint: 'GET /swap/v2/order',
      request: q.ref.request, fetched_at: q.ref.fetched_at, as_of: q.as_of, body_sha256: q.ref.body_sha256, label: 'Jupiter (recorded quote)' } };
  }
}
