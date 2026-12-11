// plan.json: schema, presets and the one-sentence print-back (spec section 4). Unknown keys are rejected and every
// number is bounded. The file's sha256 goes into every receipt.
import { z } from 'zod';
import { WINDOWS } from '../lib/schemas.ts';
import { sha256Hex } from '../lib/hash.ts';

const Address = z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/, 'must be a base58 Solana address');
const Pct = z.number().min(1, 'at least 1').max(100, 'at most 100');

export const WhenLpRemoved = z.object({
  type: z.literal('lp_removed'),
  window_min: z.number().int().min(1).max(1440),
  min_pct_of_reserve: Pct,
}).strict();
export const WhenSellPressure = z.object({
  type: z.literal('sell_pressure'),
  window: z.enum(WINDOWS),
  min_sellers_per_buyer: z.number().min(1).max(100),
  min_unique_traders: z.number().int().min(1).max(1_000_000),
}).strict();
export const WhenExitGap = z.object({
  type: z.literal('exit_gap'),
  min_gap_pct: Pct,
}).strict();
export const When = z.discriminatedUnion('type', [WhenLpRemoved, WhenSellPressure, WhenExitGap]);

export const ThenSell = z.object({
  sell_pct_of_armed: Pct,
  max_loss_vs_mark_pct: z.number().min(1).max(50),
  max_steps: z.number().int().min(1).max(3),
  cooldown_min: z.number().int().min(1).max(1440),
}).strict();
export const ThenAlert = z.object({
  alert_only: z.literal(true),
  cooldown_min: z.number().int().min(1).max(1440).default(60),
}).strict();
export const Then = z.union([ThenSell, ThenAlert]);

export const Rule = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/, 'lowercase letters, digits and dashes, at most 32'),
  when: When,
  then: Then,
}).strict();

export const Bag = z.object({
  mint: Address,
  pool: Address,
  armed_pct: Pct,
  note: z.string().max(200).optional(),
  rules: z.array(Rule).min(1).max(10),
}).strict();

export const Plan = z.object({
  version: z.literal(1),
  name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/).optional(),
  /** A Solana address; "paper" only in replay (a bag that exists only in the fixture). */
  wallet: z.union([Address, z.literal('paper')]),
  output: z.literal('USDC'),
  bags: z.array(Bag).min(1).max(5),
}).strict().superRefine((p, ctx) => {
  const seen = new Set<string>();
  p.bags.forEach((b, bi) => b.rules.forEach((r, ri) => {
    if (seen.has(r.id)) ctx.addIssue({ code: 'custom', path: ['bags', bi, 'rules', ri, 'id'], message: `rule id "${r.id}" is used twice` });
    seen.add(r.id);
  }));
});

export type Plan = z.infer<typeof Plan>;
export type Bag = z.infer<typeof Bag>;
export type Rule = z.infer<typeof Rule>;
export type ThenSell = z.infer<typeof ThenSell>;
export type ThenAlert = z.infer<typeof ThenAlert>;
export const isSell = (t: Rule['then']): t is ThenSell => !('alert_only' in t);

export type PlanCheck = { ok: true; plan: Plan; sha256: string } | { ok: false; field: string; message: string };

/** Validates plan text; refuses the whole file on the first error and names the field. */
export function checkPlan(text: string): PlanCheck {
  let json: unknown;
  try { json = JSON.parse(text); } catch (e) { return { ok: false, field: '(file)', message: `not JSON: ${(e as Error).message}` }; }
  const r = Plan.safeParse(json);
  if (!r.success) {
    const i = r.error.issues[0];
    return { ok: false, field: i.path.join('.') || '(root)', message: i.message };
  }
  return { ok: true, plan: r.data, sha256: sha256Hex(text) };
}

// ---------- presets (spec section 4) ----------
export const PRESET_IDS = ['lp-pull', 'crowd-exit', 'gap-alert'] as const;
export type PresetId = typeof PRESET_IDS[number];

export const PRESETS: Record<PresetId, Rule> = {
  'lp-pull': { id: 'lp-pull', when: { type: 'lp_removed', window_min: 60, min_pct_of_reserve: 30 },
    then: { sell_pct_of_armed: 100, max_loss_vs_mark_pct: 25, max_steps: 3, cooldown_min: 5 } },
  'crowd-exit': { id: 'crowd-exit', when: { type: 'sell_pressure', window: 'h1', min_sellers_per_buyer: 2, min_unique_traders: 20 },
    then: { sell_pct_of_armed: 50, max_loss_vs_mark_pct: 10, max_steps: 2, cooldown_min: 10 } },
  'gap-alert': { id: 'gap-alert', when: { type: 'exit_gap', min_gap_pct: 25 }, then: { alert_only: true, cooldown_min: 60 } },
};

export const PRESET_NAMES: Record<PresetId, string> = { 'lp-pull': 'LP pull', 'crowd-exit': 'Crowd exit', 'gap-alert': 'Gap alert' };

export interface MakePlanArgs { wallet: string; mint: string; pool: string; armed_pct?: number; presets?: PresetId[]; name?: string; note?: string }

/** Builds a plan from presets; the page's "Download plan" and the CLI use this, so nobody writes rules by hand. */
export function makePlan(a: MakePlanArgs): Plan {
  const plan = {
    version: 1 as const, ...(a.name ? { name: a.name } : {}), wallet: a.wallet, output: 'USDC' as const,
    bags: [{ mint: a.mint, pool: a.pool, armed_pct: a.armed_pct ?? 100, ...(a.note ? { note: a.note } : {}),
      rules: (a.presets ?? [...PRESET_IDS]).map(id => structuredClone(PRESETS[id])) }],
  };
  return Plan.parse(plan);
}

/** Serialises a plan the way it is stored (2-space JSON + newline); the sha256 is taken over these bytes. */
export const planText = (p: Plan) => JSON.stringify(p, null, 2) + '\n';

// ---------- print-back ----------
const WINDOW_WORDS: Record<string, string> = { m5: '5 minutes', m15: '15 minutes', m30: '30 minutes', h1: 'hour', h6: '6 hours', h24: '24 hours' };
const short = (a: string) => (a.length > 12 ? `${a.slice(0, 4)}…${a.slice(-4)}` : a);
const mins = (n: number) => (n === 1 ? '1 minute' : `${n} minutes`);

export function whenSentence(w: Rule['when']): string {
  switch (w.type) {
    case 'lp_removed':
      return `when liquidity providers take out, net, at least ${w.min_pct_of_reserve}% of the pool's reserve within ${mins(w.window_min)}`;
    case 'sell_pressure':
      return `when in the last ${WINDOW_WORDS[w.window]} there are at least ${w.min_sellers_per_buyer} sellers per buyer, more sells than buys `
        + `and at least ${w.min_unique_traders} unique traders, on two polls at least 60 seconds apart`;
    case 'exit_gap':
      return `when the armed amount would sell at least ${w.min_gap_pct}% under the CoinGecko price`;
  }
}

export function thenSentence(t: Rule['then']): string {
  if (!isSell(t)) return `alert only, at most once every ${mins(t.cooldown_min)}`;
  const steps = t.max_steps === 1 ? 'in one step' : `in at most ${t.max_steps} steps at least ${mins(t.cooldown_min)} apart`;
  return `sell up to ${t.sell_pct_of_armed}% of the armed amount ${steps}, never more than ${t.max_loss_vs_mark_pct}% under the CoinGecko price`;
}

export function ruleSentence(r: Rule): string {
  const name = (PRESET_NAMES as Record<string, string>)[r.id] ?? r.id;
  return `${name}: ${whenSentence(r.when)}, ${thenSentence(r.then)}.`;
}

export function planSentences(p: Plan): string[] {
  const out: string[] = [];
  for (const b of p.bags) {
    out.push(`Bag ${short(b.mint)} in pool ${short(b.pool)} (wallet ${short(p.wallet)}), ${b.armed_pct}% of the balance armed, sold into ${p.output}:`);
    for (const r of b.rules) out.push(`  - ${ruleSentence(r)}`);
  }
  return out;
}
