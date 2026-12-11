// Executors for the modes that never sign. The live executor (hot wallet, /build, allow-list, memo, send, confirm)
// is a separate piece of work (spec 6a) and plugs into the same interface.
import type { Executor, StepOrder } from './tick.ts';
import { toTokens, USDC_DECIMALS } from './sizing.ts';
import { METIS_LABEL } from './sources.ts';

const fmt = (n: number) => n.toLocaleString('en-US', { maximumFractionDigits: 2 });

/** Dry-run: prints what it would do and marks the step SIMULATED. Never signs, never sends. */
export function dryRunExecutor(): Executor {
  return {
    kind: 'dry-run',
    async execute(o: StepOrder) {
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
