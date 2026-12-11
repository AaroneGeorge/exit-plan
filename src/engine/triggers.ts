// The three triggers (spec 5a). Pure functions: JSON in, {fired, value, threshold, evidence[]} out. No I/O, no clock:
// `now` is passed in, so live, dry-run and replay run the same code.
import type { Envelope, ReceiptInput, Derived, TriggerResult } from '../types.ts';
import type { LiquidityEvents, WindowKey } from '../lib/schemas.ts';
import { dec } from '../lib/schemas.ts';

type Meta = Pick<Envelope<unknown>, 'source' | 'endpoint' | 'fetched_at' | 'as_of' | 'body_sha256' | 'label' | 'note'>;

export function input(env: Meta, name: string, value: unknown, extra: Partial<ReceiptInput> = {}): ReceiptInput {
  return { name, value, source: env.source, endpoint: env.endpoint, fetched_at: env.fetched_at,
    ...(env.as_of !== env.fetched_at ? { as_of: env.as_of } : {}), body_sha256: env.body_sha256,
    ...(env.label ? { label: env.label } : {}), ...(env.note ? { note: env.note } : {}), ...extra };
}
const derived = (name: string, value: Derived['value'], formula: string): Derived => ({ name, value, source: 'ours', formula });
const r2 = (n: number) => Math.round(n * 100) / 100;

// ---------------- lp_removed ----------------
export interface LpRemovedIn {
  rule_id: string;
  when: { window_min: number; min_pct_of_reserve: number };
  now: Date;
  dex: string | null;
  reserve_usd: number | null;
  reserve_env: Meta;
  /** The events response, or why there is none ("not available on this DEX", "unavailable on this key"). */
  events: Envelope<LiquidityEvents> | { unavailable: string };
  consumed: ReadonlySet<string>;
}

export function lpRemoved(i: LpRemovedIn): TriggerResult {
  const base = { rule_id: i.rule_id, type: 'lp_removed' as const, threshold: i.when.min_pct_of_reserve };
  if ('unavailable' in i.events) {
    return { ...base, status: 'unavailable', fired: false, value: null, reason: i.events.unavailable, evidence: [], derived: [] };
  }
  const ev = i.events;
  if (ev.value.data.length === 0 && i.dex === 'pumpswap') {
    return { ...base, status: 'not_fired', fired: false, value: 0, evidence: [], derived: [],
      reason: 'No liquidity events on this pool. On pump.fun-graduated PumpSwap pools the LP is burned, so none are possible.' };
  }
  if (i.reserve_usd === null) {
    return { ...base, status: 'not_evaluated', fired: false, value: null, evidence: [], derived: [],
      reason: 'not evaluated: the pool reserve is unknown' };
  }
  const t1 = i.now.getTime(), t0 = t1 - i.when.window_min * 60_000;
  const inWindow = ev.value.data.filter(e => {
    const t = Date.parse(e.attributes.block_timestamp);
    return t > t0 && t <= t1 && !i.consumed.has(e.id);
  });
  let removed = 0, added = 0, unknownVolume = 0;
  for (const e of inWindow) {
    const v = dec(e.attributes.volume_in_usd);
    if (v === null) { unknownVolume++; continue; }
    if (e.attributes.kind === 'remove') removed += v; else added += v;
  }
  const net = removed - added;
  const denom = i.reserve_usd + Math.max(net, 0);
  const pct = net > 0 && denom > 0 ? (net / denom) * 100 : 0;
  const evidence: ReceiptInput[] = [
    input(i.reserve_env, 'reserve_in_usd', String(i.reserve_usd)),
    ...inWindow.map(e => input(ev, 'liquidity_event', {
      id: e.id, kind: e.attributes.kind, volume_in_usd: e.attributes.volume_in_usd, tx_hash: e.attributes.tx_hash,
      tx_from_address: e.attributes.tx_from_address,
    }, { data_time: e.attributes.block_timestamp })),
  ];
  const d = [
    derived('net_lp_removed_usd', r2(net), `sum(remove volume_in_usd) - sum(add volume_in_usd), events in the last ${i.when.window_min} min not already acted on`),
    derived('net_lp_removed_pct', r2(pct), 'net_removed / (reserve_in_usd + net_removed) x 100'),
  ];
  const fired = pct >= i.when.min_pct_of_reserve;
  const tail = unknownVolume ? ` (${unknownVolume} event(s) without a USD volume were left out)` : '';
  const reason = inWindow.length === 0
    ? `no liquidity events in the last ${i.when.window_min} min`
    : `net liquidity removed in ${i.when.window_min} min: $${r2(net)} = ${r2(pct)}% of reserve (threshold ${i.when.min_pct_of_reserve}%)${tail}`;
  return { ...base, status: fired ? 'fired' : 'not_fired', fired, value: r2(pct), reason, evidence, derived: d,
    event_ids: fired ? inWindow.map(e => e.id) : undefined };
}

// ---------------- sell_pressure ----------------
export interface CountsPoll {
  as_of: string;
  counts: { buys: number; sells: number; buyers: number; sellers: number; unique_traders: number | null } | null;
  env: Meta;
}
export interface SellPressureIn {
  rule_id: string;
  when: { window: WindowKey; min_sellers_per_buyer: number; min_unique_traders: number };
  /** Pool polls oldest to newest; the last one is the current poll. */
  polls: CountsPoll[];
}
export const CONFIRM_GAP_S = 60;
export const CONFIRM_MAX_AGE_S = 600;
export const WASH_MIN_BUYS = 1000;
export const WASH_RATIO = 0.95;

type Counts = NonNullable<CountsPoll['counts']>;
const ratio = (c: Counts) => (c.buyers > 0 ? c.sellers / c.buyers : c.sellers > 0 ? Infinity : 0);
const holds = (c: Counts, w: SellPressureIn['when']) =>
  ratio(c) >= w.min_sellers_per_buyer && c.sells > c.buys && (c.unique_traders ?? 0) >= w.min_unique_traders;

export function sellPressure(i: SellPressureIn): TriggerResult {
  const base = { rule_id: i.rule_id, type: 'sell_pressure' as const, threshold: i.when.min_sellers_per_buyer };
  const cur = i.polls.at(-1);
  if (!cur || !cur.counts) {
    return { ...base, status: 'not_evaluated', fired: false, value: null, evidence: [], derived: [],
      reason: `not evaluated: no ${i.when.window} trade counts from CoinGecko` };
  }
  const c = cur.counts;
  if (c.unique_traders === null) {
    return { ...base, status: 'not_evaluated', fired: false, value: null, evidence: [], derived: [],
      reason: `not evaluated: CoinGecko returned no ${i.when.window} unique-trader count` };
  }
  const evidence = [input(cur.env, `transactions.${i.when.window}`, c, {
    note: 'Pool counts from CoinGecko; trades flagged anomalous by CoinGecko are excluded from its trade list.' })];
  if (c.buys >= WASH_MIN_BUYS && c.buyers / c.buys >= WASH_RATIO && c.sells > 0 && c.sellers / c.sells >= WASH_RATIO) {
    return { ...base, status: 'not_evaluated', fired: false, value: null, evidence, derived: [],
      reason: `not evaluated: one-shot wallets (${c.buys} buys from ${c.buyers} buyers, ${c.sells} sells from ${c.sellers} sellers)` };
  }
  const v = ratio(c);
  const vShow = Number.isFinite(v) ? r2(v) : null;
  const d = [derived('sellers_per_buyer', vShow, `sellers / buyers, CoinGecko transactions.${i.when.window}`)];
  const say = `${i.when.window}: ${c.sellers} sellers / ${c.buyers} buyers = ${vShow ?? 'all sellers'}, ${c.sells} sells vs ${c.buys} buys, ${c.unique_traders} unique traders`;
  if (!holds(c, i.when)) return { ...base, status: 'not_fired', fired: false, value: vShow, reason: say, evidence, derived: d };
  // Confirmation: an earlier poll at least 60 s older (pool data is cached up to 30 s) that also held.
  const tCur = Date.parse(cur.as_of);
  const prev = [...i.polls].reverse().find(p => {
    const age = (tCur - Date.parse(p.as_of)) / 1000;
    return age >= CONFIRM_GAP_S && age <= CONFIRM_MAX_AGE_S;
  });
  if (!prev || !prev.counts) {
    return { ...base, status: 'not_fired', fired: false, value: vShow, evidence, derived: d,
      reason: `${say}; true on this poll, waiting for a second poll at least ${CONFIRM_GAP_S} s later` };
  }
  if (!holds(prev.counts, i.when)) {
    return { ...base, status: 'not_fired', fired: false, value: vShow, evidence, derived: d,
      reason: `${say}; true now but not on the poll at ${prev.as_of}` };
  }
  evidence.push(input(prev.env, `transactions.${i.when.window} (confirming poll)`, prev.counts));
  return { ...base, status: 'fired', fired: true, value: vShow, evidence, derived: d,
    reason: `${say}; also true on the poll at ${prev.as_of}` };
}

// ---------------- exit_gap ----------------
export interface ExitGapIn {
  rule_id: string;
  when: { min_gap_pct: number };
  armed_tokens: number;
  price_usd: number | null;
  /** CoinGecko's own field name for the price: base_token_price_usd or quote_token_price_usd. */
  price_field: string;
  price_env: Meta;
  /** Worst-case-free quote for the whole armed amount, in USDC (outAmount / 1e6), or why there is none. */
  quote: { out_usdc: number; env: Meta } | { missing: string };
}

export function exitGap(i: ExitGapIn): TriggerResult {
  const base = { rule_id: i.rule_id, type: 'exit_gap' as const, threshold: i.when.min_gap_pct };
  if (i.price_usd === null || i.price_usd <= 0) {
    return { ...base, status: 'not_evaluated', fired: false, value: null, evidence: [], derived: [],
      reason: 'not evaluated: no CoinGecko price for this token' };
  }
  if ('missing' in i.quote) {
    return { ...base, status: 'not_evaluated', fired: false, value: null, evidence: [], derived: [], reason: `not evaluated: ${i.quote.missing}` };
  }
  const shown = i.armed_tokens * i.price_usd;
  const gap = shown > 0 ? (1 - i.quote.out_usdc / shown) * 100 : 0;
  const fired = gap >= i.when.min_gap_pct;
  return { ...base, status: fired ? 'fired' : 'not_fired', fired, value: r2(gap),
    reason: `the armed amount sells for ${r2(i.quote.out_usdc)} USDC against $${r2(shown)} at the CoinGecko price: ${r2(gap)}% under (threshold ${i.when.min_gap_pct}%)`,
    evidence: [input(i.price_env, i.price_field, String(i.price_usd)), input(i.quote.env, 'quote_out_usdc', String(i.quote.out_usdc))],
    derived: [derived('shown_usd', r2(shown), 'armed tokens x CoinGecko pool price (USDC counted at $1)'),
      derived('exit_gap_pct', r2(gap), '(1 - quote_out_usdc / shown_usd) x 100')] };
}
