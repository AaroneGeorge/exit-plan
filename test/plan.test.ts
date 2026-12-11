import { describe, expect, it } from 'vitest';
import { checkPlan, makePlan, planSentences, planText, ruleSentence, PRESETS } from '../src/engine/plan.ts';
import { sha256Hex } from '../src/lib/hash.ts';

const W = 'GELC1pQXrrEDvJc9YVcKVQo7LQogCZVCma7oC8rDFghS';
const M = 'L1NDYkXzdVm5VYNC58SUuZJWKkGfg3RQGaAfxSQQar6';
const P = 'pdRbDxjbxCfpdXknK7iSTosB4JgXZyxtyTiPdmFNh1S';

// The example in spec v2 section 4, with real addresses filled in.
const specExample = {
  version: 1, wallet: W, output: 'USDC',
  bags: [{ mint: M, pool: P, armed_pct: 100, note: 'why I hold this', rules: [
    { id: 'lp-pull', when: { type: 'lp_removed', window_min: 60, min_pct_of_reserve: 30 },
      then: { sell_pct_of_armed: 100, max_loss_vs_mark_pct: 25, max_steps: 3, cooldown_min: 5 } },
    { id: 'crowd-exit', when: { type: 'sell_pressure', window: 'h1', min_sellers_per_buyer: 2, min_unique_traders: 20 },
      then: { sell_pct_of_armed: 50, max_loss_vs_mark_pct: 10, max_steps: 2, cooldown_min: 10 } },
    { id: 'gap-alert', when: { type: 'exit_gap', min_gap_pct: 25 }, then: { alert_only: true } }] }],
};
const clone = () => structuredClone(specExample) as any;
const fail = (p: unknown) => { const r = checkPlan(JSON.stringify(p)); if (r.ok) throw new Error('expected a refusal'); return r; };

describe('plan.json', () => {
  it('accepts the spec example and hashes the exact file bytes', () => {
    const text = JSON.stringify(specExample);
    const r = checkPlan(text);
    expect(r.ok).toBe(true);
    if (r.ok) { expect(r.sha256).toBe(sha256Hex(text)); expect(r.plan.bags[0].rules[2].then).toEqual({ alert_only: true, cooldown_min: 60 }); }
  });
  it('makePlan from the three presets equals the spec example rules', () => {
    const p = makePlan({ wallet: W, mint: M, pool: P });
    expect(p.bags[0].rules.map(r => r.id)).toEqual(['lp-pull', 'crowd-exit', 'gap-alert']);
    expect(checkPlan(planText(p)).ok).toBe(true);
    const fromSpec = checkPlan(JSON.stringify(specExample));
    if (fromSpec.ok) expect(p.bags[0].rules).toEqual(fromSpec.plan.bags[0].rules);
  });
  it('rejects unknown keys and names the field', () => {
    const p = clone(); p.bags[0].rules[0].then.slippage = 5;
    expect(fail(p).field).toBe('bags.0.rules.0.then');
    const q = clone(); q.extra = 1;
    expect(fail(q).field).toBe('(root)');
  });
  it('bounds every number', () => {
    const cases: [(p: any) => void, string][] = [
      [p => { p.bags[0].armed_pct = 0; }, 'bags.0.armed_pct'],
      [p => { p.bags[0].armed_pct = 101; }, 'bags.0.armed_pct'],
      [p => { p.bags[0].rules[0].when.min_pct_of_reserve = 150; }, 'bags.0.rules.0.when.min_pct_of_reserve'],
      [p => { p.bags[0].rules[1].when.window = 'h2'; }, 'bags.0.rules.1.when.window'],
      [p => { p.bags[0].rules[2].when.min_gap_pct = 0.5; }, 'bags.0.rules.2.when.min_gap_pct'],
    ];
    for (const [mut, field] of cases) { const p = clone(); mut(p); expect(fail(p).field).toBe(field); }
    // then-union errors are reported on the then object
    for (const mut of [(p: any) => { p.bags[0].rules[0].then.max_steps = 4; }, (p: any) => { p.bags[0].rules[0].then.max_loss_vs_mark_pct = 60; },
      (p: any) => { p.bags[0].rules[0].then.cooldown_min = 0; }]) {
      const p = clone(); mut(p); expect(fail(p).field).toMatch(/^bags\.0\.rules\.0\.then/);
    }
  });
  it('refuses a bad address, a duplicate rule id, a non-USDC output and non-JSON', () => {
    const a = clone(); a.bags[0].mint = 'LINDY'; expect(fail(a).field).toBe('bags.0.mint');
    const b = clone(); b.bags[0].rules[1].id = 'lp-pull'; expect(fail(b).message).toMatch(/used twice/);
    const c = clone(); c.output = 'SOL'; expect(fail(c).field).toBe('output');
    expect(checkPlan('{ not json').ok).toBe(false);
  });
  it('prints each preset back as one sentence', () => {
    expect(ruleSentence(PRESETS['lp-pull'])).toBe("LP pull: when liquidity providers take out, net, at least 30% of the pool's reserve within 60 minutes, "
      + 'sell up to 100% of the armed amount in at most 3 steps at least 5 minutes apart, never more than 25% under the CoinGecko price.');
    expect(ruleSentence(PRESETS['crowd-exit'])).toBe('Crowd exit: when in the last hour there are at least 2 sellers per buyer, more sells than buys and '
      + 'at least 20 unique traders, on two polls at least 60 seconds apart, sell up to 50% of the armed amount in at most 2 steps at least 10 minutes apart, '
      + 'never more than 10% under the CoinGecko price.');
    expect(ruleSentence(PRESETS['gap-alert'])).toBe('Gap alert: when the armed amount would sell at least 25% under the CoinGecko price, alert only, at most once every 60 minutes.');
    expect(planSentences(makePlan({ wallet: W, mint: M, pool: P }))).toHaveLength(4);
  });
});
