// Executors for the modes that never sign. The live executor (hot wallet, /build, allow-list, memo, send, confirm)
// is a separate piece of work (spec 6a) and plugs into the same interface.
import type { Executor, StepOrder } from './tick.ts';
import { MAX_AGE_S } from './gate.ts';
import { toTokens, USDC_DECIMALS } from './sizing.ts';
import { METIS_LABEL } from './sources.ts';

const fmt = (n: number) => n.toLocaleString('en-US', { maximumFractionDigits: 2 });

/**
 * The check every executor that could send runs just before sending (dry-run runs it too, so the path is exercised):
 * the decision's oldest input must still be within MAX_AGE_S, and a route rebuilt at sending time must not promise less
 * than the receipt's minimum. The live executor passes the rebuilt /build's otherAmountThreshold as `rebuilt_min_out_raw`.
 */
export function preflight(o: StepOrder, now: Date, rebuilt_min_out_raw?: bigint): { ok: true } | { ok: false; reason: string } {
  const age = (now.getTime() - Date.parse(o.oldest_as_of)) / 1000;
  if (!Number.isFinite(age)) return { ok: false, reason: 'the order has no valid input time' };
  if (age > MAX_AGE_S) return { ok: false, reason: `the oldest input is ${Math.round(age)} s old at sending time (limit ${MAX_AGE_S} s)` };
  if (rebuilt_min_out_raw !== undefined && rebuilt_min_out_raw < o.min_out_raw) {
    return { ok: false, reason: `the route rebuilt at sending time guarantees ${fmt(toTokens(rebuilt_min_out_raw, USDC_DECIMALS))} USDC, `
      + `below the receipt's minimum of ${fmt(toTokens(o.min_out_raw, USDC_DECIMALS))} USDC` };
  }
  return { ok: true };
}

/** Dry-run: prints what it would do and marks the step SIMULATED. Never signs, never sends. */
export function dryRunExecutor(now: () => Date = () => new Date()): Executor {
  return {
    kind: 'dry-run',
    async execute(o: StepOrder) {
      const p = preflight(o, now());
      if (!p.ok) return { state: 'REFUSED', note: `DRY-RUN: refused step ${o.step_id}: ${p.reason}. Nothing was signed or sent.` };
      const n = o.step_id.split(':').at(-1);
      return { state: 'SIMULATED', note: `DRY-RUN: would sell step ${n} (${o.step_id}): ${fmt(toTokens(o.amount_raw, o.decimals))} tokens `
        + `for at least ${fmt(toTokens(o.min_out_raw, USDC_DECIMALS))} USDC [${METIS_LABEL}]. Nothing was signed or sent.` };
    },
  };
}

/** Replay: a paper sale priced from a recorded quote. No transaction exists, so there is no memo and no signature. */
export function paperExecutor(): Executor {
  return {
    kind: 'paper',
    async execute(o: StepOrder) {
      return { state: 'PAPER', note: `PAPER SALE (replay) ${o.step_id}: ${fmt(toTokens(o.amount_raw, o.decimals))} tokens for at least `
        + `${fmt(toTokens(o.min_out_raw, USDC_DECIMALS))} USDC, priced from a recorded Jupiter quote. No transaction was sent.` };
    },
  };
}
