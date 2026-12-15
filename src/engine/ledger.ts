// Append-only JSONL step ledger, tick log and receipts (spec 5d, 5e, 7). One folder per plan and mode:
//   runs/<mode>/<plan>/steps.jsonl   PLANNED -> SENT -> CONFIRMED | EXPIRED | FAILED (live); SIMULATED (dry-run); PAPER (replay); DEVNET (devnet memo, no sale)
//   runs/<mode>/<plan>/ticks.jsonl   one line per tick
//   runs/<mode>/<plan>/receipts/<sha256>.json
// Rule state (steps used, amount sold, events consumed, last action) is rebuilt from these files on start (store.ts).
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import { assertNoKey } from '../lib/cg.ts';
import type { Receipt, StepLine, TickLine } from '../types.ts';
import { receiptHash, type RunStore } from './store.ts';

export { receiptHash, memoText, loadState, summarize, MemoryRun, type RunStore, type RuleState, type LedgerState, type RunSummary } from './store.ts';

export const RUNS_ROOT = new URL('../../runs/', import.meta.url).pathname;

const readJsonl = <T>(f: string): T[] => (existsSync(f)
  ? readFileSync(f, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l) as T) : []);

export class RunDir implements RunStore {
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
