// "Check this bag" (spec 3b): the agent's own engine, one dry-run tick, for any wallet and mint, with the three presets.
// Nothing is signed. The hosted page has no Solana RPC (public endpoints refuse cloud IPs), so the balance comes from
// CoinGecko's wallet balances and is labelled so; pools, events and the /build quotes are the agent's own calls.
import { Engine } from '../engine/tick.ts';
import { MemoryRun } from '../engine/store.ts';
import { LiveSource, type DataSource, type Res, type BalanceView } from '../engine/sources.ts';
import { dryRunExecutor } from '../engine/executors.ts';
import { makePlan, planSentences, planText, ruleSentence, PRESET_NAMES, type PresetId } from '../engine/plan.ts';
import { DEFAULT_PRICE_TOLERANCE_PCT } from '../engine/gate.ts';
import { toTokens, USDC_DECIMALS } from '../engine/sizing.ts';
import { cgFetch } from '../lib/envelope.ts';
import { WalletBalances } from '../lib/schemas.ts';
import { sha256Hex } from '../lib/hash.ts';
import { metaOf } from '../engine/sources.ts';
import type { CallCounter } from '../lib/budget.ts';
import type { TriggerResult } from '../types.ts';
import { BALANCES_ENDPOINT } from './lookup.ts';
import type { CheckResult, RuleView, SourceRef, WalletResult } from './types.ts';
import thresholds from '../../config/thresholds.json' with { type: 'json' };

type ThresholdFile = { price_tolerance_pct: { default: number; by_pool: Record<string, { pct: number }> } };
const tolerance = (pool: string) => {
  const t = thresholds as ThresholdFile;
  return t.price_tolerance_pct?.by_pool?.[pool]?.pct ?? t.price_tolerance_pct?.default ?? DEFAULT_PRICE_TOLERANCE_PCT;
};

/** LiveSource for pools, events and quotes; the wallet balance from CoinGecko wallet balances. */
class PageSource implements DataSource {
  readonly mode = 'dry-run' as const;
  private live: LiveSource;
  private counter: CallCounter;
  private own = 0;
  private cached?: CachedBalance;
  constructor(counter: CallCounter, cached?: CachedBalance) { this.counter = counter; this.cached = cached; this.live = new LiveSource('dry-run', counter); }
  now() { return new Date(); }
  calls() { const c = this.live.calls(); return { ...c, coingecko: c.coingecko + this.own }; }
  pools(a: string[]) { return this.live.pools(a); }
  events(p: string, d: string | null) { return this.live.events(p, d); }
  quote(m: string, a: bigint, t: string) { return this.live.quote(m, a, t); }
  async balance(wallet: string, mint: string): Promise<Res<{ bal: BalanceView }>> {
    if (this.cached) {
      // The wallet lookup's own balances response, under a minute old: same endpoint, same body hash, no second call.
      const env = { ...this.cached.meta, note: 'balance from CoinGecko wallet balances, read by the wallet lookup moments before (the hosted page reads no Solana RPC)' };
      return { ok: true, bal: { amount_raw: BigInt(this.cached.amount_raw), decimals: this.cached.decimals, env } };
    }
    const r = await cgFetch(`/onchain/wallets/${wallet}/balances?networks=solana`, BALANCES_ENDPOINT, WalletBalances,
      { counter: { take: t => { this.counter.take(t); this.own++; }, used: () => this.own, byTag: () => ({}) }, tag: 'page-check' });
    if (!r.ok) return r;
    const row = r.env.value.data.attributes.balances.find(b => b.address === mint);
    const env = { ...metaOf(r.env), note: 'balance from CoinGecko wallet balances (the hosted page reads no Solana RPC)' };
    return { ok: true, bal: { amount_raw: row?.balance_raw ? BigInt(row.balance_raw) : 0n, decimals: row?.decimals ?? null, env } };
  }
}

const refOf = (i: { source: SourceRef['source']; endpoint: string; fetched_at: string; label?: string; note?: string }): SourceRef =>
  ({ source: i.source, endpoint: i.endpoint, fetched_at: i.fetched_at, ...(i.label ? { label: i.label } : {}), ...(i.note ? { note: i.note } : {}) });

function sourcesOf(r: TriggerResult): SourceRef[] {
  const seen = new Set<string>();
  const out: SourceRef[] = [];
  for (const e of r.evidence) {
    const k = `${e.source}|${e.label ?? ''}|${e.endpoint}`;
    if (seen.has(k)) continue;
    seen.add(k); out.push(refOf(e));
  }
  if (r.derived.length) out.push({ source: 'ours', endpoint: r.derived.map(d => `${d.name} = ${d.formula}`).join('; '), fetched_at: '' });
  return out;
}

/** A balance the wallet lookup already read (WalletResult.balances_meta and the row), reused when it is fresh. */
export interface CachedBalance { amount_raw: string; decimals: number; meta: NonNullable<WalletResult['balances_meta']> }

export async function checkBag(a: { wallet: string; mint: string; pool: string; symbol?: string; counter: CallCounter; cached?: CachedBalance }): Promise<CheckResult> {
  const plan = makePlan({ wallet: a.wallet, mint: a.mint, pool: a.pool, name: 'check', note: 'made on the Exit Plan page' });
  const text = planText(plan);
  const sha = sha256Hex(text);
  const run = new MemoryRun();
  const source = new PageSource(a.counter, a.cached);
  const seen = new Map<string, TriggerResult>();
  const engine = new Engine({ plan, plan_sha256: sha, plan_tag: 'check', source, executor: dryRunExecutor(), run,
    tolerancePct: tolerance, onRule: r => seen.set(r.rule_id, r) });
  const tick = await engine.tick();
  const rulesById = new Map(plan.bags[0].rules.map(r => [r.id, r]));
  const rules: RuleView[] = plan.bags[0].rules.map(rule => {
    const line = tick.rules.find(x => x.rule_id === rule.id);
    const res = seen.get(rule.id);
    return { rule_id: rule.id, type: rule.when.type, sentence: ruleSentence(rule),
      status: line?.status ?? 'not_evaluated', value: line?.value ?? null, threshold: line?.threshold ?? NaN,
      reason: line?.reason ?? (tick.outcome === 'SKIPPED' ? `not evaluated: the tick was skipped (${tick.skip_reason})` : 'not evaluated'),
      sources: res ? sourcesOf(res) : [] };
  });
  const receipts = tick.actions.map(x => ({ hash: x.receipt_hash, receipt: run.receipts.get(x.receipt_hash)!, summary: x.summary }));
  let verdict: CheckResult['verdict'];
  const sell = tick.actions.find(x => x.action === 'sell');
  const skip = tick.actions.find(x => x.action === 'skip');
  const alert = tick.actions.find(x => x.action === 'alert');
  const refused = sell && !sell.summary.startsWith('SIMULATED') ? run.steps().filter(l => l.step_id === sell.step_id).at(-1) : undefined;
  if (tick.outcome === 'SKIPPED') verdict = { kind: 'skipped', sentence: `Skipped: ${tick.skip_reason}.` };
  else if (refused) verdict = { kind: 'skipped', sentence: `A rule fired, but the pre-send check refused the sale: ${refused.note ?? refused.state}` };
  else if (sell) {
    const r = run.receipts.get(sell.receipt_hash)!;
    const bal = BigInt(r.inputs.find(i => i.name === 'wallet_balance_raw')?.value as string ?? '0');
    const amt = BigInt(r.decision.amount_raw!);
    const pct = bal > 0n ? Math.round(Number((amt * 10000n) / bal)) / 100 : null;
    const minOut = toTokens(BigInt(r.decision.min_out_raw!), USDC_DECIMALS);
    verdict = { kind: 'sell', sentence: `Would sell ${pct ?? '?'}% of the bag now for at least ${minOut.toLocaleString('en-US', { maximumFractionDigits: 2 })} USDC `
      + `[Jupiter, Metis route] under rule ${rulesById.get(r.rule_id)?.id}. Dry-run: nothing was signed or sent.` };
  } else if (skip) {
    const r = run.receipts.get(skip.receipt_hash)!;
    verdict = { kind: 'skipped', sentence: r.decision.reason };
  } else if (alert) {
    const r = run.receipts.get(alert.receipt_hash)!;
    verdict = { kind: 'alert', sentence: r.decision.reason.replace(/^[a-z0-9-]+ fired: /, `${PRESET_NAMES[r.rule_id as PresetId] ?? r.rule_id} fired: `) };
  } else verdict = { kind: 'nothing', sentence: 'Nothing fired: no rule is true right now, so the agent would only keep watching.' };
  return { mode: 'dry-run', wallet: a.wallet, mint: a.mint, pool: a.pool, plan_text: text, plan_sha256: sha, plan_sentences: planSentences(plan),
    outcome: tick.outcome, ...(tick.skip_reason ? { skip_reason: tick.skip_reason } : {}), rules, verdict, receipts, calls: tick.calls,
    checked_at: new Date().toISOString() };
}
