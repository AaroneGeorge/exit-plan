import { expect, it } from 'vitest';
// max_steps is checked separately: a rule that may sell 100% but only in 1 step stops after one slice.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Engine } from '../src/engine/tick.ts';
import { RunDir } from '../src/engine/ledger.ts';
import { Plan } from '../src/engine/plan.ts';

const MINT = 'L1NDYkXzdVm5VYNC58SUuZJWKkGfg3RQGaAfxSQQar6', POOL = 'pdRbDxjbxCfpdXknK7iSTosB4JgXZyxtyTiPdmFNh1S';
it('stops at max_steps even when amount remains', async () => {
  let t = Date.parse('2026-12-11T10:00:00Z');
  const meta = () => ({ source: 'coingecko' as const, endpoint: 'e', request: 'r', fetched_at: new Date(t).toISOString(), as_of: new Date(t).toISOString(), body_sha256: 'c'.repeat(64), status: 200 });
  const src: any = {
    mode: 'dry-run', now: () => new Date(t), calls: () => ({ coingecko: 0, jupiter: 0, solana: 0 }),
    pools: async () => ({ ok: true, pools: new Map([[POOL, { address: POOL, name: 'x', dex: 'meteora-damm-v2', base_mint: MINT, quote_mint: 'Q',
      reserve_usd: 1000, base_price_usd: 1, quote_price_usd: 1, counts: null, reserve_env: meta(), price_env: meta(), counts_env: meta() }]]) }),
    events: async () => ({ ok: true, env: { ...meta(), value: { data: [], meta: { next_cursor: null } } } }),
    balance: async () => ({ ok: true, bal: { amount_raw: 1000n * 10n ** 6n, decimals: 6, env: meta() } }),
    // Thin pool: only small slices pass a 2% floor.
    quote: async (_m: string, amt: bigint) => { const x = Number(amt) / 1e6; const out = 1000 * x / (1000 + x); const raw = BigInt(Math.floor(out * 1e6));
      return { ok: true, out_raw: raw, threshold_raw: raw, env: meta() }; },
  };
  const plan = Plan.parse({ version: 1, wallet: 'GELC1pQXrrEDvJc9YVcKVQo7LQogCZVCma7oC8rDFghS', output: 'USDC', bags: [{ mint: MINT, pool: POOL, armed_pct: 100,
    rules: [{ id: 'gap', when: { type: 'exit_gap', min_gap_pct: 1 }, then: { sell_pct_of_armed: 100, max_loss_vs_mark_pct: 2, max_steps: 1, cooldown_min: 1 } }] }] });
  const run = new RunDir(mkdtempSync(join(tmpdir(), 'exitplan-ms-')));
  const e = new Engine({ plan, plan_sha256: 'p', plan_tag: 'ms', source: src, executor: { kind: 'dry-run', execute: async () => ({ state: 'SIMULATED', note: '' }) }, run, tolerancePct: () => 15 });
  const a = await e.tick();
  expect(a.actions[0]).toMatchObject({ action: 'sell', step_id: 'ms:gap:1', summary: expect.stringContaining('2% slice') });
  t += 2 * 60_000;
  const b = await e.tick();
  expect(b.actions).toHaveLength(0);
  expect(b.rules[0].status).toBe('done');
});
