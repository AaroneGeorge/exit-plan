// The agent page (spec 5e, 8, 11 beat 2 and 4): the live agent's tick summary and timeline when it publishes, its
// wallet, and the replay of real recorded data with the one chart and every receipt it wrote.
import type { AgentFeed, ReplayData } from '../../src/web/types.ts';
import type { TickLine } from '../../src/types.ts';
import { replayChart } from './chart.ts';
import { getJson, h, hhmmss, icon, short, utc, ago, badge, num } from './ui.ts';

const RULE_NAMES: Record<string, string> = { 'lp-pull': 'LP pull', 'crowd-exit': 'Crowd exit', 'gap-alert': 'Gap alert' };
const STATUS: Record<string, [string, string]> = { fired: ['fired', 'loss'], not_fired: ['not fired', 'ok'], not_evaluated: ['not evaluated', 'neutral'],
  unavailable: ['not available', 'neutral'], cooldown: ['cooling down', 'warn'], done: ['done', 'neutral'] };

export async function renderAgent(root: HTMLElement, agentWallet: string): Promise<void> {
  const top = h('section', { class: 'agent-hero' },
    h('p', { class: 'kicker' }, 'The agent'),
    h('h1', null, 'It watches liquidity, ', h('em', null, 'not price.')),
    h('p', { class: 'lede' }, 'A loop reads CoinGecko pool data and liquidity events, decides against typed rules, sizes each sale to what the pool can pay, and writes a hashed receipt for every decision, every skip included. No language model sits between the data and a trade.'));
  const live = h('section', { class: 'panel' }, h('div', { class: 'loading-card slim' }, h('span', { class: 'spinner' }), h('p', null, 'Loading the agent’s ledger…')));
  const replay = h('section', { class: 'panel replay' }, h('div', { class: 'loading-card slim' }, h('span', { class: 'spinner' }), h('p', null, 'Loading the replay…')));
  root.replaceChildren(top, live, replay);

  const [feedR, repR] = await Promise.all([
    getJson<AgentFeed | { none: true; agent_wallet: { address: string; status: string } }>('/api/agent'),
    getJson<ReplayData>('/data/replay.json'),
  ]);
  live.replaceChildren(...liveSection(feedR.ok ? feedR.data : null, agentWallet));
  replay.replaceChildren(...(repR.ok ? replaySection(repR.data) : [h('p', { class: 'banner warn' }, `Replay data unavailable: ${repR.error}`)]));
}

function walletCard(address: string, status: string): HTMLElement {
  return h('div', { class: 'wallet-card' },
    h('div', null, h('p', { class: 'kicker' }, 'Agent wallet (dedicated hot wallet)'),
      h('p', { class: 'mono wallet-id' }, h('a', { href: `https://solscan.io/account/${address}`, target: '_blank', rel: 'noopener' }, short(address, 6), icon('ext')))),
    h('div', { class: 'facts' },
      h('span', { class: 'status warn' }, status),
      h('span', { class: 'small muted' }, 'Live signing is not in this build yet: it starts once the wallet holds the demo bag and about 0.02 SOL. Until then the agent runs in dry-run.')));
}

function liveSection(feed: AgentFeed | { none: true; agent_wallet: { address: string; status: string } } | null, agentWallet: string): (HTMLElement | string)[] {
  if (!feed || 'none' in feed) {
    const w = feed && 'none' in feed ? feed.agent_wallet : { address: agentWallet, status: 'not yet funded' };
    return [h('h2', null, 'Live agent'), walletCard(w.address, w.status),
      h('p', { class: 'banner info' }, icon('info'), h('span', null, 'The live agent has not published a tick to this site yet. Below, the same engine replays real recorded data.'))];
  }
  const s = feed.summary;
  const skips = Object.entries(s.skipped_by_reason);
  const tiles = h('div', { class: 'tiles' },
    tile('Ticks', num(s.ticks, 0), `since ${utc(s.started_at ?? feed.updated_at)}`),
    tile('Rules fired', num(s.rules_fired, 0), 'rule-ticks that were true'),
    tile('Decisions', num(s.sell_decisions + s.alerts + (s.skip_decisions ?? 0), 0), `${s.sell_decisions} sell · ${s.skip_decisions ?? 0} skip · ${s.alerts} alert`),
    tile('Skipped ticks', num(s.ticks - s.ok_ticks, 0), 'the gate failed closed'),
    tile('Steps sent twice', String(s.steps_sent_twice), 'must be 0', s.steps_sent_twice === 0 ? 'ok' : 'loss'));
  return [
    h('div', { class: 'panel-head' }, h('h2', null, 'Live agent'), h('span', { class: `status ${feed.mode === 'live' ? 'loss' : 'neutral'}` }, feed.mode.toUpperCase()),
      h('span', { class: 'small muted' }, `updated ${ago(feed.updated_at)}`)),
    walletCard(feed.agent_wallet.address, feed.agent_wallet.status),
    tiles,
    skips.length ? h('div', { class: 'skips' }, h('h3', null, 'Skipped, by reason'), h('ul', null, ...skips.map(([k, n]) => h('li', null, h('span', { class: 'num' }, `${n}×`), ' ', k)))) : '',
    h('details', { class: 'plan-used' }, h('summary', null, `Plan ${feed.plan_sha256.slice(0, 12)}… (the rules it runs)`), h('ul', null, ...feed.plan_sentences.map(l => h('li', null, l.trim())))),
    h('h3', null, 'Timeline'), timeline(feed.ticks, true),
  ];
}

function tile(label: string, value: string, sub: string, cls = ''): HTMLElement {
  return h('div', { class: `tile ${cls}` }, h('p', { class: 'tile-label' }, label), h('p', { class: 'tile-value num' }, value), h('p', { class: 'tile-sub' }, sub));
}

/** Ticks where what the rules see changed, plus every decision; a decision repeated after its cooldown is folded. */
function timeline(ticks: TickLine[], newestFirst = false): HTMLElement {
  const items: HTMLElement[] = [];
  let prevSig = '';
  let repeat: { summary: string; hashes: string[]; times: string[]; first: HTMLElement } | null = null;
  const flush = () => {
    if (repeat && repeat.hashes.length) {
      const more = h('details', { class: 'repeats' }, h('summary', null, `The same decision again ${repeat.hashes.length}× (once per cooldown): ${repeat.summary.replace(/^SKIP [a-z-]+: /, '')}`),
        h('ul', null, ...repeat.hashes.map((x, i) => h('li', null, h('span', { class: 'mono' }, repeat!.times[i]), ' ', h('a', { href: `/r/${x}`, 'data-link': true, class: 'mono' }, `receipt ${x.slice(0, 12)}…`)))));
      repeat.first.appendChild(more);
    }
    repeat = null;
  };
  for (const t of ticks) {
    const sig = t.outcome + (t.skip_reason ?? '') + t.rules.map(r => `${r.rule_id}:${r.status === 'cooldown' ? 'fired' : r.status}:${r.reason}`).join('|');
    if (sig === prevSig) {
      for (const a of t.actions) {
        if (repeat && repeat.summary === a.summary) { repeat.hashes.push(a.receipt_hash); repeat.times.push(hhmmss(t.at)); }
      }
      continue;
    }
    flush();
    prevSig = sig;
    const li = h('li', { class: 'tl-item' },
      h('p', { class: 'tl-time mono' }, hhmmss(t.at), h('span', { class: 'muted' }, ` · tick ${t.tick}`)),
      t.outcome === 'SKIPPED' ? h('p', { class: 'tl-skip' }, h('span', { class: 'status neutral' }, 'skipped'), ' ', t.skip_reason ?? '') : '',
      h('ul', { class: 'tl-rules' }, ...t.rules.map(r => { const [l, c] = STATUS[r.status] ?? [r.status, 'neutral'];
        return h('li', null, h('span', { class: 'rn' }, RULE_NAMES[r.rule_id] ?? r.rule_id), h('span', { class: `status ${c}` }, l), h('span', { class: 'rr' }, r.reason)); })),
      ...t.actions.map(a => h('p', { class: `tl-action act-${a.action}` }, h('b', null, a.action.toUpperCase()), ' ', a.summary.replace(/^[A-Z]+ [a-z-]+: /, ''), ' ',
        h('a', { href: `/r/${a.receipt_hash}`, 'data-link': true, class: 'mono' }, `receipt ${a.receipt_hash.slice(0, 10)}…`))));
    items.push(li);
    const a0 = t.actions[0];
    if (a0) repeat = { summary: a0.summary, hashes: [], times: [], first: li };
  }
  flush();
  if (newestFirst) items.reverse();
  return h('ol', { class: 'timeline' }, ...items);
}

function replaySection(d: ReplayData): (HTMLElement | string)[] {
  const decisions = d.ticks.flatMap(t => t.actions.map(a => ({ at: t.at, ...a })));
  const notPriced = decisions.filter(a => /not priced/.test(a.summary));
  const first = notPriced[0];
  const removal = d.events.find(e => e.kind === 'remove');
  const f = d.lp_rule_first_fired;
  return [
    h('div', { class: 'replay-banner', role: 'note' }, h('b', null, 'REPLAY'), ' ', d.banner.replace(/^REPLAY /, '')),
    h('p', { class: 'kicker' }, `${d.pool.name} · ${d.pool.dex} · ${d.replay.from.slice(0, 10)}`),
    h('h2', null, 'The liquidity left. The price said nothing.'),
    h('p', { class: 'lede small' }, `A liquidity provider took ${removal ? `$${Math.round(Number(removal.volume_in_usd)).toLocaleString('en-US')}` : 'most of the reserve'} out of this pool in one transaction, in the same second as its last trade. `
      + 'A price stop needs the price to move; with no trades after the removal, it never did. The LP rule reads the removal itself.'),
    replayChart(d),
    h('div', { class: 'tiles three' },
      tile('LP rule fired', f?.seconds_after_block !== null && f ? `+${f.seconds_after_block} s` : 'no', f ? `after the removal block, at ${f.value}% of the reserve (threshold 30%)` : 'in this window', 'loss'),
      tile(`${'−'}20% price stop`, d.stop_test?.triggered_at ? hhmmss(d.stop_test.triggered_at) : 'never', d.stop_test?.triggered_at ? 'triggered' : 'triggered: the price did not move'),
      tile('Paper sale', 'not priced', 'no Jupiter quote was recorded for this backfill, so no dollar figure is claimed')),
    first ? h('div', { class: 'first-receipt' },
      h('div', null, h('p', { class: 'kicker' }, 'First decision after the removal'),
        h('p', null, `${hhmmss(first.at)} UTC: lp-pull fired; the sale was skipped as `, h('b', null, 'not priced'), ' (no recorded quote). ',
          notPriced.length > 1 ? `The same decision repeated ${notPriced.length - 1} more times, once per 5-minute cooldown, each with its own receipt.` : '')),
      h('a', { class: 'btn primary', href: `/r/${first.receipt_hash}`, 'data-link': true }, 'Open the receipt', icon('arrow'))) : '',
    h('details', { class: 'plan-used' }, h('summary', null, 'The rules in this replay (the three presets on a paper bag)'), h('ul', null, ...d.plan_sentences.map(l => h('li', null, l.trim())))),
    h('h3', null, 'Replay timeline'), timeline(d.ticks),
    h('p', { class: 'fine' }, d.attribution, ' ', badge({ source: 'coingecko', endpoint: 'GET /onchain/networks/solana/pools/{pool}/liquidity_events, /ohlcv/minute, /trades', fetched_at: '' }),
      ' Run it yourself without any key: ', h('code', null, 'npm run replay'), '.'),
  ];
}
