// Builds the agent page's replay data from a keyless replay run (spec 8): summary, chart series, every tick and
// every receipt, so the page can show the timeline and check each receipt's hash in the browser.
//   node src/web/replay-data.ts <out.json>     (the site build writes web/public/data/replay.json)
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { runReplay } from '../replay/run.ts';
import { RunDir, RUNS_ROOT } from '../engine/ledger.ts';
import { checkPlan, planSentences } from '../engine/plan.ts';
import type { Receipt } from '../types.ts';
import type { ReplayData } from './types.ts';

export async function buildReplayData(): Promise<ReplayData> {
  const s = await runReplay({ out: () => {} });
  const run = new RunDir(`${RUNS_ROOT}replay/${s.fixture}/`);
  const receipts: Record<string, Receipt> = {};
  for (const f of readdirSync(run.dir + 'receipts')) {
    if (f.endsWith('.json')) receipts[f.slice(0, -5)] = JSON.parse(readFileSync(run.dir + 'receipts/' + f, 'utf8'));
  }
  const plan = checkPlan(readFileSync(run.dir + 'plan.json', 'utf8'));
  return {
    banner: s.banner, attribution: s.attribution, fixture: s.fixture,
    pool: { address: s.pool.address, name: s.pool.name, dex: s.pool.dex, base_mint: s.pool.base_mint },
    replay: { from: s.replay.from, to: s.replay.to, tick_s: s.replay.tick_s },
    candles: s.candles, events: s.events.map(e => ({ id: e.id, kind: e.kind, block_timestamp: e.block_timestamp, volume_in_usd: e.volume_in_usd,
      tx_hash: e.tx_hash, tx_from_address: e.tx_from_address })),
    lp_rule_first_fired: s.lp_rule_first_fired, stop_test: s.stop_test, summary: s.ticks, ticks: run.ticks(), receipts,
    plan_sentences: plan.ok ? planSentences(plan.plan) : [],
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const out = process.argv[2] ?? 'web/public/data/replay.json';
  mkdirSync(dirname(out), { recursive: true });
  const d = await buildReplayData();
  writeFileSync(out, JSON.stringify(d));
  console.log(`wrote ${out}: ${d.ticks.length} ticks, ${Object.keys(d.receipts).length} receipts`);
}
