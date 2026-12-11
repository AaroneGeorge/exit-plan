// Small DOM and formatting helpers. Every number on the page carries a source badge (spec 3c, M12).
import type { SourceRef } from '../../src/web/types.ts';
import type { Source } from '../../src/types.ts';

type Child = Node | string | number | null | undefined | false | Child[];
type Attrs = Record<string, string | number | boolean | null | undefined | EventListener>;

export function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Attrs | null = null, ...children: Child[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (attrs) for (const [k, v] of Object.entries(attrs)) {
    if (v === null || v === undefined || v === false) continue;
    if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v as EventListener);
    else if (k === 'class') el.className = String(v);
    else if (v === true) el.setAttribute(k, '');
    else el.setAttribute(k, String(v));
  }
  append(el, children);
  return el;
}

export function append(el: Node, children: Child[]): void {
  for (const c of children.flat(Infinity as 1) as Child[]) {
    if (c === null || c === undefined || c === false) continue;
    el.appendChild(c instanceof Node ? c : document.createTextNode(String(c)));
  }
}

export const svgNS = 'http://www.w3.org/2000/svg';
export function s<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string | number> = {}, ...children: (Node | string)[]): SVGElementTagNameMap[K] {
  const el = document.createElementNS(svgNS, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
  for (const c of children) el.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
  return el;
}

export const MINUS = '−';

/** Dollars: $75,032 / $12.34 / $0.0123 / $0.0000323. */
export function usd(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return '—';
  const a = Math.abs(n);
  const sign = n < 0 ? MINUS : '';
  if (a >= 1000) return `${sign}$${Math.round(a).toLocaleString('en-US')}`;
  if (a >= 1) return `${sign}$${a.toFixed(2)}`;
  if (a === 0) return '$0';
  return `${sign}$${a.toPrecision(3).replace(/0+$/, '').replace(/\.$/, '')}`;
}

export function num(n: number, digits = 2): string {
  return n.toLocaleString('en-US', { maximumFractionDigits: digits });
}

/** A signed percentage with a true minus sign: −86%, +3.2%. */
export function pct(n: number, digits = 0): string {
  const r = Number(Math.abs(n).toFixed(digits));
  return `${n < 0 && r !== 0 ? MINUS : n > 0 && r !== 0 ? '+' : ''}${r}%`;
}

export const short = (a: string, n = 4) => (a.length > 2 * n + 1 ? `${a.slice(0, n)}…${a.slice(-n)}` : a);

export function ago(iso: string | null | undefined): string {
  if (!iso) return '';
  const s = Math.max(0, (Date.now() - Date.parse(iso)) / 1000);
  if (s < 60) return `${Math.round(s)} s ago`;
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
}

export const utc = (iso: string) => iso.replace('T', ' ').replace(/\.\d+Z$|Z$/, '') + ' UTC';
export const hhmmss = (iso: string) => iso.slice(11, 19);

const NAMES: Record<Source, string> = { coingecko: 'CoinGecko', jupiter: 'Jupiter', solana: 'Solana', ours: 'Ours' };

/** A source badge. Hover or tap shows the endpoint and the fetch time. */
export function badge(src: Source | SourceRef, extra?: string): HTMLElement {
  const ref: SourceRef = typeof src === 'string' ? { source: src, endpoint: '', fetched_at: '' } : src;
  const label = ref.label ?? NAMES[ref.source];
  const tip = [ref.label && ref.label !== NAMES[ref.source] ? NAMES[ref.source] : null, ref.endpoint, ref.fetched_at ? `fetched ${utc(ref.fetched_at)}` : null, ref.note, extra]
    .filter(Boolean).join('\n');
  const b = h('button', { type: 'button', class: `badge src-${ref.source}`, 'aria-label': `Source: ${label}${tip ? `. ${tip}` : ''}`, 'data-tip': tip || null },
    h('span', { class: 'dot', 'aria-hidden': 'true' }), label);
  return b;
}

/** One popover for every badge (tap on touch screens, hover and focus elsewhere). */
export function installTips(): void {
  const tip = h('div', { class: 'tip', role: 'tooltip', hidden: true });
  document.body.appendChild(tip);
  let owner: HTMLElement | null = null;
  const show = (el: HTMLElement) => {
    const t = el.getAttribute('data-tip');
    if (!t) return;
    owner = el;
    tip.textContent = t;
    tip.hidden = false;
    const r = el.getBoundingClientRect();
    const w = Math.min(340, window.innerWidth - 16);
    tip.style.maxWidth = `${w}px`;
    const left = Math.min(Math.max(8, r.left + window.scrollX), window.scrollX + window.innerWidth - w - 8);
    tip.style.left = `${left}px`;
    tip.style.top = `${r.bottom + window.scrollY + 6}px`;
  };
  const hide = () => { tip.hidden = true; owner = null; };
  document.addEventListener('mouseover', e => { const el = (e.target as HTMLElement).closest?.('[data-tip]') as HTMLElement | null; if (el) show(el); });
  document.addEventListener('mouseout', e => { if ((e.target as HTMLElement).closest?.('[data-tip]')) hide(); });
  document.addEventListener('focusin', e => { const el = (e.target as HTMLElement).closest?.('[data-tip]') as HTMLElement | null; if (el) show(el); });
  document.addEventListener('focusout', hide);
  document.addEventListener('click', e => {
    const el = (e.target as HTMLElement).closest?.('[data-tip]') as HTMLElement | null;
    if (el && el.tagName === 'BUTTON' && el.classList.contains('badge')) { if (owner === el) hide(); else show(el); return; }
    if (!el) hide();
  });
  window.addEventListener('scroll', hide, { passive: true });
}

export function icon(name: 'arrow' | 'check' | 'x' | 'chev' | 'download' | 'ext' | 'copy' | 'info'): SVGSVGElement {
  const paths: Record<string, string> = {
    arrow: 'M5 12h14M13 6l6 6-6 6',
    check: 'M5 12.5l4.5 4.5L19 7.5',
    x: 'M6 6l12 12M18 6L6 18',
    chev: 'M6 9l6 6 6-6',
    download: 'M12 4v11M7 10l5 5 5-5M5 20h14',
    ext: 'M14 5h5v5M19 5l-8 8M10 6H6a1 1 0 00-1 1v11a1 1 0 001 1h11a1 1 0 001-1v-4',
    copy: 'M9 9h10v10H9zM5 15V5h10',
    info: 'M12 11v6M12 7.5v.5M12 21a9 9 0 110-18 9 9 0 010 18z',
  };
  return s('svg', { viewBox: '0 0 24 24', width: 16, height: 16, fill: 'none', stroke: 'currentColor', 'stroke-width': 1.8, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true', class: `i i-${name}` },
    s('path', { d: paths[name] }));
}

export function download(name: string, text: string, type = 'application/json'): void {
  const a = h('a', { href: URL.createObjectURL(new Blob([text], { type })), download: name });
  document.body.appendChild(a); a.click(); a.remove();
}

export async function getJson<T>(url: string, init?: RequestInit): Promise<{ ok: true; data: T } | { ok: false; status: number; error: string; code?: string; retry?: number }> {
  try {
    const r = await fetch(url, init);
    const body = await r.json().catch(() => null) as (T & { error?: string; code?: string; retry_after_s?: number }) | null;
    if (!r.ok || !body) return { ok: false, status: r.status, error: body?.error ?? `HTTP ${r.status}`, code: body?.code, retry: body?.retry_after_s };
    return { ok: true, data: body };
  } catch (e) {
    return { ok: false, status: 0, error: 'Network error: the page could not reach its server.' };
  }
}
