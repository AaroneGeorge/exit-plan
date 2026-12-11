// Publishes the running agent's tick summary and new receipts to the site (spec 5e), so the agent page shows the
// live loop next to the replay. Optional: on only when EXITPLAN_PUBLISH_URL and EXITPLAN_PUSH_TOKEN are set. The token
// goes in a header; a failed publish is printed and never stops the loop.
import { readFileSync } from 'node:fs';
import type { RunDir } from '../engine/ledger.ts';
import { summarize } from '../engine/store.ts';
import { planSentences, type Plan } from '../engine/plan.ts';
import type { Receipt } from '../types.ts';
import type { AgentFeed } from './types.ts';
import { AGENT_WALLET } from './agent-wallet.ts';

/** Kept under the site's limits (api.ts PUSH_MAX_RECEIPTS, PUSH_MAX_BYTES): newest ticks, up to 50 new receipts a push. */
const MAX_TICKS = 150;
const MAX_RECEIPTS = 50;

export function publisher(plan: Plan, plan_sha256: string, run: RunDir, mode: AgentFeed['mode'] = 'dry-run') {
  const url = process.env.EXITPLAN_PUBLISH_URL;
  const token = process.env.EXITPLAN_PUSH_TOKEN;
  if (!url || !token) return null;
  const sent = new Set<string>();
  return async function publish(): Promise<void> {
    const ticks = run.ticks();
    const hashes = ticks.flatMap(t => t.actions.map(a => a.receipt_hash)).reverse();
    const receipts: Record<string, Receipt> = {};
    for (const h of hashes.filter(x => !sent.has(x)).slice(0, MAX_RECEIPTS)) receipts[h] = JSON.parse(readFileSync(`${run.dir}receipts/${h}.json`, 'utf8'));
    const feed: AgentFeed = { updated_at: new Date().toISOString(), mode, plan_sha256, plan_sentences: planSentences(plan),
      wallet: plan.wallet, summary: summarize(run), ticks: ticks.slice(-MAX_TICKS), receipts: hashes.slice(0, 200),
      agent_wallet: { address: AGENT_WALLET, status: 'not yet funded' } };
    try {
      const r = await fetch(new URL('/api/agent/push', url), { method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify({ feed, receipts }) });
      if (!r.ok) { console.log(`publish: HTTP ${r.status}`); return; }
      for (const h of Object.keys(receipts)) sent.add(h);
    } catch (e) { console.log(`publish failed: ${e instanceof Error ? e.message : String(e)}`); }
  };
}
