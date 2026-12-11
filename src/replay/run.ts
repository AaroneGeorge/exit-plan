// Replay runner: the live engine on a fixture's clock, with the paper executor. Keyless. Writes the usual ledger,
// tick log and receipts under runs/replay/<fixture>/ plus summary.json for the replay chart (spec 8).
import { writeFileSync } from 'node:fs';
import { Engine } from '../engine/tick.ts';
import { RunDir, RUNS_ROOT, summarize } from '../engine/ledger.ts';
import { checkPlan, makePlan, planText, type Plan } from '../engine/plan.ts';
import { paperExecutor } from '../engine/executors.ts';
import { loadThresholds, toleranceFor } from '../engine/config.ts';
import { sha256Hex } from '../lib/hash.ts';
import { readFileSync } from 'node:fs';
import { bannerOf, DEFAULT_FIXTURE, loadFixture, type Fixture } from './fixture.ts';
import { ReplaySource } from './source.ts';
import type { TickLine } from '../types.ts';

export const STOP_PCT = 20;

/** Where a -20% price stop set at `refPrice` would first have triggered, from the minute candles after `fromS`. */
export function stopTest(fx: Fixture, fromS: number, refPrice: number, pct = STOP_PCT) {
  const level = refPrice * (1 - pct / 100);
  const after = fx.candles.filter(c => c[0] >= Math.floor(fromS / 60) * 60);
  const hit = after.find(c => c[3] <= level);
  const lowest = after.length ? Math.min(...after.map(c => c[3])) : null;
  return { stop_pct: pct, reference_price_usd: refPrice, stop_level_usd: level, triggered_at: hit ? new Date(hit[0] * 1000).toISOString() : null,
    lowest_low_after_usd: lowest, candles_after: after.length,
    sentence: hit ? `A -${pct}% price stop set at that moment would have triggered in the minute starting ${new Date(hit[0] * 1000).toISOString()}.`
      : `A -${pct}% price stop never triggered: the price did not move (${after.length} minute candle(s) after the removal, none below the stop).` };
}

export async function runReplay(o: { fixture?: string; plan?: string; quiet?: boolean; out?: (l: string) => void }) {
  const out = o.out ?? ((l: string) => console.log(l));
  const { fx, text } = loadFixture(o.fixture ?? DEFAULT_FIXTURE);
  let plan: Plan, ptext: string;
  if (o.plan) {
    ptext = readFileSync(o.plan, 'utf8');
    const r = checkPlan(ptext);
    if (!r.ok) throw new Error(`plan refused at ${r.field}: ${r.message}`);
    plan = r.plan;
  } else {
    plan = makePlan({ wallet: 'paper', mint: fx.pool.base_mint, pool: fx.pool.address, name: 'replay', note: 'paper bag in a replay' });
    ptext = planText(plan);
  }
  const sha = sha256Hex(ptext);
  const run = RunDir.fresh(`${RUNS_ROOT}replay/${fx.name}/`);
  writeFileSync(run.dir + 'plan.json', ptext);
  const banner = bannerOf(fx);
  const source = new ReplaySource(fx, text);
  const lines: string[] = [];
  const engine = new Engine({ plan, plan_sha256: sha, plan_tag: plan.name ?? sha.slice(0, 8), source, executor: paperExecutor(), run,
    tolerancePct: toleranceFor(loadThresholds()), banner, print: l => lines.push(l) });

  out(banner);
  out(fx.description);
  out(`Presets armed on a paper bag: ${fx.paper_bag.note}`);
  out(`Clock ${fx.replay.from} -> ${fx.replay.to}, a tick every ${fx.replay.tick_s} s. Showing ticks where something changed.\n`);
  const t0 = Date.parse(fx.replay.from), t1 = Date.parse(fx.replay.to);
  let prevSig = '';
  const lastAction = new Map<string, string>();
  const ticks: TickLine[] = [];
  for (let t = t0; t <= t1; t += fx.replay.tick_s * 1000) {
    source.setClock(t);
    lines.length = 0;
    const tl = await engine.tick();
    ticks.push(tl);
    // Print a tick only when what the rules see changes; a decision repeated after its cooldown gets one line.
    const sig = tl.outcome + (tl.skip_reason ?? '') + tl.rules.map(r => `${r.rule_id}:${r.status === 'cooldown' ? 'fired' : r.status}:${r.reason}`).join('|');
    const when = `${tl.at.slice(11, 19)}Z`;
    if (sig !== prevSig) {
      out(`${when} ${tl.outcome === 'SKIPPED' ? `SKIPPED: ${tl.skip_reason}` : ''}`);
      for (const l of lines.slice(1)) out(`  ${l.trim()}`);
      for (const a of tl.actions) lastAction.set(a.rule_id, a.summary);
    } else {
      for (const a of tl.actions) {
        out(lastAction.get(a.rule_id) === a.summary ? `${when}   same decision again after the cooldown: ${a.summary} (receipt ${a.receipt_hash.slice(0, 12)})`
          : `${when}   ${a.summary} (receipt ${a.receipt_hash})`);
        lastAction.set(a.rule_id, a.summary);
      }
    }
    prevSig = sig;
  }
  const firstFire = ticks.find(t => t.rules.some(r => r.rule_id === 'lp-pull' && r.status === 'fired'));
  const removal = fx.events.find(e => e.attributes.kind === 'remove');
  const removalS = removal ? Date.parse(removal.attributes.block_timestamp) / 1000 : t0 / 1000;
  const refCandle = [...fx.candles].reverse().find(c => c[0] <= removalS);
  const stop = refCandle ? stopTest(fx, removalS, refCandle[4]) : null;
  const sum = summarize(run);
  const summary = {
    banner, fixture: fx.name, attribution: fx.attribution, plan_sha256: sha, pool: fx.pool, replay: fx.replay,
    candles: fx.candles, events: fx.events.map(e => ({ id: e.id, ...e.attributes })),
    lp_rule_first_fired: firstFire ? { at: firstFire.at, value: firstFire.rules.find(r => r.rule_id === 'lp-pull')!.value,
      receipt_hash: firstFire.actions.find(a => a.rule_id === 'lp-pull')?.receipt_hash ?? null,
      seconds_after_block: removal ? (Date.parse(firstFire.at) / 1000 - removalS) : null } : null,
    stop_test: stop, ticks: sum,
  };
  writeFileSync(run.dir + 'summary.json', JSON.stringify(summary, null, 1) + '\n');
  out('');
  if (firstFire) out(`lp-pull FIRED at ${firstFire.at} on the real ${removal ? `$${Number(removal.attributes.volume_in_usd).toFixed(0)} removal (block ${removal.attributes.block_timestamp}, tx ${removal.attributes.tx_hash.slice(0, 12)}...)` : 'data'}: `
    + `${summary.lp_rule_first_fired!.value}% of the reserve; receipt ${summary.lp_rule_first_fired!.receipt_hash}`);
  else out('lp-pull did not fire in this window.');
  if (stop) out(`Stop test (Ours, from CoinGecko minute candles): reference ${stop.reference_price_usd} USD at the removal. ${stop.sentence}`);
  out(`Ticks: ${sum.ticks}, skipped ${Object.values(sum.skipped_by_reason).reduce((a, b) => a + b, 0)}, decisions with receipts: ${ticks.reduce((n, t) => n + t.actions.length, 0)}. Output: ${run.dir}`);
  return summary;
}
