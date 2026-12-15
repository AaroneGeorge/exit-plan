// Where a run writes its receipts, steps and ticks, and the rule state rebuilt from them (spec 5d, 5e, 7).
// No file system here: the CLI uses RunDir (ledger.ts, files under runs/), the page's "Check this bag" uses
// MemoryRun, so the same engine runs in Node and in a Cloudflare Worker.
import { canonicalJson, sha256Hex } from '../lib/hash.ts';
import type { Receipt, StepLine, TickLine } from '../types.ts';

/** sha256 over the canonical JSON of the receipt; the memo carries its first 32 hex characters. */
export const receiptHash = (r: Receipt) => sha256Hex(canonicalJson(r));
export const memoText = (stepId: string, hash: string) => `exitplan:v1 ${stepId} ${hash.slice(0, 32)}`;

export interface RunStore {
  writeReceipt(r: Receipt): string;
  appendStep(s: StepLine): void;
  appendTick(t: TickLine): void;
  steps(): StepLine[];
  ticks(): TickLine[];
}

/** A run kept in memory: one page request, nothing written anywhere. */
export class MemoryRun implements RunStore {
  readonly receipts = new Map<string, Receipt>();
  private stepLines: StepLine[] = [];
  private tickLines: TickLine[] = [];
  writeReceipt(r: Receipt): string { const h = receiptHash(r); this.receipts.set(h, r); return h; }
  appendStep(s: StepLine): void { this.stepLines.push(s); }
  appendTick(t: TickLine): void { this.tickLines.push(t); }
  steps(): StepLine[] { return [...this.stepLines]; }
  ticks(): TickLine[] { return [...this.tickLines]; }
}

export interface RuleState {
  steps_used: number;          // step numbers already taken (never reused)
  sold_raw: bigint;            // confirmed (live), simulated (dry-run) or paper (replay) amounts
  armed_raw: bigint | null;    // armed amount fixed at the rule's first step
  consumed: Set<string>;       // lp_removed event ids already acted on
  last_action_at: number | null; // last sell, skip or alert receipt, for cooldown
  open_episode: boolean;       // lp_removed: a firing was acted on; the tick keeps selling while steps and amount remain
}

export interface LedgerState { rules: Map<string, RuleState>; paused: string | null; nextTick: number }

/** A step in one of these states finished; any other last state pauses the plan (see loadState and Engine.tick). */
export const DONE_STATES: StepLine['state'][] = ['CONFIRMED', 'SIMULATED', 'PAPER', 'DEVNET'];
const DONE = DONE_STATES;

export function loadState(run: RunStore): LedgerState {
  const rules = new Map<string, RuleState>();
  const get = (id: string) => {
    let s = rules.get(id);
    if (!s) { s = { steps_used: 0, sold_raw: 0n, armed_raw: null, consumed: new Set(), last_action_at: null, open_episode: false }; rules.set(id, s); }
    return s;
  };
  const latest = new Map<string, StepLine>();
  for (const l of run.steps()) {
    const s = get(l.rule_id);
    if (l.state === 'PLANNED') {
      const n = Number(l.step_id.split(':').at(-1));
      if (Number.isFinite(n)) s.steps_used = Math.max(s.steps_used, n);
      if (l.armed_raw && s.armed_raw === null) s.armed_raw = BigInt(l.armed_raw);
      for (const id of l.consumed_event_ids ?? []) s.consumed.add(id);
      if (l.consumed_event_ids?.length) s.open_episode = true;
    }
    if (DONE.includes(l.state) && l.amount_raw) s.sold_raw += BigInt(l.amount_raw);
    latest.set(l.step_id, l);
  }
  // A step whose outcome is unknown or bad pauses the plan; on chain the chain decides (resolved by the executor).
  // A live step whose last line is PLANNED means the process stopped between writing the receipt and recording the
  // send: it may have been sent, so it pauses too. In dry-run and replay nothing can have been sent.
  let paused: string | null = null;
  for (const l of latest.values()) {
    if (DONE.includes(l.state)) continue;
    if (l.state === 'PLANNED') {
      if (l.mode === 'live') paused = `step ${l.step_id} was planned live but has no recorded outcome; check the wallet's recent transactions for memo ${l.step_id} before resuming`;
      continue;
    }
    paused = l.state === 'SENT'
      ? `step ${l.step_id} was sent and its outcome is not recorded; resolve it from signature ${l.signature} first`
      : `step ${l.step_id} ended ${l.state}; the plan is paused until a person looks`;
  }
  const ticks = run.ticks();
  for (const t of ticks) for (const a of t.actions) {
    const s = get(a.rule_id);
    const at = Date.parse(t.at);
    if (s.last_action_at === null || at > s.last_action_at) s.last_action_at = at;
  }
  return { rules, paused, nextTick: (ticks.at(-1)?.tick ?? 0) + 1 };
}

export type RunSummary = ReturnType<typeof summarize>;

/** The tick summary for the agent page and the README (spec 5e). */
export function summarize(run: Pick<RunStore, 'steps' | 'ticks'>) {
  const ticks = run.ticks();
  const steps = run.steps();
  const skipped: Record<string, number> = {};
  let fired = 0, alerts = 0, sellDecisions = 0, skipDecisions = 0;
  for (const t of ticks) {
    if (t.outcome === 'SKIPPED') { const k = (t.skip_reason ?? '?').replace(/[\d.]+/g, 'N'); skipped[k] = (skipped[k] ?? 0) + 1; }
    fired += t.rules.filter(r => r.status === 'fired').length;
    for (const a of t.actions) { if (a.action === 'alert') alerts++; if (a.action === 'sell') sellDecisions++; if (a.action === 'skip') skipDecisions++; }
  }
  const sentCount = new Map<string, number>();
  for (const s of steps) if (s.state === 'SENT') sentCount.set(s.step_id, (sentCount.get(s.step_id) ?? 0) + 1);
  return {
    started_at: ticks[0]?.at ?? null, last_tick_at: ticks.at(-1)?.at ?? null, ticks: ticks.length,
    ok_ticks: ticks.filter(t => t.outcome === 'OK').length, skipped_by_reason: skipped, rules_fired: fired,
    sell_decisions: sellDecisions, skip_decisions: skipDecisions, alerts,
    steps_done: steps.filter(s => DONE.includes(s.state)).length,
    steps_sent_twice: [...sentCount.values()].filter(n => n > 1).length,
  };
}
