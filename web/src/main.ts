// Router and page frame: header, the three views, and the footer with the attribution on every screen (M11).
import type { SiteStatus } from '../../src/web/types.ts';
import { renderHome } from './home.ts';
import { renderAgent } from './agent.ts';
import { renderReceipt } from './receipt.ts';
import { getJson, h, installTips, num } from './ui.ts';
import './styles.css';

const AGENT_WALLET_FALLBACK = 'HX9msva8jJaJpgNy1iztP19GNZRB3agzTvevrDsRKrid';
let status: SiteStatus | null = null;
const main = h('main', { id: 'main', class: 'wrap' });
const budgetLine = h('span', { class: 'budget' });

function nav(): HTMLElement {
  const link = (href: string, label: string) => h('a', { href, 'data-link': true, class: 'nav-link' }, label);
  return h('header', { class: 'site-head' }, h('div', { class: 'wrap head-row' },
    h('a', { href: '/', 'data-link': true, class: 'wordmark', 'aria-label': 'Exit Plan, home' }, h('span', { class: 'mark', 'aria-hidden': 'true' }), 'Exit Plan'),
    h('nav', { 'aria-label': 'Main' }, link('/', 'Check a wallet'), link('/agent', 'The agent'))));
}

function footer(): HTMLElement {
  return h('footer', { class: 'site-foot' }, h('div', { class: 'wrap foot-row' },
    h('p', { class: 'attrib' }, h('a', { href: 'https://www.coingecko.com', target: '_blank', rel: 'noopener' }, 'Data provided by CoinGecko'),
      h('span', { class: 'muted' }, ' · Sell quotes by Jupiter · Read-only: no wallet connects, nothing is signed on this site.')),
    h('p', { class: 'legend-line small muted' }, 'Every number has a source badge: ',
      h('span', { class: 'badge src-coingecko static' }, h('span', { class: 'dot' }), 'CoinGecko'), ' ',
      h('span', { class: 'badge src-jupiter static' }, h('span', { class: 'dot' }), 'Jupiter'), ' ',
      h('span', { class: 'badge src-solana static' }, h('span', { class: 'dot' }), 'Solana'), ' ',
      h('span', { class: 'badge src-ours static' }, h('span', { class: 'dot' }), 'Ours'), ' (computed by us). Tap a badge for the endpoint and the time.'),
    h('p', { class: 'small muted' }, budgetLine, ' Not financial advice. Built for the CoinGecko × Solana long-tail hackathon, December 2026.')));
}

function setBudget(): void {
  if (!status) return;
  budgetLine.textContent = status.keyless ? 'No CoinGecko key on this server.'
    : `CoinGecko calls by this site today: ${num(status.budget.used, 0)} of ${num(status.budget.cap, 0)} (hard cap, resets 00:00 UTC).`;
}

async function route(): Promise<void> {
  const p = location.pathname;
  document.querySelectorAll('.nav-link').forEach(a => a.classList.toggle('active', a.getAttribute('href') === p || (p === '/' && a.getAttribute('href') === '/')));
  const r = p.match(/^\/r\/([^/]+)\/?$/);
  if (r) { document.title = 'Receipt · Exit Plan'; await renderReceipt(main, r[1]); }
  else if (p === '/agent' || p === '/agent/') { document.title = 'The agent · Exit Plan'; await renderAgent(main, status?.agent_wallet ?? AGENT_WALLET_FALLBACK); }
  else { document.title = 'Exit Plan: what your Solana bag would really sell for'; renderHome(main, status); }
}

export function navigate(href: string): void {
  history.pushState({}, '', href);
  window.scrollTo({ top: 0 });
  void route();
}

document.addEventListener('click', e => {
  const a = (e.target as Element).closest?.('a[data-link]') as HTMLAnchorElement | null;
  if (!a || e.metaKey || e.ctrlKey || e.shiftKey || a.target) return;
  e.preventDefault();
  navigate(a.getAttribute('href') ?? '/');
});
window.addEventListener('popstate', () => void route());

document.body.replaceChildren(h('a', { class: 'skip', href: '#main' }, 'Skip to content'), nav(), main, footer());
installTips();
const s = await getJson<SiteStatus>('/api/status');
status = s.ok ? s.data : null;
setBudget();
await route();
