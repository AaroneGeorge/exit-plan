// The headline view (spec 3): paste a wallet; one row per long-tail bag with paid / shown / real exit / gap and the
// stop test; details on expand; "Check this bag" runs the agent's dry-run and offers the plan file.
import type { BagResult, CheckResult, QuoteResult, Row, SiteStatus, WalletResult, RuleView } from '../../src/web/types.ts';
import { ago, badge, download, getJson, h, icon, MINUS, num, pct, short, usd, utc } from './ui.ts';

const ADDRESS_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const STOP_PCT = 20;
const PRESET_NAMES: Record<string, string> = { 'lp-pull': 'LP pull', 'crowd-exit': 'Crowd exit', 'gap-alert': 'Gap alert' };

let lookupSeq = 0;

export function renderHome(root: HTMLElement, status: SiteStatus | null): void {
  const params = new URLSearchParams(location.search);
  const results = h('section', { class: 'results', 'aria-live': 'polite' });
  const input = h('input', { id: 'wallet', class: 'wallet-input', type: 'text', inputmode: 'text', autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false',
    placeholder: 'Paste a Solana wallet address', 'aria-label': 'Solana wallet address', value: params.get('w') ?? '' }) as HTMLInputElement;
  const err = h('p', { class: 'field-error', role: 'alert', hidden: true });
  const keyless = status?.keyless ?? false;

  const go = (addr: string) => {
    addr = addr.trim();
    if (!ADDRESS_RE.test(addr)) { err.textContent = 'That does not look like a Solana wallet address (base58, 32 to 44 characters).'; err.hidden = false; return; }
    err.hidden = true;
    input.value = addr;
    const url = `/?w=${addr}`;
    if (location.pathname + location.search !== url) history.pushState({}, '', url);
    void lookup(addr, results);
  };

  const form = h('form', { class: 'lookup', onsubmit: ((e: Event) => { e.preventDefault(); go(input.value); }) as EventListener },
    h('div', { class: 'field' }, input,
      h('button', { class: 'btn primary', type: 'submit', disabled: keyless }, 'Check wallet', icon('arrow'))),
    err);

  const examples = h('div', { class: 'examples' }, h('span', { class: 'muted' }, 'Try an example:'),
    ...(status?.examples ?? []).map(e => h('button', { type: 'button', class: 'chip', onclick: () => go(e.wallet) },
      h('span', null, e.label), h('span', { class: 'mono muted' }, short(e.wallet)))));

  const hero = h('section', { class: 'hero' },
    h('div', { class: 'hero-copy' },
      h('p', { class: 'kicker' }, 'Exit Plan · Solana long-tail tokens'),
      h('h1', null, 'Your wallet shows a price.', h('br'), h('em', null, 'The pool pays less.')),
      h('p', { class: 'lede' }, 'Paste any Solana wallet. For each thin bag you see what you paid, what a wallet app shows, what it would really sell for right now, and what a ',
        h('span', { class: 'nowrap' }, `${MINUS}${STOP_PCT}% stop`), ' on it would really fill at.'),
      keyless ? h('p', { class: 'notice' }, 'This copy runs without a CoinGecko key, so wallet lookups are off. The ',
        h('a', { href: '/agent', 'data-link': true }, 'agent page and the replay'), ' work. Put CG_API_KEY in .env and run npm run dev.') : null,
      form, examples),
    h('aside', { class: 'hero-card', 'aria-label': 'How the stop test works' },
      h('p', { class: 'card-kicker' }, 'The stop test'),
      h('p', { class: 'card-big' }, `A ${MINUS}20% stop sells the whole bag at market.`),
      h('dl', { class: 'calc' },
        h('dt', null, 'Shown value'), h('dd', null, '$5,042'),
        h('dt', null, 'Jupiter quote, whole bag'), h('dd', null, '$4,273'),
        h('dt', null, 'Gap today'), h('dd', { class: 'loss' }, `${MINUS}15%`),
        h('dt', null, 'Stop fills near'), h('dd', { class: 'loss strong' }, `${MINUS}32%`)),
      h('p', { class: 'fine' }, 'A real MER bag, measured 11 Dec 2026 about 10:20 UTC: gap = 1 − Jupiter quote for the whole bag ÷ CoinGecko value. Fill at the stop ≈ 1 − 0.8 × (quote ÷ shown) [Ours, estimate]. A wallet you check below is measured now, so its numbers differ.')));

  root.replaceChildren(hero, results);
  const w = params.get('w');
  if (w && ADDRESS_RE.test(w)) void lookup(w, results);
}

async function lookup(wallet: string, out: HTMLElement): Promise<void> {
  const seq = ++lookupSeq;
  out.replaceChildren(h('div', { class: 'loading-card' }, h('span', { class: 'spinner', 'aria-hidden': 'true' }),
    h('div', null, h('p', null, 'Reading the wallet from CoinGecko…'), h('p', { class: 'muted small' }, 'Balances and buy history first (about 2 to 4 seconds), then one Jupiter quote per bag.'))));
  out.scrollIntoView({ behavior: 'smooth', block: 'start' });
  const r = await getJson<WalletResult>(`/api/wallet/${wallet}`);
  if (seq !== lookupSeq) return;
  if (!r.ok) { out.replaceChildren(errorCard(r.error, r.retry)); return; }
  const res = r.data;
  const head = h('header', { class: 'results-head' },
    h('div', null, h('p', { class: 'kicker' }, 'Wallet'), h('h2', { class: 'mono wallet-id' }, short(res.wallet, 6)),
      h('p', { class: 'muted small' }, `Read ${utc(res.fetched_at)} (${ago(res.fetched_at)}) `, badge({ source: 'coingecko', endpoint: 'GET /onchain/wallets/{address}/balances', fetched_at: res.fetched_at }))),
    h('a', { class: 'btn ghost small', href: `https://solscan.io/account/${res.wallet}`, target: '_blank', rel: 'noopener' }, 'Solscan', icon('ext')));
  const banner = res.stored ? h('p', { class: `banner ${res.stored.reason === 'example' ? 'info' : 'warn'}` }, icon('info'), h('span', null, res.stored.message, ` Data fetched ${utc(res.fetched_at)} (${ago(res.fetched_at)}).`)) : null;
  const list = h('div', { class: 'bags' });
  out.replaceChildren(head, banner ?? '', list);
  if (res.rows.length === 0) {
    list.appendChild(h('div', { class: 'empty' }, h('p', { class: 'strong' }, 'No long-tail bags here.'),
      h('p', { class: 'muted' }, 'This wallet holds no SPL token with a CoinGecko price, apart from SOL and stablecoins.')));
  }
  const rows = res.rows.map(row => new BagRow(row, res));
  for (const r2 of rows) list.appendChild(r2.el);
  if (res.rest.sentence) out.appendChild(h('p', { class: 'rest muted' }, res.rest.sentence));
  // Quotes one by one: Jupiter's keyless limit is shared by every visitor, so the server queues them.
  for (const row of rows) {
    if (seq !== lookupSeq) return;
    await row.loadQuote(res.quotes?.[row.row.mint]);
  }
}

function errorCard(msg: string, retry?: number): HTMLElement {
  return h('div', { class: 'banner warn' }, icon('info'), h('span', null, msg, retry ? ` Try again in about ${Math.ceil(retry / 60)} min.` : ''));
}

class BagRow {
  readonly el: HTMLElement;
  readonly row: Row;
  private res: WalletResult;
  private quote: QuoteResult | null = null;
  private quoteState: 'waiting' | 'loading' | 'done' = 'waiting';
  private bag: BagResult | null = null;
  private bagState: 'idle' | 'loading' | 'done' | 'error' = 'idle';
  private bagError = '';
  private check: CheckResult | null = null;
  private checkState: 'idle' | 'loading' | 'done' | 'error' = 'idle';
  private checkError = '';
  private open = false;

  constructor(row: Row, res: WalletResult) {
    this.row = row; this.res = res;
    this.el = h('article', { class: 'bag' });
    this.render();
  }

  async loadQuote(stored?: QuoteResult): Promise<void> {
    if (stored) { this.quote = stored; this.quoteState = 'done'; this.render(); return; }
    this.quoteState = 'loading'; this.render();
    const r = await getJson<QuoteResult>(`/api/quote?mint=${this.row.mint}&amount=${this.row.balance_raw}`);
    this.quote = r.ok ? r.data : { ok: false, mint: this.row.mint, amount_raw: this.row.balance_raw, no_route: false, message: r.error, ms: 0 };
    this.quoteState = 'done'; this.render();
  }

  private async loadBag(): Promise<void> {
    if (this.bagState === 'loading' || this.bagState === 'done') return;
    this.bagState = 'loading'; this.render();
    const q = new URLSearchParams({ mint: this.row.mint, balance_raw: this.row.balance_raw, shown_usd: String(this.row.shown_usd) });
    const r = await getJson<BagResult>(`/api/bag?${q}`);
    if (r.ok) { this.bag = r.data; this.bagState = 'done'; } else { this.bagError = r.error; this.bagState = 'error'; }
    this.render();
  }

  private async runCheck(): Promise<void> {
    const pool = this.bag?.lp.pool?.address;
    if (!pool) return;
    this.checkState = 'loading'; this.render();
    const r = await getJson<CheckResult>('/api/check', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ wallet: this.res.wallet, mint: this.row.mint, pool }) });
    if (r.ok) {
      this.check = r.data; this.checkState = 'done';
      for (const x of r.data.receipts) sessionStorage.setItem(`receipt:${x.hash}`, JSON.stringify(x.receipt));
    } else { this.checkError = r.error; this.checkState = 'error'; }
    this.render();
  }

  private render(): void {
    const r = this.row;
    const q = this.quote;
    const exit = q?.ok ? q.out_usdc : null;
    const ratio = exit !== null ? exit / r.shown_usd : null;
    const gap = ratio !== null ? (1 - ratio) * 100 : null;
    const fill = ratio !== null ? (1 - (1 - STOP_PCT / 100) * ratio) * 100 : null;

    const shownRef = r.shown_source === 'coingecko' ? r.refs.balances
      : { ...r.refs.balances, source: 'ours' as const, label: 'Ours', note: 'CoinGecko returns a price but no value for this holding: CoinGecko price × balance' };
    const paid = r.paid_usd !== null
      ? [h('b', { class: 'num' }, usd(r.paid_usd)), badge({ source: 'ours', endpoint: 'average_buy_price_usd (CoinGecko wallet PnL) × balance', fetched_at: r.refs.pnl?.fetched_at ?? '', label: 'Ours' })]
      : [h('span', { class: 'muted' }, r.refs.pnl ? 'no buy history (received, not bought)' : 'cost unknown (PnL unavailable)')];
    const exitPart = this.quoteState !== 'done'
      ? [h('span', { class: 'pending' }, this.quoteState === 'loading' ? 'asking Jupiter…' : 'in the queue…')]
      : q?.ok ? [h('b', { class: 'num' }, usd(q.out_usdc)), badge(q.ref), gap !== null && gap >= 1 ? h('span', { class: 'gap num' }, `(${pct(-gap)})`) : null]
        : [h('span', { class: 'loss' }, q?.message ?? 'no quote')];

    const sentence = h('p', { class: 'sentence' },
      h('span', { class: 'seg' }, 'You paid ', ...paid), h('span', { class: 'sep', 'aria-hidden': 'true' }, ' · '),
      h('span', { class: 'seg' }, 'shown ', h('b', { class: 'num' }, usd(r.shown_usd)), badge(shownRef)), h('span', { class: 'sep', 'aria-hidden': 'true' }, ' · '),
      h('span', { class: 'seg' }, 'you would get ', ...exitPart));

    const bar = ratio !== null ? exitBar(r.shown_usd, exit!, ratio) : h('div', { class: `exitbar ${this.quoteState === 'done' ? 'none' : 'loading'}`, 'aria-hidden': 'true' });

    let stop: HTMLElement;
    if (gap === null) {
      stop = h('div', { class: 'stop muted' }, this.quoteState === 'done'
        ? h('p', null, q && !q.ok && q.no_route ? 'No route on Jupiter: a stop would not fill at all right now.' : 'The stop test needs a Jupiter quote.')
        : h('p', null, 'The stop test appears when the quote arrives.'));
    } else if (gap < 1) {
      stop = h('div', { class: 'stop ok' }, h('p', { class: 'stop-line' }, 'This bag can leave at the shown price today.'),
        gap < -1 ? h('p', { class: 'small muted' }, `Jupiter quotes ${pct(-gap, 1)} against the shown value.`) : null);
    } else {
      stop = h('div', { class: 'stop' },
        h('p', { class: 'stop-line' }, `A ${MINUS}${STOP_PCT}% stop on this bag fills near `, h('strong', { class: 'loss' }, pct(-fill!)), '.', badge({ source: 'ours', endpoint: `1 − 0.80 × (Jupiter quote ÷ shown value)`, fetched_at: '', label: 'Ours, estimate' })),
        h('p', { class: 'small muted' }, 'Before any drop, the whole bag already sells at ', h('b', { class: 'loss' }, pct(-gap)), ' ', badge(q!.ok ? q!.ref : 'jupiter'), '.'));
    }

    const head = h('header', { class: 'bag-head' },
      h('div', { class: 'tok' }, h('span', { class: 'sym' }, r.symbol), r.name && r.name !== r.symbol ? h('span', { class: 'name' }, r.name) : null),
      h('div', { class: 'meta' }, h('span', { class: 'num' }, `${num(Number(r.balance), 0)} tokens`), h('span', { class: 'mono muted', title: r.mint }, short(r.mint))));

    const nullNote = r.shown_source === 'ours'
      ? h('p', { class: 'note' }, 'CoinGecko returns a price but no value for this holding, so the shown value here is CoinGecko price × balance [Ours].') : null;

    const toggle = h('button', { type: 'button', class: 'expand', 'aria-expanded': String(this.open), onclick: () => { this.open = !this.open; if (this.open) void this.loadBag(); this.render(); } },
      this.open ? 'Hide details' : 'Details and “Check this bag”', icon('chev'));

    this.el.className = `bag${this.open ? ' open' : ''}`;
    this.el.replaceChildren(head, sentence, nullNote ?? '', bar, stop, toggle, this.open ? this.details() : '');
  }

  private details(): HTMLElement {
    const r = this.row;
    if (this.bagState === 'loading' || this.bagState === 'idle') {
      return h('div', { class: 'details' }, h('div', { class: 'loading-card slim' }, h('span', { class: 'spinner' }),
        h('p', null, 'Pinning the pool, reading its liquidity events, and asking Jupiter for smaller slices…')));
    }
    if (this.bagState === 'error' || !this.bag) return h('div', { class: 'details' }, errorCard(this.bagError));
    const b = this.bag;
    const ladder = h('ol', { class: 'ladder', 'aria-label': 'Slices tried' }, ...b.slice.steps.map(s =>
      h('li', { class: s.passed ? 'pass' : s.out_usdc === null ? 'na' : 'fail', title: s.out_usdc === null ? (s.note ?? '') : `${s.pct}% of the bag → ${usd(s.out_usdc)}, ${pct(-(s.gap_pct ?? 0))} vs shown` },
        h('span', { class: 'p' }, `${s.pct}%`), h('span', { class: 'g num' }, s.gap_pct === null ? 'n/a' : pct(-s.gap_pct, 1)))));
    const cells = h('div', { class: 'grid4' },
      h('section', { class: 'cell' }, h('h3', null, 'Largest slice within 10%'), h('p', null, b.slice.sentence, ' ', b.slice.ref ? badge(b.slice.ref) : null, badge({ source: 'ours', endpoint: 'first of 100, 50, 25, 10, 5, 2, 1% of the bag whose quote is at most 10% under its share of the shown value', fetched_at: '' })), ladder),
      h('section', { class: 'cell' }, h('h3', null, 'Total reserve (CoinGecko)'),
        h('p', { class: 'big num' }, usd(r.total_reserve_usd), badge({ ...r.refs.balances, note: 'total_reserve_in_usd: the token-side reserve over its pools; not the pool reserve' })),
        b.lp.pool ? h('p', { class: 'small muted' }, `Pool ${b.lp.pool.name} on ${b.lp.pool.dex ?? '?'}: reserve ${usd(b.lp.pool.reserve_usd)} `, badge(b.lp.pool.ref)) : null),
      h('section', { class: 'cell' }, h('h3', null, 'Liquidity providers'), h('p', null, b.lp.sentence, ' ', b.lp.ref ? badge(b.lp.ref) : null)),
      h('section', { class: 'cell' }, h('h3', null, 'Sell a slice by hand'),
        h('p', null, h('a', { class: 'btn ghost small', href: b.sell_link, target: '_blank', rel: 'noopener' }, `${r.symbol} → USDC on Jupiter`, icon('ext'))),
        h('p', { class: 'small muted' }, 'This page is read-only: no wallet connects and nothing is signed here.')));
    const fine = h('p', { class: 'fine' }, 'Stop-test estimate: assumes the same proportional price impact as today. If liquidity providers have left by then, the fill is worse.');
    const checkBtn = h('button', { type: 'button', class: 'btn primary', disabled: !b.lp.pool || this.checkState === 'loading', onclick: () => void this.runCheck() },
      this.checkState === 'done' ? 'Run the check again' : 'Check this bag', icon('arrow'));
    return h('div', { class: 'details' }, cells, fine,
      h('div', { class: 'check-cta' }, h('div', null, h('h3', null, 'Check this bag'), h('p', { class: 'muted small' },
        'Runs the agent’s own engine once, in dry-run, on this wallet and token with the three presets. Nothing is signed.')), checkBtn),
      this.checkPanel());
  }

  private checkPanel(): HTMLElement | string {
    if (this.checkState === 'idle') return '';
    if (this.checkState === 'loading') return h('div', { class: 'check' }, h('div', { class: 'loading-card slim' }, h('span', { class: 'spinner' }),
      h('div', null, h('p', null, 'Running the dry-run…'), h('p', { class: 'muted small' }, 'CoinGecko pool data and liquidity events, then Jupiter /build quotes through the shared queue (about 10 to 30 seconds).'))));
    if (this.checkState === 'error' || !this.check) return h('div', { class: 'check' }, errorCard(this.checkError));
    const c = this.check;
    const kindClass = { sell: 'loss', alert: 'warn', nothing: 'ok', skipped: 'neutral' }[c.verdict.kind];
    return h('div', { class: 'check' },
      h('header', { class: 'check-head' }, h('p', { class: 'kicker' }, `Dry-run · ${utc(c.checked_at)}`), h('p', { class: 'small muted' }, c.plan_sentences[0] ?? '')),
      h('ol', { class: 'rules' }, ...c.rules.map(ruleCard)),
      h('div', { class: `verdict ${kindClass}` }, h('p', { class: 'kicker' }, 'Verdict'), h('p', { class: 'verdict-line' }, c.verdict.sentence)),
      h('div', { class: 'check-actions' },
        h('button', { type: 'button', class: 'btn', onclick: () => download(`exit-plan-${this.row.symbol.toLowerCase().replace(/[^a-z0-9]+/g, '-')}.json`, c.plan_text) }, icon('download'), 'Download plan.json'),
        ...c.receipts.map(x => h('a', { class: 'btn ghost', href: `/r/${x.hash}`, 'data-link': true }, `Receipt ${x.hash.slice(0, 10)}…`, icon('arrow')))),
      h('p', { class: 'fine' }, `Plan sha256 ${c.plan_sha256.slice(0, 16)}… · calls: CoinGecko ${c.calls.coingecko}, Jupiter ${c.calls.jupiter}. `,
        'The hosted agent runs only our own demo plan; run this plan yourself with ', h('code', null, 'npm run agent:dry-run -- --plan plan.json'), '.'));
  }
}

function ruleCard(r: RuleView): HTMLElement {
  const chip: Record<string, [string, string]> = { fired: ['fired', 'loss'], not_fired: ['not fired', 'ok'], not_evaluated: ['not evaluated', 'neutral'],
    unavailable: ['not available', 'neutral'], cooldown: ['cooling down', 'warn'], done: ['done', 'neutral'] };
  const [label, cls] = chip[r.status] ?? [r.status, 'neutral'];
  const name = PRESET_NAMES[r.rule_id] ?? r.rule_id;
  const sentence = r.sentence.replace(/^[^:]+:\s*/, '');
  return h('li', { class: 'rule' },
    h('div', { class: 'rule-head' }, h('h4', null, name), h('span', { class: `status ${cls}` }, label)),
    h('p', { class: 'rule-sentence' }, sentence.charAt(0).toUpperCase() + sentence.slice(1)),
    h('p', { class: 'sees' }, h('span', { class: 'muted' }, 'Sees now: '), r.reason, ' ', ...r.sources.map(s => badge(s))));
}

/** One bar per bag: the shown value is the full width; the part the pool would pay is ink; the gap is hatched. */
function exitBar(shown: number, exit: number, ratio: number): HTMLElement {
  const w = Math.max(0, Math.min(1, ratio)) * 100;
  return h('div', { class: 'exitbar', role: 'img', 'aria-label': `Sells for ${usd(exit)} of ${usd(shown)} shown` },
    h('div', { class: 'fill', style: `width:${w}%` }),
    h('div', { class: 'gapzone', style: `left:${w}%;width:${100 - w}%` }),
    w >= 28 ? h('span', { class: 'lbl l', style: `left:0;width:${w}%;text-align:right` }, `exit ${usd(exit)}`)
      : h('span', { class: 'lbl l out', style: `left:${w}%` }, `exit ${usd(exit)}`),
    h('span', { class: 'lbl r' }, `shown ${usd(shown)}`));
}

