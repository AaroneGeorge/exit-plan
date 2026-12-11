import { describe, expect, it, beforeEach } from 'vitest';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Engine, type Executor, type StepOrder } from '../src/engine/tick.ts';
import { dryRunExecutor, preflight } from '../src/engine/executors.ts';
import { RunDir, loadState, receiptHash, summarize, memoText } from '../src/engine/ledger.ts';
import { makePlan, planText, type Plan } from '../src/engine/plan.ts';
import { sha256Hex, canonicalJson } from '../src/lib/hash.ts';
import type { DataSource, EventsRes, Meta, PoolView } from '../src/engine/sources.ts';
import type { SliceQuote } from '../src/engine/sizing.ts';
import type { Receipt } from '../src/types.ts';

const WALLET = 'GELC1pQXrrEDvJc9YVcKVQo7LQogCZVCma7oC8rDFghS';
const MINT = 'L1NDYkXzdVm5VYNC58SUuZJWKkGfg3RQGaAfxSQQar6';
const POOL = 'pdRbDxjbxCfpdXknK7iSTosB4JgXZyxtyTiPdmFNh1S';
const T0 = Date.parse('2026-12-11T10:00:00Z');

type Counts = { buys: number; sells: number; buyers: number; sellers: number; unique_traders: number };
/** In-memory market: a constant-product pool (tokens vs USD) plus a liquidity-event list. */
class FakeSource implements DataSource {
  readonly mode = 'dry-run' as const;
  t = T0; tokens = 1_000_000; usd = 1000; bag = 200_000n * 10n ** 6n;
  counts: Counts = { buys: 10, sells: 5, buyers: 8, sellers: 4, unique_traders: 12 };
  lpEvents: any[] = []; failPools = false; staleS = 0; quoteSkew = 1; quotes = 0;
  now() { return new Date(this.t); }
  calls() { return { coingecko: 0, jupiter: this.quotes, solana: 0 }; }
  meta(source: Meta['source'] = 'coingecko'): Meta {
    const at = new Date(this.t - this.staleS * 1000).toISOString();
    return { source, endpoint: 'GET /test', request: '/test', fetched_at: at, as_of: at, body_sha256: 'b'.repeat(64), status: 200 };
  }
  async pools() {
    if (this.failPools) return { ok: false as const, error: { kind: 'http' as const, source: 'coingecko' as const, endpoint: 'GET /pools', request: '/pools', status: 503, message: 'down', at: '' } };
    const m = this.meta();
    const v: PoolView = { address: POOL, name: 'T/USD', dex: 'meteora-damm-v2', base_mint: MINT, quote_mint: 'So11111111111111111111111111111111111111112',
      reserve_usd: this.usd * 2, base_price_usd: this.usd / this.tokens, quote_price_usd: 60, counts: { h1: this.counts }, reserve_env: m, price_env: m, counts_env: m };
    return { ok: true as const, pools: new Map([[POOL, v]]) };
  }
  async events(): Promise<EventsRes> { return { ok: true, env: { ...this.meta(), value: { data: this.lpEvents, meta: { next_cursor: null } } } }; }
  async balance() { return { ok: true as const, bal: { amount_raw: this.bag, decimals: 6, env: this.meta('solana') } }; }
  async quote(_m: string, amt: bigint): Promise<SliceQuote> {
    this.quotes++;
    const x = Number(amt) / 1e6;
    const out = (this.usd * x) / (this.tokens + x) * this.quoteSkew;
    const raw = BigInt(Math.floor(out * 1e6));
    return { ok: true, out_raw: raw, threshold_raw: (raw * 99n) / 100n, env: { ...this.meta('jupiter'), label: 'Jupiter (Metis route)' } };
  }
  /** Someone removes `usd` of liquidity (both sides, proportionally). */
  removeLiquidity(usd: number, id: string) {
    const share = usd / (this.usd * 2);
    this.tokens *= 1 - share; this.usd *= 1 - share;
    this.lpEvents.unshift({ id, type: 'liquidity_event', attributes: { block_number: 1, block_timestamp: new Date(this.t - 5000).toISOString(),
      tx_hash: `tx-${id}`, tx_from_address: 'LP', kind: 'remove', base_token_address: MINT, base_token_amount: '1', quote_token_address: 'Q',
      quote_token_amount: '1', volume_in_usd: String(usd) } });
  }
}

const sim: Executor = { kind: 'dry-run', async execute(o) { return { state: 'SIMULATED', note: `sim ${o.step_id}` }; } };

function setup(plan: Plan, src = new FakeSource(), dir = mkdtempSync(join(tmpdir(), 'exitplan-')), executor: Executor = sim) {
  const text = planText(plan);
  const run = new RunDir(dir);
  const mk = () => new Engine({ plan, plan_sha256: sha256Hex(text), plan_tag: 'demo', source: src, executor, run, tolerancePct: () => 15 });
  return { src, run, engine: mk(), mk, dir };
}
const presets = () => makePlan({ wallet: WALLET, mint: MINT, pool: POOL });
const receipt = (run: RunDir, h: string): Receipt => JSON.parse(readFileSync(`${run.dir}receipts/${h}.json`, 'utf8'));

describe('tick: gate', () => {
  it('a failed fetch ends the tick as SKIPPED', async () => {
    const { src, engine } = setup(presets()); src.failPools = true;
    const t = await engine.tick();
    expect(t.outcome).toBe('SKIPPED'); expect(t.skip_reason).toMatch(/503/);
  });
  it('stale inputs skip the tick', async () => {
    const { src, engine } = setup(presets()); src.staleS = 120;
    expect((await engine.tick()).skip_reason).toMatch(/s old/);
  });
  it('slow fetches do not look like future data: ages are measured after the last fetch', async () => {
    const { src, engine } = setup(presets());
    const q = src.quote.bind(src);
    src.quote = async (m: string, a: bigint) => { src.t += 8000; return q(m, a); }; // each quote takes 8 s
    const t = await engine.tick();
    expect(t.outcome).toBe('OK');
  });
  it('price disagreement skips the tick', async () => {
    const { src, engine } = setup(presets()); src.quoteSkew = 0.5;
    expect((await engine.tick()).skip_reason).toMatch(/disagree/);
  });
  it('a quiet market: nothing fires, every rule logs one line, no receipts', async () => {
    const { engine, run } = setup(presets());
    const t = await engine.tick();
    expect(t.outcome).toBe('OK');
    expect(t.rules.map(r => r.status)).toEqual(['not_fired', 'not_fired', 'not_fired']);
    expect(t.actions).toHaveLength(0);
    expect(run.steps()).toHaveLength(0);
  });
});

describe('tick: lp_removed sells in slices, once per removal', () => {
  it('fires on a removal, sizes inside the floor, continues after cooldown, never re-sells consumed events', async () => {
    const { src, engine, run, mk } = setup(presets());
    await engine.tick();
    src.t += 30_000; src.removeLiquidity(900, 'ev-1');   // 45% of a $2,000 pool
    const t1 = await engine.tick();
    expect(t1.rules[0].status).toBe('fired');
    // Pool after the removal: 550k tokens / $550. The whole 200k bag would get 145.2 worst case < $150 floor; half passes.
    expect(t1.actions[0]).toMatchObject({ action: 'sell', step_id: 'demo:lp-pull:1', summary: expect.stringContaining('50% slice') });
    const r1 = receipt(run, t1.actions[0].receipt_hash);
    expect(receiptHash(r1)).toBe(t1.actions[0].receipt_hash);
    expect(r1.inputs.find(i => i.name === 'liquidity_event')).toMatchObject({ source: 'coingecko', value: { id: 'ev-1', kind: 'remove' } });
    expect(r1.decision.action).toBe('sell');
    expect(BigInt(r1.decision.min_out_raw!)).toBeGreaterThan(0n);
    expect(Number(r1.decision.floor_usd)).toBeGreaterThan(0);
    expect(r1.derived.every(d => d.source === 'ours')).toBe(true);
    // Inside the cooldown: no new step.
    src.t += 60_000;
    expect((await engine.tick()).actions).toHaveLength(0);
    // After the cooldown the episode continues (events consumed, rule no longer fires on them).
    src.t += 5 * 60_000;
    const t3 = await engine.tick();
    expect(t3.rules[0].status).toBe('not_fired');
    expect(t3.actions[0]).toMatchObject({ step_id: 'demo:lp-pull:2', summary: expect.stringContaining('100% slice') });
    // Restart: a new engine on the same ledger continues numbering and keeps the consumed events.
    const again = mk();
    expect(again.state.rules.get('lp-pull')!.consumed.has('ev-1')).toBe(true);
    src.t += 6 * 60_000;
    const t4 = await again.tick();
    expect(t4.actions).toHaveLength(0);                          // the rule's full amount is sold
    expect(t4.rules[0].status).toBe('done');
    // A second removal later: the rule fires again but has nothing left to sell.
    src.t += 6 * 60_000; src.removeLiquidity(300, 'ev-2');
    const t5 = await again.tick();
    expect(t5.rules[0].status).toBe('done');
    expect(t5.actions.filter(a => a.rule_id === 'lp-pull')).toHaveLength(0);
    const steps = run.steps();
    const planned = steps.filter(s => s.state === 'PLANNED').map(s => s.step_id);
    expect(new Set(planned).size).toBe(planned.length);         // no step id twice
    expect(summarize(run).steps_sent_twice).toBe(0);
    const st = loadState(run).rules.get('lp-pull')!;
    expect(st.sold_raw).toBeLessThanOrEqual(src.bag);
  });
  it('a pool that cannot pay the floor writes a skip receipt and sells nothing', async () => {
    const plan = presets();
    (plan.bags[0].rules[0].then as any).max_loss_vs_mark_pct = 1;
    const { src, engine, run } = setup(plan);
    src.removeLiquidity(900, 'ev-1');
    const t = await engine.tick();
    expect(t.actions[0]).toMatchObject({ action: 'skip', step_id: null });
    expect(receipt(run, t.actions[0].receipt_hash).decision.reason).toMatch(/cannot pay the floor/);
    expect(run.steps()).toHaveLength(0);
  });
});

describe('tick: sell_pressure and alerts', () => {
  it('crowd exit needs two polls at least 60 s apart, then sells at most 50% of armed', async () => {
    const { src, engine } = setup(presets());
    src.counts = { buys: 10, sells: 40, buyers: 8, sellers: 30, unique_traders: 36 };
    const a = await engine.tick();
    expect(a.rules[1].status).toBe('not_fired');
    src.t += 30_000; expect((await engine.tick()).rules[1].status).toBe('not_fired');
    src.t += 30_000; const c = await engine.tick();
    expect(c.rules[1].status).toBe('fired');
    expect(c.actions[0]).toMatchObject({ rule_id: 'crowd-exit', action: 'sell', step_id: 'demo:crowd-exit:1' });
  });
  it('gap alert fires once per cooldown', async () => {
    const { src, engine } = setup(presets());
    src.bag = 2_000_000n * 10n ** 6n;   // a bag twice the pool: big gap
    const a = await engine.tick();
    expect(a.actions.find(x => x.rule_id === 'gap-alert')?.action).toBe('alert');
    src.t += 30 * 60_000;
    expect((await engine.tick()).actions.find(x => x.rule_id === 'gap-alert')).toBeUndefined();
    src.t += 31 * 60_000;
    expect((await engine.tick()).actions.find(x => x.rule_id === 'gap-alert')?.action).toBe('alert');
  });
});

describe('ledger', () => {
  it('receipt hash is sha256 of canonical JSON, independent of key order', () => {
    const r = { v: 1, b: { y: 2, x: 1 }, a: [3, { d: 1, c: 2 }] } as any;
    const shuffled = { a: [3, { c: 2, d: 1 }], b: { x: 1, y: 2 }, v: 1 } as any;
    expect(canonicalJson(r)).toBe('{"a":[3,{"c":2,"d":1}],"b":{"x":1,"y":2},"v":1}');
    expect(receiptHash(r)).toBe(receiptHash(shuffled));
    expect(memoText('demo:lp-pull:1', 'f'.repeat(64))).toBe(`exitplan:v1 demo:lp-pull:1 ${'f'.repeat(32)}`);
  });
  it('a SENT step without outcome, or an EXPIRED one, pauses the plan', async () => {
    const { run, mk } = setup(presets());
    run.appendStep({ at: 't', step_id: 'demo:lp-pull:1', rule_id: 'lp-pull', state: 'PLANNED', mode: 'live', amount_raw: '5' });
    run.appendStep({ at: 't', step_id: 'demo:lp-pull:1', rule_id: 'lp-pull', state: 'SENT', mode: 'live', signature: 'sig' });
    expect(loadState(run).paused).toMatch(/sent/);
    const t = await mk().tick();
    expect(t.outcome).toBe('SKIPPED'); expect(t.skip_reason).toMatch(/paused/);
    run.appendStep({ at: 't', step_id: 'demo:lp-pull:1', rule_id: 'lp-pull', state: 'EXPIRED', mode: 'live' });
    expect(loadState(run).paused).toMatch(/EXPIRED/);
    run.appendStep({ at: 't', step_id: 'demo:lp-pull:2', rule_id: 'lp-pull', state: 'PLANNED', mode: 'live', amount_raw: '7' });
    run.appendStep({ at: 't', step_id: 'demo:lp-pull:2', rule_id: 'lp-pull', state: 'CONFIRMED', mode: 'live', amount_raw: '7' });
    const s = loadState(run).rules.get('lp-pull')!;
    expect(s.steps_used).toBe(2); expect(s.sold_raw).toBe(7n);
  });
  it('one process per plan: a live lock refuses, a dead one is taken over', () => {
    const dir = mkdtempSync(join(tmpdir(), 'exitplan-lock-'));
    const run = new RunDir(dir);
    writeFileSync(join(dir, 'lock'), '1');                 // pid 1 is always alive
    expect(() => run.lock()).toThrow(/locked/);
    writeFileSync(join(dir, 'lock'), '999999999');         // no such process
    expect(() => run.lock()).not.toThrow();
    run.unlock();
  });
});

describe('a step that does not finish stops the plan (no second send)', () => {
  /** Runs a quiet tick, then a 45% liquidity removal so lp-pull sells; returns that tick. */
  async function sellOnce(executor: Executor) {
    const ctx = setup(presets(), new FakeSource(), undefined, executor);
    await ctx.engine.tick();
    ctx.src.t += 30_000; ctx.src.removeLiquidity(900, 'ev-1');
    return { ...ctx, t1: await ctx.engine.tick() };
  }

  for (const state of ['SENT', 'EXPIRED', 'FAILED', 'REFUSED'] as const) {
    it(`${state}: paused in this process, the next tick skips, and a restart stays paused`, async () => {
      const { t1, engine, src, run, mk } = await sellOnce({ kind: 'live', async execute() { return { state, note: `went ${state}`, signature: 'sig1' }; } });
      expect(t1.actions[0].summary).toMatch(new RegExp(`^${state}`));
      expect(engine.state.paused).toMatch(state === 'SENT' ? /sent/ : new RegExp(state));
      src.t += 10 * 60_000; src.removeLiquidity(500, 'ev-2');
      const t2 = await engine.tick();
      expect(t2.outcome).toBe('SKIPPED'); expect(t2.skip_reason).toMatch(/paused/); expect(t2.actions).toHaveLength(0);
      expect(loadState(run).paused).not.toBeNull();
      expect((await mk().tick()).skip_reason).toMatch(/paused/);
    });
  }

  it('an executor that throws is recorded as FAILED and pauses the plan', async () => {
    const { t1, engine, run } = await sellOnce({ kind: 'live', async execute() { throw new Error('rpc timeout'); } });
    expect(t1.actions[0].summary).toMatch(/^FAILED/);
    expect(engine.state.paused).toMatch(/rpc timeout/);
    expect(run.steps().at(-1)).toMatchObject({ state: 'FAILED', note: expect.stringContaining('rpc timeout') });
  });

  it('a live step whose last line is PLANNED pauses on restart; a dry-run one does not', () => {
    const live = setup(presets());
    live.run.appendStep({ at: 't', step_id: 'demo:lp-pull:1', rule_id: 'lp-pull', state: 'PLANNED', mode: 'live', amount_raw: '5' });
    expect(loadState(live.run).paused).toMatch(/planned live but has no recorded outcome/);
    const dry = setup(presets());
    dry.run.appendStep({ at: 't', step_id: 'demo:lp-pull:1', rule_id: 'lp-pull', state: 'PLANNED', mode: 'dry-run', amount_raw: '5' });
    expect(loadState(dry.run).paused).toBeNull();
  });
});

describe('executor pre-send check', () => {
  const order = (over: Partial<StepOrder> = {}): StepOrder => ({ step_id: 'demo:lp-pull:1', rule_id: 'lp-pull', mint: MINT, decimals: 6,
    wallet: WALLET, amount_raw: 1_000_000n, min_out_raw: 5_000_000n, receipt_hash: 'h'.repeat(64), memo: 'm', oldest_as_of: new Date(T0).toISOString(), ...over });

  it('passes fresh inputs and a rebuilt route at or above the minimum', () => {
    expect(preflight(order(), new Date(T0 + 30_000)).ok).toBe(true);
    expect(preflight(order(), new Date(T0 + 30_000), 5_000_000n).ok).toBe(true);
  });
  it('refuses inputs older than 90 s at sending time', () => {
    const p = preflight(order(), new Date(T0 + 91_000));
    expect(p.ok).toBe(false); if (!p.ok) expect(p.reason).toMatch(/91 s old/);
  });
  it('refuses a rebuilt route that guarantees less than the receipt', () => {
    const p = preflight(order(), new Date(T0 + 10_000), 4_999_999n);
    expect(p.ok).toBe(false); if (!p.ok) expect(p.reason).toMatch(/below the receipt's minimum/);
  });
  it('the engine passes the oldest input time, and a dry-run executor running late refuses and pauses', async () => {
    let seen: StepOrder | null = null;
    const late = dryRunExecutor(() => new Date(Date.parse(seen!.oldest_as_of) + 120_000));
    const spy: Executor = { kind: 'dry-run', async execute(o) { seen = o; return late.execute(o); } };
    const ctx = setup(presets(), new FakeSource(), undefined, spy);
    await ctx.engine.tick();
    ctx.src.t += 30_000; ctx.src.staleS = 20; ctx.src.removeLiquidity(900, 'ev-1');
    const t1 = await ctx.engine.tick();
    expect(seen!.oldest_as_of).toBe(new Date(ctx.src.t - 20_000).toISOString());
    expect(t1.actions[0].summary).toMatch(/^REFUSED/);
    expect(ctx.engine.state.paused).toMatch(/120 s old/);
  });
});
