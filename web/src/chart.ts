// The replay chart (spec 8): minute candles from CoinGecko, the liquidity removal, the moment the LP rule fired, the
// level a -20% price stop would sit at, and every decision the agent wrote. One y-axis, thin marks, a hover layer
// and a table view.
import type { ReplayData } from '../../src/web/types.ts';
import { h, s, hhmmss, usd, MINUS } from './ui.ts';

const W = 960, H = 360;
const M = { l: 74, r: 24, t: 54, b: 70 };

export function replayChart(d: ReplayData): HTMLElement {
  const t0 = Date.parse(d.replay.from) / 1000 - 120, t1 = Date.parse(d.replay.to) / 1000 + 120;
  const stopLevel = d.stop_test?.stop_level_usd ?? null;
  const lows = d.candles.map(c => c[3]), highs = d.candles.map(c => c[2]);
  let y0 = Math.min(...lows, stopLevel ?? Infinity), y1 = Math.max(...highs);
  const pad = (y1 - y0) * 0.08; y0 -= pad; y1 += pad;
  const x = (t: number) => M.l + ((t - t0) / (t1 - t0)) * (W - M.l - M.r);
  const y = (p: number) => M.t + (1 - (p - y0) / (y1 - y0)) * (H - M.t - M.b);
  const plotBottom = H - M.b;

  const svg = s('svg', { viewBox: `0 0 ${W} ${H}`, class: 'chart', role: 'img',
    'aria-label': 'Replay chart: NEURABRAIN price by minute, the liquidity removal, the LP rule firing 13 seconds later, and the -20% stop level that was never reached' });

  // grid and axes (recessive)
  const g = s('g', { class: 'grid' });
  for (let i = 0; i <= 4; i++) {
    const p = y0 + ((y1 - y0) * i) / 4;
    g.appendChild(s('line', { x1: M.l, x2: W - M.r, y1: y(p), y2: y(p) }));
    g.appendChild(s('text', { x: M.l - 8, y: y(p) + 4, 'text-anchor': 'end', class: 'axis' }, `$${(p * 1e6).toFixed(1)}µ`));
  }
  for (let t = Math.ceil(t0 / 600) * 600; t <= t1; t += 600) {
    g.appendChild(s('line', { x1: x(t), x2: x(t), y1: M.t, y2: plotBottom, class: 'v' }));
    g.appendChild(s('text', { x: x(t), y: plotBottom + 16, 'text-anchor': 'middle', class: 'axis' }, new Date(t * 1000).toISOString().slice(11, 16)));
  }
  g.appendChild(s('text', { x: M.l, y: H - 6, class: 'axis' }, 'Price in USD per token (µ = millionths of a dollar), CoinGecko minute candles'));
  svg.appendChild(g);

  // no-trade stretch after the last candle
  const last = d.candles.at(-1);
  if (last) {
    const lx = x(last[0] + 60);
    svg.appendChild(s('rect', { x: lx, y: M.t, width: Math.max(0, x(t1) - lx), height: plotBottom - M.t, class: 'quiet' }));
    svg.appendChild(s('line', { x1: lx, x2: x(t1), y1: y(last[4]), y2: y(last[4]), class: 'flat' }));
    svg.appendChild(s('text', { x: (lx + x(t1)) / 2, y: y(last[4]) - 10, 'text-anchor': 'middle', class: 'note' }, 'no trade after the removal: the price never moved'));
  }

  // stop level
  if (stopLevel !== null && d.stop_test) {
    svg.appendChild(s('line', { x1: x(Date.parse(d.events.find(e => e.kind === 'remove')?.block_timestamp ?? d.replay.from) / 1000), x2: x(t1), y1: y(stopLevel), y2: y(stopLevel), class: 'stopline' }));
    svg.appendChild(s('text', { x: W - M.r - 4, y: y(stopLevel) + 16, 'text-anchor': 'end', class: 'note' },
      `${MINUS}${d.stop_test.stop_pct}% stop level ${d.stop_test.triggered_at ? `hit at ${hhmmss(d.stop_test.triggered_at)}` : '· never reached'}`));
  }

  // candles
  const bw = Math.max(3, (x(60) - x(0)) * 0.6);
  const cg = s('g', { class: 'candles' });
  for (const c of d.candles) {
    const cx = x(c[0] + 30);
    const up = c[4] >= c[1];
    cg.appendChild(s('line', { x1: cx, x2: cx, y1: y(c[2]), y2: y(c[3]), class: 'wick' }));
    const top = y(Math.max(c[1], c[4])), bot = y(Math.min(c[1], c[4]));
    cg.appendChild(s('rect', { x: cx - bw / 2, y: top, width: bw, height: Math.max(1.5, bot - top), rx: 1, class: up ? 'up' : 'down' }));
  }
  svg.appendChild(cg);

  // liquidity events
  for (const e of d.events) {
    const ex = x(Date.parse(e.block_timestamp) / 1000);
    const cls = e.kind === 'remove' ? 'ev-remove' : 'ev-add';
    svg.appendChild(s('line', { x1: ex, x2: ex, y1: M.t - 6, y2: plotBottom, class: cls }));
    svg.appendChild(s('text', { x: ex - 6, y: M.t - 26, 'text-anchor': 'end', class: `label ${cls}` },
      `LP ${e.kind === 'remove' ? 'removed' : 'added'} ${usd(Number(e.volume_in_usd))}`));
    svg.appendChild(s('text', { x: ex - 6, y: M.t - 12, 'text-anchor': 'end', class: 'sub' }, `${hhmmss(e.block_timestamp)} · tx ${e.tx_hash.slice(0, 6)}…`));
  }

  // rule fired
  const f = d.lp_rule_first_fired;
  if (f) {
    const fx = x(Date.parse(f.at) / 1000);
    svg.appendChild(s('line', { x1: fx, x2: fx, y1: M.t - 6, y2: plotBottom, class: 'fired' }));
    svg.appendChild(s('text', { x: fx + 6, y: M.t - 26, class: 'label fired-t' }, `LP rule fired ${hhmmss(f.at)}`));
    svg.appendChild(s('text', { x: fx + 6, y: M.t - 12, class: 'sub' }, `+${f.seconds_after_block} s · ${f.value}% of reserve`));
  }

  // decision lane: every receipt the replay wrote
  const laneY = plotBottom + 40;
  svg.appendChild(s('text', { x: M.l - 8, y: laneY + 4, 'text-anchor': 'end', class: 'axis' }, 'decisions'));
  svg.appendChild(s('line', { x1: M.l, x2: W - M.r, y1: laneY, y2: laneY, class: 'lane' }));
  for (const t of d.ticks) for (const a of t.actions) {
    const ax = x(Date.parse(t.at) / 1000);
    const link = s('a', { href: `/r/${a.receipt_hash}`, 'data-link': '' });
    link.appendChild(s('rect', { x: ax - 4.5, y: laneY - 4.5, width: 9, height: 9, transform: `rotate(45 ${ax} ${laneY})`, class: `dec dec-${a.action}` },
      s('title', {}, `${hhmmss(t.at)} ${a.summary}`)));
    svg.appendChild(link);
  }

  // hover layer: crosshair and tooltip on the candles
  const cross = s('line', { y1: M.t, y2: plotBottom, class: 'cross', visibility: 'hidden' });
  svg.appendChild(cross);
  const tip = h('div', { class: 'chart-tip', hidden: true });
  const hit = s('rect', { x: M.l, y: M.t, width: W - M.l - M.r, height: plotBottom - M.t, fill: 'transparent' });
  svg.appendChild(hit);
  // On a phone the chart keeps a readable width and scrolls sideways; the tooltip stays put in the frame.
  const wrap = h('div', { class: 'chart-wrap' }, h('div', { class: 'chart-scroll' }, svg), tip,
    h('p', { class: 'chart-hint' }, 'Swipe sideways for the whole hour.'));
  const move = (ev: PointerEvent) => {
    const rect = svg.getBoundingClientRect();
    const px = ((ev.clientX - rect.left) / rect.width) * W;
    const t = t0 + ((px - M.l) / (W - M.l - M.r)) * (t1 - t0);
    const c = d.candles.find(k => t >= k[0] && t < k[0] + 60);
    cross.setAttribute('x1', String(px)); cross.setAttribute('x2', String(px)); cross.setAttribute('visibility', 'visible');
    tip.hidden = false;
    tip.textContent = c
      ? `${new Date(c[0] * 1000).toISOString().slice(11, 16)} UTC · open ${usd(c[1])} · high ${usd(c[2])} · low ${usd(c[3])} · close ${usd(c[4])} · volume ${usd(c[5])} [CoinGecko]`
      : `${new Date(t * 1000).toISOString().slice(11, 19)} UTC · no trade in this minute`;
    const frame = wrap.getBoundingClientRect();
    tip.style.left = `${Math.min(Math.max(0, ((ev.clientX - frame.left) / frame.width) * 100), 70)}%`;
  };
  hit.addEventListener('pointermove', move as EventListener);
  hit.addEventListener('pointerleave', () => { cross.setAttribute('visibility', 'hidden'); tip.hidden = true; });

  const legend = h('ul', { class: 'legend' },
    h('li', null, h('i', { class: 'k k-candle' }), 'Minute candles [CoinGecko OHLCV]'),
    h('li', null, h('i', { class: 'k k-remove' }), 'Liquidity removed [CoinGecko liquidity events]'),
    h('li', null, h('i', { class: 'k k-fired' }), 'LP rule fired [Ours]'),
    h('li', null, h('i', { class: 'k k-stop' }), `${MINUS}20% stop level [Ours]`),
    h('li', null, h('i', { class: 'k k-dec' }), 'A decision with a receipt (tap one)'));

  const table = h('table', { class: 'data-table' },
    h('thead', null, h('tr', null, ...['Minute (UTC)', 'Open', 'High', 'Low', 'Close', 'Volume'].map(t => h('th', null, t)))),
    h('tbody', null, ...d.candles.map(c => h('tr', null, h('td', null, new Date(c[0] * 1000).toISOString().slice(11, 16)),
      ...c.slice(1).map(v => h('td', { class: 'num' }, usd(v)))))));
  const details = h('details', { class: 'table-view' }, h('summary', null, 'Show the candles as a table'), h('div', { class: 'table-scroll' }, table));
  return h('figure', { class: 'figure' }, wrap, legend, details);
}
