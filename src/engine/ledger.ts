// Append-only JSONL step ledger, tick log and receipts (spec 5d, 5e, 7). One folder per plan and mode:
//   runs/<mode>/<plan>/steps.jsonl   PLANNED -> SENT -> CONFIRMED | EXPIRED | FAILED (live); SIMULATED (dry-run); PAPER (replay)
//   runs/<mode>/<plan>/ticks.jsonl   one line per tick
//   runs/<mode>/<plan>/receipts/<sha256>.json
// Rule state (steps used, amount sold, events consumed, last action) is rebuilt from these files on start.
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import { canonicalJson, sha256Hex } from '../lib/hash.ts';
import { assertNoKey } from '../lib/cg.ts';
import type { Receipt, StepLine, TickLine } from '../types.ts';

export const RUNS_ROOT = new URL('../../runs/', import.meta.url).pathname;

/** sha256 over the canonical JSON of the receipt; the memo carries its first 32 hex characters. */
export const receiptHash = (r: Receipt) => sha256Hex(canonicalJson(r));
export const memoText = (stepId: string, hash: string) => `exitplan:v1 ${stepId} ${hash.slice(0, 32)}`;

const readJsonl = <T>(f: string): T[] => (existsSync(f)
  ? readFileSync(f, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l) as T) : []);

export class RunDir {
  readonly dir: string;
  private locked = false;
  constructor(dir: string) {
    this.dir = dir.replace(/\/?$/, '/');
    mkdirSync(this.dir + 'receipts', { recursive: true });
  }
  get stepsFile() { return this.dir + 'steps.jsonl'; }
  get ticksFile() { return this.dir + 'ticks.jsonl'; }

  /** One process per plan: an exclusive lock file holding our pid; a lock left by a dead process is taken over. */
  lock(): void {
    const f = this.dir + 'lock';
    for (let i = 0; i < 2; i++) {
      try {
        const fd = openSync(f, 'wx'); writeSync(fd, String(process.pid)); closeSync(fd);
        this.locked = true;
        const release = () => this.unlock();
        process.once('exit', release);
        return;
      } catch (e: any) {
        if (e.code !== 'EEXIST') throw e;
        const pid = Number(readFileSync(f, 'utf8'));
        let alive = false;
        try { if (pid > 0) { process.kill(pid, 0); alive = true; } } catch (k: any) { alive = k?.code === 'EPERM'; } // EPERM: alive, another user
        if (alive && pid !== process.pid) throw new Error(`plan is locked by running process ${pid} (${f})`);
        rmSync(f, { force: true });
      }
    }
    throw new Error(`could not take the lock ${f}`);
  }
  unlock(): void { if (this.locked) { rmSync(this.dir + 'lock', { force: true }); this.locked = false; } }

  writeReceipt(r: Receipt): string {
    const hash = receiptHash(r);
    const text = JSON.stringify(r, null, 2) + '\n';
    assertNoKey(text);
    writeFileSync(`${this.dir}receipts/${hash}.json`, text);
    return hash;
  }
  appendStep(s: StepLine): void { const l = JSON.stringify(s); assertNoKey(l); appendFileSync(this.stepsFile, l + '\n'); }
  appendTick(t: TickLine): void { const l = JSON.stringify(t); assertNoKey(l); appendFileSync(this.ticksFile, l + '\n'); }
  steps(): StepLine[] { return readJsonl<StepLine>(this.stepsFile); }
  ticks(): TickLine[] { return readJsonl<TickLine>(this.ticksFile); }
  /** Replay starts clean every time so its output is the same on every run. */
  static fresh(dir: string): RunDir { rmSync(dir, { recursive: true, force: true }); return new RunDir(dir); }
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

const DONE: StepLine['state'][] = ['CONFIRMED', 'SIMULATED', 'PAPER'];

export function loadState(run: RunDir): LedgerState {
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
  let paused: string | null = null;
  for (const l of latest.values()) {
    if (l.state === 'SENT') paused = `step ${l.step_id} was sent and its outcome is not recorded; resolve it from signature ${l.signature} first`;
    if (l.state === 'EXPIRED' || l.state === 'FAILED') paused = `step ${l.step_id} ended ${l.state}; the plan is paused until a person looks`;
  }
  const ticks = run.ticks();
  for (const t of ticks) for (const a of t.actions) {
    const s = get(a.rule_id);
    const at = Date.parse(t.at);
    if (s.last_action_at === null || at > s.last_action_at) s.last_action_at = at;
  }
  return { rules, paused, nextTick: (ticks.at(-1)?.tick ?? 0) + 1 };
}

/** The tick summary for the agent page and the README (spec 5e). */
export function summarize(run: RunDir) {
  const ticks = run.ticks();
  const steps = run.steps();
  const skipped: Record<string, number> = {};
  let fired = 0, alerts = 0, sellDecisions = 0;
  for (const t of ticks) {
    if (t.outcome === 'SKIPPED') { const k = (t.skip_reason ?? '?').replace(/[\d.]+/g, 'N'); skipped[k] = (skipped[k] ?? 0) + 1; }
    fired += t.rules.filter(r => r.status === 'fired').length;
    for (const a of t.actions) { if (a.action === 'alert') alerts++; if (a.action === 'sell') sellDecisions++; }
  }
  const sentCount = new Map<string, number>();
  for (const s of steps) if (s.state === 'SENT') sentCount.set(s.step_id, (sentCount.get(s.step_id) ?? 0) + 1);
  return {
    started_at: ticks[0]?.at ?? null, last_tick_at: ticks.at(-1)?.at ?? null, ticks: ticks.length,
    ok_ticks: ticks.filter(t => t.outcome === 'OK').length, skipped_by_reason: skipped, rules_fired: fired,
    sell_decisions: sellDecisions, alerts,
    steps_done: steps.filter(s => DONE.includes(s.state)).length,
    steps_sent_twice: [...sentCount.values()].filter(n => n > 1).length,
  };
}
