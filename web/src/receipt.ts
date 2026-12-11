// Receipt page /r/<hash> (spec 7): the receipt, its hash recomputed in this browser from the canonical JSON, the three
// numbers side by side (shown, dump-all quote, received), every input with its source, and the raw JSON.
import type { Receipt } from '../../src/types.ts';
import type { ReplayData } from '../../src/web/types.ts';
import { canonicalJson, sha256HexWeb } from '../../src/lib/canonical.ts';
import { badge, download, getJson, h, icon, short, usd, utc } from './ui.ts';

let replayCache: Promise<ReplayData | null> | null = null;
export const replayData = () => (replayCache ??= getJson<ReplayData>('/data/replay.json').then(r => (r.ok ? r.data : null)));

async function find(hash: string): Promise<{ r: Receipt; where: string } | null> {
  const rep = await replayData();
  if (rep?.receipts[hash]) return { r: rep.receipts[hash], where: 'the replay data shipped with this page' };
  const ss = sessionStorage.getItem(`receipt:${hash}`);
  if (ss) return { r: JSON.parse(ss) as Receipt, where: 'your “Check this bag” run in this browser tab' };
  const api = await getJson<Receipt>(`/api/receipt/${hash}`);
  if (api.ok) return { r: api.data, where: 'the agent’s published ledger' };
  return null;
}

const NAME_LABELS: Record<string, string> = {
  reserve_in_usd: 'Pool reserve (reserve_in_usd)', liquidity_event: 'Liquidity event', base_token_price_usd: 'Token price (base_token_price_usd)',
  quote_token_price_usd: 'Token price (quote_token_price_usd)', wallet_balance_raw: 'Wallet balance (raw units)', quote_out_usdc: 'Quote for the armed amount (USDC)',
  quote_dump_all_out_usdc: 'Quote for the whole armed amount (USDC)', quote_slice_min_out_usdc: 'Worst-case output for the slice (USDC)',
  probe_quote_implied_price_usd: 'Price implied by a small Jupiter quote',
};

export async function renderReceipt(root: HTMLElement, hash: string): Promise<void> {
  root.replaceChildren(h('div', { class: 'loading-card slim' }, h('span', { class: 'spinner' }), h('p', null, 'Finding the receipt…')));
  if (!/^[0-9a-f]{64}$/.test(hash)) { root.replaceChildren(h('p', { class: 'banner warn' }, 'A receipt hash is 64 hex characters.')); return; }
  const found = await find(hash);
  if (!found) {
    root.replaceChildren(h('section', { class: 'panel' }, h('h1', null, 'Receipt not found'),
      h('p', { class: 'muted' }, 'This page keeps the replay receipts, the agent’s published receipts, and receipts from a “Check this bag” run in the same browser tab.')));
    return;
  }
  const { r, where } = found;
  const recomputed = await sha256HexWeb(canonicalJson(r));
  const match = recomputed === hash;
  const act = r.decision.action;

  const priceIn = r.inputs.find(i => /token_price_usd$/.test(i.name));
  const shownD = r.derived.find(d => d.name === 'shown_usd');
  const dump = r.inputs.find(i => i.name === 'quote_dump_all_out_usdc' || i.name === 'quote_out_usdc');
  const slice = r.inputs.find(i => i.name === 'quote_slice_min_out_usdc');
  const notPriced = /not priced/.test(r.decision.reason);

  const three = h('div', { class: 'three' },
    h('div', { class: 'num-card' }, h('p', { class: 'tile-label' }, shownD ? 'Shown value of the armed amount' : 'Shown price'),
      h('p', { class: 'tile-value num' }, shownD ? usd(Number(shownD.value)) : priceIn ? `${usd(Number(priceIn.value))} / token` : '—'),
      h('p', { class: 'tile-sub' }, priceIn ? badge({ source: priceIn.source, endpoint: priceIn.endpoint, fetched_at: priceIn.fetched_at, note: priceIn.note }) : null, shownD ? badge({ source: 'ours', endpoint: shownD.formula, fetched_at: '' }) : null)),
    h('div', { class: 'num-card' }, h('p', { class: 'tile-label' }, 'Quote to dump the whole armed amount'),
      h('p', { class: `tile-value num ${dump ? '' : 'muted'}` }, dump ? `${Number(dump.value).toLocaleString('en-US', { maximumFractionDigits: 2 })} USDC` : notPriced ? 'not priced' : 'no quote'),
      h('p', { class: 'tile-sub' }, dump ? badge({ source: dump.source, endpoint: dump.endpoint, fetched_at: dump.fetched_at, label: dump.label }) : notPriced ? 'no Jupiter quote was recorded at this moment' : '')),
    h('div', { class: 'num-card' }, h('p', { class: 'tile-label' }, 'Received'),
      h('p', { class: 'tile-value num muted' }, r.mode === 'live' ? 'see the transaction' : 'nothing sent'),
      h('p', { class: 'tile-sub' }, r.mode === 'live' ? badge('solana') : r.mode === 'replay' ? 'replay: paper sale, no transaction exists' : 'dry-run: nothing was signed or sent')));

  const inputs = h('table', { class: 'kv' }, h('thead', null, h('tr', null, h('th', null, 'Input'), h('th', null, 'Value'), h('th', null, 'Source'))),
    h('tbody', null, ...r.inputs.map(i => h('tr', null,
      h('td', null, h('span', { class: 'strong' }, NAME_LABELS[i.name] ?? i.name), h('span', { class: 'mono muted small block' }, i.name)),
      h('td', { class: 'val' }, valueCell(i.name, i.value), i.data_time ? h('span', { class: 'small muted block' }, `on chain at ${utc(i.data_time)}`) : null,
        i.note ? h('span', { class: 'small muted block' }, i.note) : null),
      h('td', null, badge({ source: i.source, endpoint: i.endpoint, fetched_at: i.fetched_at, label: i.label }),
        h('span', { class: 'mono small muted block' }, i.endpoint), h('span', { class: 'small muted block' }, `fetched ${utc(i.fetched_at)}`),
        h('span', { class: 'mono small muted block', title: 'sha256 of the raw response body' }, `body ${i.body_sha256.slice(0, 12)}…`))))));

  const derived = h('table', { class: 'kv' }, h('thead', null, h('tr', null, h('th', null, 'Computed'), h('th', null, 'Value'), h('th', null, 'Formula'))),
    h('tbody', null, ...r.derived.map(d => h('tr', null, h('td', null, h('span', { class: 'mono' }, d.name)), h('td', { class: 'val num' }, d.value === null ? 'unknown' : String(d.value)),
      h('td', null, badge('ours'), ' ', h('span', { class: 'small' }, d.formula))))));

  const pretty = JSON.stringify(r, null, 2);
  root.replaceChildren(h('article', { class: 'receipt' },
    r.banner ? h('div', { class: 'replay-banner', role: 'note' }, h('b', null, 'REPLAY'), ' ', r.banner.replace(/^REPLAY /, '')) : '',
    r.mode === 'dry-run' ? h('div', { class: 'replay-banner dry', role: 'note' }, h('b', null, 'DRY-RUN'), ' Live data; nothing was signed or sent.') : '',
    h('p', { class: 'kicker' }, `Receipt · ${r.mode}`),
    h('h1', { class: 'receipt-title' }, h('span', { class: `act act-${act}` }, act.toUpperCase()), ' ', r.rule_id, r.step_id ? h('span', { class: 'muted' }, ` · step ${r.step_id}`) : ''),
    h('p', { class: 'muted' }, `Decided ${utc(r.decided_at)} · wallet ${r.wallet === 'paper' ? 'paper bag (replay)' : short(r.wallet, 6)} · token ${short(r.mint, 6)} · pool ${short(r.pool, 6)}`),
    h('p', { class: 'decision' }, r.decision.reason),
    h('section', { class: `hashcheck ${match ? 'ok' : 'bad'}` },
      h('div', null, h('p', { class: 'tile-label' }, 'Receipt hash: sha256 of its canonical JSON'), h('p', { class: 'mono hash' }, hash)),
      h('div', null, h('p', { class: 'tile-label' }, 'Recomputed in your browser just now'), h('p', { class: 'mono hash' }, recomputed)),
      h('p', { class: 'verdict-line' }, icon(match ? 'check' : 'x'), match ? ' Match: this receipt is exactly the content that was hashed. The hash proves what it says, not when it was written; a live sale\u2019s on-chain memo pins it in time.' : ' Mismatch: this receipt was changed after it was hashed.'),
      r.step_id ? h('p', { class: 'small' }, 'A live sale carries this in its on-chain memo: ', h('code', null, `exitplan:v1 ${r.step_id} ${hash.slice(0, 32)}`)) : ''),
    three,
    h('h2', null, 'Inputs'), inputs,
    h('h2', null, 'Computed by us'), derived,
    h('p', { class: 'small muted' }, `Plan sha256 ${r.plan_sha256}. Found in ${where}.`),
    h('div', { class: 'check-actions' },
      h('button', { type: 'button', class: 'btn', onclick: () => download(`receipt-${hash.slice(0, 12)}.json`, pretty) }, icon('download'), 'Download receipt JSON')),
    h('details', { class: 'raw' }, h('summary', null, 'Raw receipt JSON'), h('pre', null, pretty))));
}

function valueCell(name: string, v: unknown): HTMLElement {
  if (name === 'liquidity_event' && v && typeof v === 'object') {
    const e = v as { kind: string; volume_in_usd: string; tx_hash: string; tx_from_address: string };
    return h('span', null, h('b', null, `${e.kind} ${usd(Number(e.volume_in_usd))}`), h('span', { class: 'block small' }, 'tx ',
      h('a', { href: `https://solscan.io/tx/${e.tx_hash}`, target: '_blank', rel: 'noopener', class: 'mono' }, short(e.tx_hash, 8), icon('ext'))),
      h('span', { class: 'block small muted' }, `by ${short(e.tx_from_address, 6)}`));
  }
  const s = typeof v === 'string' ? v : JSON.stringify(v);
  return h('span', { class: 'mono break' }, s.length > 80 ? `${s.slice(0, 77)}…` : s);
}

