import { describe, expect, it } from 'vitest';
import { lpRemoved, sellPressure, exitGap, type CountsPoll } from '../src/engine/triggers.ts';
import { LiquidityEvents, PoolsMulti, JupOrder, dec } from '../src/lib/schemas.ts';
import { sample } from './helpers.ts';

const lpWhen = { window_min: 60, min_pct_of_reserve: 30 };
const damm = sample('cg-liquidity-events-damm-v2.json');   // THUS/SOL: add $4.50 at 09:56:16Z, remove $555.00 at 09:03:44Z
const pumpEmpty = sample('cg-liquidity-events-pumpswap-empty.json');
const multi = sample('cg-pools-multi.json');                // NEURABRAIN/SOL pool, h24 1581 buys / 690 sells

describe('spike samples pass the response schemas', () => {
  it.each([['events', LiquidityEvents, damm], ['empty events', LiquidityEvents, pumpEmpty], ['pools/multi', PoolsMulti, multi],
    ['jupiter order', JupOrder, sample('jup-order-no-taker.json', 'jupiter')]])('%s', (_n, schema, env) => {
    expect(schema.safeParse(env.value).success).toBe(true);
  });
});

describe('lp_removed', () => {
  const base = { rule_id: 'lp-pull', when: lpWhen, dex: 'meteora-damm-v2', reserve_usd: 9276.8387, reserve_env: multi, consumed: new Set<string>() };
  it('sums remove minus add inside the window, over reserve + net', () => {
    const r = lpRemoved({ ...base, now: new Date('2026-12-11T10:00:00Z'), events: damm });
    const net = 554.9961145140733 - 4.501448350023905;
    expect(r.status).toBe('not_fired');
    expect(r.value).toBeCloseTo(Math.round(net / (9276.8387 + net) * 10000) / 100, 2);
    expect(r.evidence.filter(e => e.name === 'liquidity_event')).toHaveLength(2);
    expect(r.evidence[1]).toMatchObject({ source: 'coingecko', data_time: expect.any(String), value: { kind: expect.stringMatching(/add|remove/) } });
    expect(r.derived.every(d => d.source === 'ours')).toBe(true);
  });
  it('fires at a lower threshold and lists the event ids to consume', () => {
    const r = lpRemoved({ ...base, when: { window_min: 60, min_pct_of_reserve: 5 }, now: new Date('2026-12-11T10:00:00Z'), events: damm });
    expect(r.fired).toBe(true);
    expect(r.event_ids).toHaveLength(2);
  });
  it('drops events outside the window and events already acted on', () => {
    const late = lpRemoved({ ...base, when: { window_min: 30, min_pct_of_reserve: 5 }, now: new Date('2026-12-11T10:00:00Z'), events: damm });
    expect(late.value).toBe(0); // only the add is inside 30 min, so net is negative
    const removeId = damm.value.data.find((e: any) => e.attributes.kind === 'remove').id;
    const used = lpRemoved({ ...base, when: { window_min: 60, min_pct_of_reserve: 5 }, now: new Date('2026-12-11T10:00:00Z'), events: damm, consumed: new Set([removeId]) });
    expect(used.fired).toBe(false);
    const future = lpRemoved({ ...base, now: new Date('2026-12-11T09:00:00Z'), events: damm });
    expect(future.evidence.filter(e => e.name === 'liquidity_event')).toHaveLength(0);
  });
  it('unknown reserve is not zero', () => {
    const r = lpRemoved({ ...base, reserve_usd: null, now: new Date('2026-12-11T10:00:00Z'), events: damm });
    expect(r.status).toBe('not_evaluated');
  });
  it('PumpSwap with no events says the LP is burned, and other DEXes say unavailable', () => {
    expect(lpRemoved({ ...base, dex: 'pumpswap', now: new Date(), events: pumpEmpty }).reason).toMatch(/LP is burned/);
    expect(lpRemoved({ ...base, dex: 'raydium', now: new Date(), events: { unavailable: 'not available on this DEX' } }).status).toBe('unavailable');
  });
  it('fires on the real NEURABRAIN removal ($38,130 against a $36,450 reserve)', () => {
    const ev = { ...damm, value: { data: [{ id: 'solana_neurabrain_remove', type: 'liquidity_event', attributes: {
      block_number: 1, block_timestamp: '2026-12-10T09:50:47Z', tx_hash: 'x', tx_from_address: 'y', kind: 'remove',
      base_token_address: 'a', base_token_amount: '587754976.175255', quote_token_address: 'b', quote_token_amount: '319.333751176',
      volume_in_usd: '38130.2774' } }], meta: { next_cursor: null } } } as any;
    const reserve = dec(multi.value.data[0].attributes.reserve_in_usd)!;
    const r = lpRemoved({ ...base, reserve_usd: reserve, now: new Date('2026-12-10T09:51:00Z'), events: ev });
    expect(r.fired).toBe(true);
    expect(r.value).toBeCloseTo(51.13, 1);
  });
});

describe('sell_pressure', () => {
  const when = { window: 'h1' as const, min_sellers_per_buyer: 2, min_unique_traders: 20 };
  const poll = (as_of: string, counts: CountsPoll['counts']): CountsPoll => ({ as_of, counts, env: multi });
  const heavy = { buys: 10, sells: 40, buyers: 8, sellers: 30, unique_traders: 36 };
  it('reads the pool counts from pools/multi (NEURABRAIN h24: more buys than sells, not fired)', () => {
    const c = multi.value.data[0].attributes.transactions.h24;
    const r = sellPressure({ rule_id: 'crowd-exit', when: { ...when, window: 'h24' }, polls: [poll('2026-12-11T10:15:00Z', c)] });
    expect(r.status).toBe('not_fired');
    expect(r.evidence[0]).toMatchObject({ name: 'transactions.h24', source: 'coingecko' });
    expect(r.evidence[0].note).toMatch(/anomalous/);
  });
  it('needs a second poll at least 60 s apart', () => {
    const one = sellPressure({ rule_id: 'x', when, polls: [poll('2026-12-11T10:00:00Z', heavy)] });
    expect(one.fired).toBe(false); expect(one.reason).toMatch(/waiting for a second poll/);
    const close = sellPressure({ rule_id: 'x', when, polls: [poll('2026-12-11T10:00:00Z', heavy), poll('2026-12-11T10:00:30Z', heavy)] });
    expect(close.fired).toBe(false);
    const two = sellPressure({ rule_id: 'x', when, polls: [poll('2026-12-11T10:00:00Z', heavy), poll('2026-12-11T10:01:00Z', heavy)] });
    expect(two.fired).toBe(true); expect(two.value).toBe(3.75); expect(two.evidence).toHaveLength(2);
    const broke = sellPressure({ rule_id: 'x', when, polls: [poll('2026-12-11T10:00:00Z', { ...heavy, sells: 5 }), poll('2026-12-11T10:01:00Z', heavy)] });
    expect(broke.fired).toBe(false);
  });
  it('each condition is required: ratio, sells > buys, unique traders', () => {
    for (const c of [{ ...heavy, sellers: 15 }, { ...heavy, sells: 10 }, { ...heavy, unique_traders: 19 }]) {
      expect(sellPressure({ rule_id: 'x', when, polls: [poll('2026-12-11T10:00:00Z', c), poll('2026-12-11T10:01:00Z', c)] }).fired).toBe(false);
    }
  });
  it('bot-wash guard: thousands of one-shot wallets are not evaluated (FUNNY-like, SPIKE-4)', () => {
    const wash = { buys: 37323, sells: 36000, buyers: 37000, sellers: 35900, unique_traders: 37833 };
    expect(sellPressure({ rule_id: 'x', when, polls: [poll('2026-12-11T10:00:00Z', wash)] }).status).toBe('not_evaluated');
  });
  it('null counts are unknown, not zero', () => {
    expect(sellPressure({ rule_id: 'x', when, polls: [poll('2026-12-11T10:00:00Z', null)] }).status).toBe('not_evaluated');
  });
});

describe('exit_gap', () => {
  const order = sample('jup-order-no-taker.json', 'jupiter');  // GELC1's whole LINDY bag -> 10,521.159126 USDC
  const bal = sample('cg-wallet-balances-null-value.json');      // LINDY price 0.0001786593383, value_usd null
  const lindy = bal.value.data.attributes.balances[0];
  const tokens = Number(lindy.balance_raw) / 1e6;
  it('the real LINDY bag is about 86% under the CoinGecko price (SPIKE-7) and fires', () => {
    const r = exitGap({ rule_id: 'gap-alert', when: { min_gap_pct: 25 }, armed_tokens: tokens, price_usd: dec(lindy.price_usd), price_field: 'price_usd', price_env: bal,
      quote: { out_usdc: Number(order.value.outAmount) / 1e6, env: order } });
    expect(r.fired).toBe(true);
    expect(r.value).toBeGreaterThan(85); expect(r.value).toBeLessThan(87);
    expect(r.evidence.map(e => e.source)).toEqual(['coingecko', 'jupiter']);
  });
  it('does not fire under the threshold; no price or no quote is not evaluated', () => {
    const q = { out_usdc: 99, env: order };
    expect(exitGap({ rule_id: 'g', when: { min_gap_pct: 2 }, armed_tokens: 100, price_usd: 1, price_field: 'price_usd', price_env: bal, quote: q }).status).toBe('not_fired');
    expect(exitGap({ rule_id: 'g', when: { min_gap_pct: 2 }, armed_tokens: 100, price_usd: null, price_field: 'price_usd', price_env: bal, quote: q }).status).toBe('not_evaluated');
    expect(exitGap({ rule_id: 'g', when: { min_gap_pct: 2 }, armed_tokens: 100, price_usd: 1, price_field: 'price_usd', price_env: bal, quote: { missing: 'no quote was recorded' } }).reason).toMatch(/recorded/);
  });
});
