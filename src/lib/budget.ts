// Daily CoinGecko call counter shared by the agent, dry-run, the page and the scripts (spec 5c "Budget").
// One small JSON file per UTC day in state/ (git-ignored). The recorder keeps its own counter and cap.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export const DEFAULT_DAILY_BUDGET = 20_000;

export class BudgetSpent extends Error {
  used: number; budget: number;
  constructor(used: number, budget: number) { super(`daily CoinGecko budget spent (${used}/${budget})`); this.used = used; this.budget = budget; }
}

export interface CallCounter {
  /** Counts one call under `tag`; throws BudgetSpent when the day's budget is used up. */
  take(tag: string): void;
  used(): number;
  byTag(): Record<string, number>;
}

/** In-memory counter, for tests and replay. */
export function memoryCounter(budget = Number.POSITIVE_INFINITY): CallCounter {
  let n = 0; const tags: Record<string, number> = {};
  return {
    take(tag) { if (n >= budget) throw new BudgetSpent(n, budget); n++; tags[tag] = (tags[tag] ?? 0) + 1; },
    used: () => n, byTag: () => ({ ...tags }),
  };
}

/** File-backed counter: state/cg-calls-YYYY-MM-DD.json, re-read on every take so separate processes add up. */
export function fileCounter(path = new URL('../../state/', import.meta.url).pathname,
  budget = Number(process.env.CG_DAILY_CALL_BUDGET || DEFAULT_DAILY_BUDGET)): CallCounter {
  const file = () => `${path.replace(/\/?$/, '/')}cg-calls-${new Date().toISOString().slice(0, 10)}.json`;
  const read = (): { total: number; by_tag: Record<string, number> } => {
    const f = file();
    return existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : { total: 0, by_tag: {} };
  };
  return {
    take(tag) {
      const s = read();
      if (s.total >= budget) throw new BudgetSpent(s.total, budget);
      s.total++; s.by_tag[tag] = (s.by_tag[tag] ?? 0) + 1;
      const f = file(); mkdirSync(dirname(f), { recursive: true });
      writeFileSync(f + '.tmp', JSON.stringify(s)); renameSync(f + '.tmp', f);
    },
    used: () => read().total,
    byTag: () => read().by_tag,
  };
}
