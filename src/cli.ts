// Exit Plan command line.
//   node src/cli.ts check-plan <plan.json>
//   node src/cli.ts make-plan --wallet <address> --mint <mint> [--pool <pool>] [--armed-pct 100] [--out plan.json]
//   node src/cli.ts dry-run [--wallet <address> --mint <mint> [--pool <pool>] | --plan <plan.json>] [--ticks 1] [--every 60]
//   node src/cli.ts run --plan <plan.json> [--every 30]        unattended dry-run loop (live signing is not in this build)
//   add --devnet to dry-run or run (npm run devnet -- [...]): each sell step that fires sends one Solana DEVNET transaction
//     from the hot wallet carrying an SPL Memo with the step id and receipt hash. No tokens are sold and nothing is sent
//     to mainnet: the executor refuses unless the RPC's genesis hash is devnet's. The wallet secret is read from
//     EXITPLAN_DEVNET_KEY (bin/devnet-env.sh fills it from the secret store); output goes to runs/devnet/.
//   node src/cli.ts replay [--fixture fixtures/<name>.json] [--plan <plan.json>]
//   node src/cli.ts summary <run folder>
// The CoinGecko key is read from CG_KEY or CG_API_KEY (or .env); it travels in a request header only.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { checkPlan, makePlan, planSentences, planText, type Plan } from './engine/plan.ts';
import { Engine } from './engine/tick.ts';
import { RunDir, RUNS_ROOT, summarize } from './engine/ledger.ts';
import { LiveSource, resolvePool } from './engine/sources.ts';
import { dryRunExecutor } from './engine/executors.ts';
import { DEVNET_RPC, devnetExecutor, keypairFromEnv, MIN_LAMPORTS, web3DevnetChain } from './engine/devnet.ts';
import { loadThresholds, toleranceFor } from './engine/config.ts';
import { fileCounter } from './lib/budget.ts';
import { sha256Hex } from './lib/hash.ts';
import { runReplay } from './replay/run.ts';
import { receiptText } from './engine/receipt-text.ts';
import { publisher } from './web/publish.ts';

if (existsSync('.env')) process.loadEnvFile('.env');
if (!process.env.CG_KEY && process.env.CG_API_KEY) process.env.CG_KEY = process.env.CG_API_KEY;

/** Example wallet from the spike (SPIKE-8): holds 42% of LINDY, whose pool is Meteora DAMM v2, so all three rules apply. */
export const EXAMPLE = { wallet: 'GELC1pQXrrEDvJc9YVcKVQo7LQogCZVCma7oC8rDFghS', mint: 'L1NDYkXzdVm5VYNC58SUuZJWKkGfg3RQGaAfxSQQar6' };

const args = process.argv.slice(2);
const cmd = args[0];
const flag = (name: string) => args.includes(`--${name}`);
const opt = (name: string) => { const i = args.indexOf(`--${name}`); return i > 0 ? args[i + 1] : undefined; };
const num = (name: string, d: number) => { const v = opt(name); const n = v === undefined ? d : Number(v); if (!Number.isFinite(n)) die(`--${name} must be a number`); return n; };
function die(msg: string): never { console.error(`error: ${msg}`); process.exit(1); }
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

function loadPlanFile(file: string): { plan: Plan; text: string; sha256: string } {
  if (!existsSync(file)) die(`no such file: ${file}`);
  const text = readFileSync(file, 'utf8');
  const r = checkPlan(text);
  if (!r.ok) die(`plan refused at ${r.field}: ${r.message}`);
  return { plan: r.plan, text, sha256: r.sha256 };
}

async function planFromArgs(): Promise<{ plan: Plan; text: string; sha256: string; example: boolean }> {
  const file = opt('plan');
  if (file) return { ...loadPlanFile(file), example: false };
  const example = !opt('wallet') && !opt('mint');
  const wallet = opt('wallet') ?? EXAMPLE.wallet;
  const mint = opt('mint') ?? EXAMPLE.mint;
  let pool = opt('pool');
  if (!pool) {
    const r = await resolvePool(mint, fileCounter());
    if (!r.ok) die(`could not find a pool for ${mint}: ${r.reason}`);
    pool = r.pool.attributes.address;
    console.log(`pool pinned: ${r.pool.attributes.name} ${pool} (${r.pool.relationships.dex.data?.id}), largest reserve in CoinGecko's pool list for this mint`);
  }
  const plan = makePlan({ wallet, mint, pool, armed_pct: num('armed-pct', 100), name: opt('name') });
  const text = planText(plan);
  return { plan, text, sha256: sha256Hex(text), example };
}

function printPlan(plan: Plan, sha: string) {
  for (const l of planSentences(plan)) console.log(l);
  console.log(`plan sha256 ${sha}`);
}

async function dryRun(loop: boolean) {
  const { plan, text, sha256, example } = await planFromArgs();
  if (plan.wallet === 'paper') die('a "paper" wallet exists only in replay');
  if (example) console.log(`no --wallet/--mint given: using the example wallet ${EXAMPLE.wallet} (LINDY bag, SPIKE-8)`);
  const devnet = flag('devnet');
  // Read the devnet key and drop it from the environment before anything else runs.
  const chain = devnet ? web3DevnetChain(keypairFromEnv()) : null;
  const tag = plan.name ?? sha256.slice(0, 8);
  const run = new RunDir(`${RUNS_ROOT}${devnet ? 'devnet' : 'dry-run'}/${plan.name ? `${tag}-` : ''}${sha256.slice(0, 8)}/`);
  run.lock();
  writeFileSync(run.dir + 'plan.json', text);
  printPlan(plan, sha256);
  if (chain) {
    const lamports = await chain.balanceLamports();
    console.log(`DEVNET: live mainnet CoinGecko, Jupiter and Solana reads decide; each sell step that fires sends one devnet memo `
      + `transaction from ${chain.address} (${lamports / 1e9} devnet SOL) via ${DEVNET_RPC}. No tokens are sold; mainnet sending is not in this build. Output: ${run.dir}`);
    if (lamports < MIN_LAMPORTS) console.log(`warning: the hot wallet holds less than ${MIN_LAMPORTS} lamports; fund it at https://faucet.solana.com or steps will be refused`);
  } else console.log(`DRY-RUN: live CoinGecko, Jupiter and Solana reads; nothing is signed or sent. Output: ${run.dir}`);
  const source = new LiveSource('dry-run', fileCounter());
  const engine = new Engine({ plan, plan_sha256: sha256, plan_tag: tag, source, executor: chain ? devnetExecutor(chain) : dryRunExecutor(), run,
    tolerancePct: toleranceFor(loadThresholds()), print: l => console.log(l) });
  const publish = publisher(plan, sha256, run);
  if (publish) console.log(`publishing each tick to ${new URL(process.env.EXITPLAN_PUBLISH_URL!).origin}`);
  const ticks = loop ? Number.POSITIVE_INFINITY : num('ticks', 1);
  const every = num('every', loop ? 30 : 60) * 1000;
  let stop = false;
  process.on('SIGINT', () => { stop = true; }); process.on('SIGTERM', () => { stop = true; });
  for (let i = 0; i < ticks && !stop; i++) {
    const t0 = Date.now();
    const tl = await engine.tick();
    if (publish) await publish();
    if (!loop) for (const a of tl.actions) {
      const r = JSON.parse(readFileSync(`${run.dir}receipts/${a.receipt_hash}.json`, 'utf8'));
      for (const l of receiptText(r, a.receipt_hash)) console.log(l);
    }
    if (i + 1 < ticks) { const wait = every - (Date.now() - t0); if (wait > 0) await sleep(wait); }
  }
  console.log('summary:', JSON.stringify(summarize(run)));
  const c = source.calls();
  console.log(`calls this run: CoinGecko ${c.coingecko} (+1 if the pool was resolved), Jupiter ${c.jupiter}, Solana RPC ${c.solana}; CoinGecko calls today (agent, page, scripts): ${fileCounter().used()}`);
  run.unlock();
}

async function main() {
  switch (cmd) {
    case 'check-plan': {
      const file = args[1] ?? die('usage: check-plan <plan.json>');
      const { plan, sha256 } = loadPlanFile(file);
      printPlan(plan, sha256);
      console.log('plan OK');
      break;
    }
    case 'make-plan': {
      const { text, sha256 } = await planFromArgs();
      const out = opt('out');
      if (out) { writeFileSync(out, text); console.log(`wrote ${out} (sha256 ${sha256})`); } else process.stdout.write(text);
      break;
    }
    case 'dry-run': await dryRun(false); break;
    case 'run': await dryRun(true); break;
    case 'replay': await runReplay({ fixture: opt('fixture'), plan: opt('plan') }); break;
    case 'summary': {
      const dir = args[1] ?? die('usage: summary <run folder>');
      console.log(JSON.stringify(summarize(new RunDir(dir)), null, 2));
      break;
    }
    default:
      console.log('commands: check-plan, make-plan, dry-run, run, replay, summary (see the top of src/cli.ts)');
      process.exit(cmd ? 1 : 0);
  }
}

await main();
