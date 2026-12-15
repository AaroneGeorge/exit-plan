// One tick (spec 5b): fetch -> fail-closed gate -> evaluate -> size -> write the receipt and its hash -> execute.
// The same code runs live, in dry-run and in replay; only the DataSource and the Executor differ.
import type { DecisionAction, Derived, Mode, Receipt, ReceiptInput, StepState, TickLine, TickRuleLine, TriggerResult } from '../types.ts';
import type { FetchError } from '../types.ts';
import { isSell, type Bag, type Plan, type Rule } from './plan.ts';
import { exitGap, input, lpRemoved, sellPressure, type CountsPoll } from './triggers.ts';
import { checkAges, checkAgreement, checkFetches, checkMint, priceAgreement, type Agreement } from './gate.ts';
import { pctOf, sizeStep, toTokens, USDC_DECIMALS, type SliceQuote } from './sizing.ts';
import { DONE_STATES, loadState, memoText, type LedgerState, type RuleState, type RunStore } from './store.ts';
import { priceOf, type BalanceView, type DataSource, type EventsRes, type Meta, type PoolView } from './sources.ts';
import type { WindowKey } from '../lib/schemas.ts';

export interface StepOrder {
  step_id: string; rule_id: string; mint: string; decimals: number; wallet: string;
  amount_raw: bigint; min_out_raw: bigint; receipt_hash: string; memo: string;
  /** The oldest as_of among the inputs behind this decision; an executor refuses to send once it is too old (preflight). */
  oldest_as_of: string;
}
export interface Executor {
  readonly kind: 'dry-run' | 'paper' | 'devnet' | 'live';
  execute(o: StepOrder): Promise<{ state: StepState; note: string; signature?: string }>;
}

export interface EngineOpts {
  plan: Plan;
  plan_sha256: string;
  /** Short name used in step ids: plan.name or the first 8 hex of the plan hash. */
  plan_tag: string;
  source: DataSource;
  executor: Executor;
  run: RunStore;
  tolerancePct: (pool: string) => number;
  banner?: string;
  print?: (line: string) => void;
  /** Sees every rule's full result (evidence included) as it is evaluated; the page shows it as "what each rule sees now". */
  onRule?: (r: TriggerResult) => void;
}

const r2 = (n: number) => Math.round(n * 100) / 100;
const fmtTokens = (raw: bigint, d: number) => toTokens(raw, d).toLocaleString('en-US', { maximumFractionDigits: 2 });
const POLL_KEEP_MS = 15 * 60_000;

interface CountsSnap { as_of: string; counts: PoolView['counts']; env: Meta }

export class Engine {
  private o: EngineOpts;
  private st: LedgerState;
  private polls = new Map<string, CountsSnap[]>();
  private print: (l: string) => void;
  constructor(o: EngineOpts) {
    this.o = o;
    this.st = loadState(o.run);
    this.print = o.print ?? (() => {});
  }
  get state() { return this.st; }

  private rs(id: string): RuleState {
    let s = this.st.rules.get(id);
    if (!s) { s = { steps_used: 0, sold_raw: 0n, armed_raw: null, consumed: new Set(), last_action_at: null, open_episode: false }; this.st.rules.set(id, s); }
    return s;
  }

  async tick(): Promise<TickLine> {
    const { plan, source, run } = this.o;
    const now = source.now();
    const calls0 = source.calls();
    const line: TickLine = { tick: this.st.nextTick++, at: now.toISOString(), mode: source.mode, plan_sha256: this.o.plan_sha256,
      outcome: 'OK', rules: [], actions: [], calls: { coingecko: 0, jupiter: 0, solana: 0 } };
    const finish = (skip?: string): TickLine => {
      const c = source.calls();
      line.calls = { coingecko: c.coingecko - calls0.coingecko, jupiter: c.jupiter - calls0.jupiter, solana: c.solana - calls0.solana };
      if (skip) { line.outcome = 'SKIPPED'; line.skip_reason = skip; this.print(`  SKIPPED: ${skip}`); }
      run.appendTick(line);
      return line;
    };
    this.print(`tick ${line.tick} at ${line.at} (${source.mode})`);
    if (this.st.paused) return finish(`plan paused: ${this.st.paused}`);

    // 1. Fetch, all through the envelope.
    const pr = await source.pools([...new Set(plan.bags.map(b => b.pool))]);
    if (!pr.ok) { const g = checkFetches([pr.error]); return finish(g.ok ? 'fetch failed' : g.reason); }
    const quoteMemo = new Map<string, Promise<SliceQuote>>();
    const quote = (mint: string, amt: bigint) => {
      const k = `${mint}:${amt}`;
      if (!quoteMemo.has(k)) quoteMemo.set(k, source.quote(mint, amt, plan.wallet));
      return quoteMemo.get(k)!;
    };
    const ctxs: BagCtx[] = [];
    const errors: FetchError[] = [];
    for (const bag of plan.bags) {
      const pool = pr.pools.get(bag.pool);
      if (!pool) return finish(`pool ${bag.pool} is missing from the CoinGecko response`);
      const balR = await source.balance(plan.wallet, bag.mint);
      if (!balR.ok) { errors.push(balR.error); continue; }
      const bal = balR.bal;
      const needsEvents = bag.rules.some(r => r.when.type === 'lp_removed');
      const ev: EventsRes | null = needsEvents ? await source.events(bag.pool, pool.dex) : null;
      if (ev && !ev.ok) { errors.push(ev.error); continue; }
      const price = priceOf(pool, bag.mint);
      const armed = pctOf(bal.amount_raw, bag.armed_pct);
      const decimals = bal.decimals ?? 0;
      // Probe for the two-sources check: 1% of the armed amount, capped at 2% of the pool reserve (the size the
      // recorder quotes, so the tolerance learned from recorder data applies to it).
      let probeAmt = pctOf(armed, 1);
      if (price && pool.reserve_usd) {
        const cap = BigInt(Math.floor((0.02 * pool.reserve_usd / price) * 10 ** Math.min(decimals, 9))) * 10n ** BigInt(Math.max(decimals - 9, 0));
        if (cap > 0n && cap < probeAmt) probeAmt = cap;
      }
      const probe = probeAmt > 0n ? await quote(bag.mint, probeAmt) : { ok: false as const, missing: 'nothing armed to probe' };
      const dumpAll = bag.rules.some(r => r.when.type === 'exit_gap') && armed > 0n ? await quote(bag.mint, armed) : null;
      ctxs.push({ bag, pool, bal, ev, price, armed, decimals, probeAmt, probe, dumpAll });
    }

    // 2. Gate. Ages and the decision are measured at this moment, after every fetch has returned.
    const decided = source.now();
    const f = checkFetches(errors);
    if (!f.ok) return finish(f.reason);
    for (const c of ctxs) {
      const ages = [{ name: 'pool reserve', as_of: c.pool.reserve_env.as_of }, { name: 'pool price', as_of: c.pool.price_env.as_of },
        { name: 'pool counts', as_of: c.pool.counts_env.as_of }, { name: 'wallet balance', as_of: c.bal.env.as_of }];
      if (c.ev?.ok && 'env' in c.ev) ages.push({ name: 'liquidity events', as_of: c.ev.env.as_of });
      if (c.probe.ok) ages.push({ name: 'probe quote', as_of: c.probe.env.as_of });
      if (c.dumpAll?.ok) ages.push({ name: 'armed-amount quote', as_of: c.dumpAll.env.as_of });
      const a = checkAges(decided, ages);
      if (!a.ok) return finish(a.reason);
      c.oldest_as_of = ages.reduce((m, x) => (Date.parse(x.as_of) < Date.parse(m) ? x.as_of : m), ages[0].as_of);
      const m = checkMint({ mint: c.bag.mint, pool: c.bag.pool, base_mint: c.pool.base_mint, quote_mint: c.pool.quote_mint, balance_raw: c.bal.amount_raw });
      if (!m.ok) return finish(m.reason);
      c.agreement = priceAgreement(c.price, c.probe.ok ? { tokens: toTokens(c.probeAmt, c.decimals), out_usdc: toTokens(c.probe.out_raw, USDC_DECIMALS), env: c.probe.env }
        : { missing: c.probe.missing }, this.o.tolerancePct(c.bag.pool));
      const g = checkAgreement(c.agreement, source.mode);
      if (!g.ok) return finish(g.reason);
    }

    // 3-6. Evaluate, size, write the receipt, execute.
    for (const c of ctxs) {
      this.rememberCounts(c.pool);
      let soldThisTick = false;
      for (const rule of c.bag.rules) {
        const res = this.evaluate(rule, c, decided);
        this.o.onRule?.(res);
        const rl: TickRuleLine = { rule_id: rule.id, status: res.status, value: res.value, threshold: res.threshold, reason: res.reason };
        line.rules.push(rl);
        const s = this.rs(rule.id);
        const then = rule.then;
        const coolMs = then.cooldown_min * 60_000;
        const cooling = s.last_action_at !== null && decided.getTime() - s.last_action_at < coolMs;
        if (!isSell(then)) {
          if (!res.fired) { this.print(`  [${res.status}] ${rule.id}: ${res.reason}`); continue; }
          if (cooling) { rl.status = 'cooldown'; this.print(`  [fired, alert cooling down] ${rule.id}: ${res.reason}`); continue; }
          this.print(`  [fired] ${rule.id}: ${res.reason}`);
          const hash = this.writeDecision('alert', rule, c, res, decided, null, { amount_raw: null, min_out_raw: null, floor_usd: null,
            reason: `${rule.id} fired: ${res.reason}. Alert only.` }, [], []);
          s.last_action_at = decided.getTime();
          line.actions.push({ rule_id: rule.id, action: 'alert', step_id: null, receipt_hash: hash, summary: `ALERT ${rule.id}: ${res.reason}` });
          this.print(`  -> ALERT ${rule.id}; receipt ${hash}`);
          continue;
        }
        const wants = res.fired || (rule.when.type === 'lp_removed' && s.open_episode);
        const base = s.armed_raw ?? c.armed;
        const target = pctOf(base, then.sell_pct_of_armed);
        let remaining = target - s.sold_raw;
        if (remaining > c.bal.amount_raw) remaining = c.bal.amount_raw;
        if (!wants) { this.print(`  [${res.status}] ${rule.id}: ${res.reason}`); continue; }
        const why = res.fired ? res.reason : `continuing the sale started on an earlier liquidity removal (${res.reason})`;
        if (s.steps_used >= then.max_steps) { rl.status = 'done'; this.print(`  [done] ${rule.id}: all ${then.max_steps} steps used`); continue; }
        if (remaining <= 0n) { rl.status = 'done'; this.print(`  [done] ${rule.id}: the rule's full amount is sold`); continue; }
        if (cooling) { rl.status = 'cooldown'; this.print(`  [${res.status}, cooling down ${then.cooldown_min} min] ${rule.id}: ${why}`); continue; }
        if (soldThisTick) { this.print(`  [${res.status}] ${rule.id}: another rule already sold from this bag this tick`); continue; }
        this.print(`  [${res.status}] ${rule.id}: ${why}`);
        const size = c.price === null
          ? { ok: false as const, reason: 'no CoinGecko price', tried: [], derived: [] as Derived[] }
          : await sizeStep({ remaining_raw: remaining, decimals: c.decimals, price_usd: c.price, max_loss_vs_mark_pct: then.max_loss_vs_mark_pct,
            quote: amt => quote(c.bag.mint, amt) });
        s.last_action_at = decided.getTime();
        if (!size.ok) {
          const reason = `${rule.id} fired: ${why}. Skipped: ${size.reason}.`;
          const hash = this.writeDecision('skip', rule, c, res, decided, null, { amount_raw: null, min_out_raw: null, floor_usd: null, reason }, [], size.derived);
          line.actions.push({ rule_id: rule.id, action: 'skip', step_id: null, receipt_hash: hash, summary: `SKIP ${rule.id}: ${size.reason}` });
          this.print(`  -> SKIP ${rule.id}: ${size.reason}; receipt ${hash}`);
          continue;
        }
        const n = s.steps_used + 1;
        const stepId = `${this.o.plan_tag}:${rule.id}:${n}`;
        const sliceInputs = [input(size.quote, 'quote_slice_min_out_usdc', String(r2(size.worst_usdc)), { label: size.quote.label })];
        const reason = `${rule.id} fired: ${why}. Largest slice inside the floor: ${size.pct}% of what the rule may still sell `
          + `(${fmtTokens(size.amount_raw, c.decimals)} tokens) for at least ${r2(size.worst_usdc)} USDC, floor $${r2(size.floor_usd)}.`;
        const hash = this.writeDecision('sell', rule, c, res, decided, stepId, { amount_raw: size.amount_raw.toString(),
          min_out_raw: size.min_out_raw.toString(), floor_usd: String(r2(size.floor_usd)), reason }, sliceInputs, size.derived);
        run.appendStep({ at: decided.toISOString(), step_id: stepId, rule_id: rule.id, state: 'PLANNED', mode: source.mode, receipt_hash: hash,
          amount_raw: size.amount_raw.toString(), min_out_raw: size.min_out_raw.toString(), armed_raw: base.toString(),
          ...(res.event_ids?.length ? { consumed_event_ids: res.event_ids } : {}) });
        s.steps_used = n; s.armed_raw = base;
        for (const id of res.event_ids ?? []) s.consumed.add(id);
        if (rule.when.type === 'lp_removed' && res.event_ids?.length) s.open_episode = true;
        const memo = memoText(stepId, hash);
        const oldest = [c.oldest_as_of ?? decided.toISOString(), size.quote.as_of].reduce((m, x) => (Date.parse(x) < Date.parse(m) ? x : m));
        let ex: Awaited<ReturnType<Executor['execute']>>;
        try {
          ex = await this.o.executor.execute({ step_id: stepId, rule_id: rule.id, mint: c.bag.mint, decimals: c.decimals, wallet: plan.wallet,
            amount_raw: size.amount_raw, min_out_raw: size.min_out_raw, receipt_hash: hash, memo, oldest_as_of: oldest });
        } catch (e) {
          // An executor that throws may or may not have sent: record it as FAILED, which pauses the plan below.
          ex = { state: 'FAILED', note: `the executor stopped with an error: ${e instanceof Error ? e.message : String(e)}` };
        }
        run.appendStep({ at: source.now().toISOString(), step_id: stepId, rule_id: rule.id, state: ex.state, mode: source.mode, receipt_hash: hash,
          amount_raw: size.amount_raw.toString(), note: ex.note, ...(ex.signature ? { signature: ex.signature } : {}) });
        const done = DONE_STATES.includes(ex.state);
        if (done) s.sold_raw += size.amount_raw;
        soldThisTick = true;
        line.actions.push({ rule_id: rule.id, action: 'sell', step_id: stepId, receipt_hash: hash,
          summary: `${ex.state} ${stepId}: ${size.pct}% slice, min ${r2(size.worst_usdc)} USDC` });
        this.print(`  -> ${ex.note}`);
        this.print(`     receipt ${hash}; memo ${memo}`);
        if (!done) {
          // Anything but a finished step (sent without a result, expired, failed, refused, thrown) stops the plan in
          // this process too, not only after a restart: no further step may be sent until a person looks.
          this.st.paused = ex.state === 'SENT'
            ? `step ${stepId} was sent and its outcome is not recorded; resolve it from signature ${ex.signature ?? '(none)'} first`
            : `step ${stepId} ended ${ex.state}: ${ex.note}; the plan is paused until a person looks`;
          this.print(`  PAUSED: ${this.st.paused}`);
          return finish();
        }
      }
    }
    return finish();
  }

  private rememberCounts(p: PoolView) {
    const list = this.polls.get(p.address) ?? [];
    const last = list.at(-1);
    if (!last || last.as_of !== p.counts_env.as_of) list.push({ as_of: p.counts_env.as_of, counts: p.counts, env: p.counts_env });
    const cutoff = Date.parse(p.counts_env.as_of) - POLL_KEEP_MS;
    this.polls.set(p.address, list.filter(x => Date.parse(x.as_of) >= cutoff));
  }

  private evaluate(rule: Rule, c: BagCtx, now: Date): TriggerResult {
    const w = rule.when;
    switch (w.type) {
      case 'lp_removed':
        return lpRemoved({ rule_id: rule.id, when: w, now, dex: c.pool.dex, reserve_usd: c.pool.reserve_usd, reserve_env: c.pool.reserve_env,
          events: c.ev && 'env' in c.ev ? c.ev.env : { unavailable: c.ev && 'unavailable' in c.ev ? c.ev.unavailable : 'no events fetched' },
          consumed: this.rs(rule.id).consumed });
      case 'sell_pressure': {
        const polls: CountsPoll[] = (this.polls.get(c.pool.address) ?? []).map(p => ({ as_of: p.as_of, env: p.env,
          counts: p.counts?.[w.window as WindowKey] ?? null }));
        return sellPressure({ rule_id: rule.id, when: w, polls });
      }
      case 'exit_gap':
        return exitGap({ rule_id: rule.id, when: w, armed_tokens: toTokens(c.armed, c.decimals), price_usd: c.price,
          price_field: c.pool.base_mint === c.bag.mint ? 'base_token_price_usd' : 'quote_token_price_usd', price_env: c.pool.price_env,
          quote: c.dumpAll?.ok ? { out_usdc: toTokens(c.dumpAll.out_raw, USDC_DECIMALS), env: c.dumpAll.env }
            : { missing: c.dumpAll ? c.dumpAll.missing : 'no quote for the armed amount' } });
    }
  }

  private writeDecision(action: DecisionAction, rule: Rule, c: BagCtx, res: TriggerResult, now: Date, stepId: string | null,
    decision: Omit<Receipt['decision'], 'action'>, extraInputs: ReceiptInput[], extraDerived: Derived[]): string {
    const priceName = c.pool.base_mint === c.bag.mint ? 'base_token_price_usd' : 'quote_token_price_usd';
    const inputs: ReceiptInput[] = [...res.evidence];
    if (c.price !== null && !inputs.some(i => i.name === priceName)) inputs.push(input(c.pool.price_env, priceName, String(c.price)));
    inputs.push(input(c.bal.env, 'wallet_balance_raw', c.bal.amount_raw.toString()));
    if (c.dumpAll?.ok && !inputs.some(i => i.name === 'quote_out_usdc')) {
      inputs.push(input(c.dumpAll.env, 'quote_dump_all_out_usdc', String(r2(toTokens(c.dumpAll.out_raw, USDC_DECIMALS)))));
    }
    inputs.push(...extraInputs);
    const derived: Derived[] = [...res.derived,
      { name: 'armed_raw', value: c.armed.toString(), source: 'ours', formula: `wallet balance x ${c.bag.armed_pct}%` }, ...extraDerived];
    const ag = c.agreement;
    if (ag && ag.status !== 'unavailable') {
      inputs.push(input(ag.probe, 'probe_quote_implied_price_usd', String(ag.implied_usd), { label: ag.probe.label }));
      derived.push({ name: 'price_diff_pct', value: ag.diff_pct, source: 'ours', formula: `|1 - Jupiter implied price / CoinGecko price| x 100, tolerance ${ag.tolerance_pct}%` });
    } else if (ag) {
      derived.push({ name: 'price_diff_pct', value: null, source: 'ours', formula: `not checked: ${ag.reason}` });
    }
    const receipt: Receipt = { v: 1, kind: 'decision', mode: this.o.source.mode as Mode, step_id: stepId, rule_id: rule.id,
      plan_sha256: this.o.plan_sha256, decided_at: now.toISOString(), wallet: this.o.plan.wallet, mint: c.bag.mint, pool: c.bag.pool,
      ...(c.bag.note ? { note: c.bag.note } : {}), ...(this.o.banner ? { banner: this.o.banner } : {}),
      inputs, derived, decision: { action, ...decision } };
    return this.o.run.writeReceipt(receipt);
  }
}

interface BagCtx {
  bag: Bag; pool: PoolView; bal: BalanceView; ev: EventsRes | null; price: number | null;
  armed: bigint; decimals: number; probeAmt: bigint; probe: SliceQuote; dumpAll: SliceQuote | null; agreement?: Agreement;
  oldest_as_of?: string;
}
