// Wallet lookup for the headline view (spec 3a): CoinGecko wallet balances and PnL, one row per long-tail bag.
// Quotes are fetched separately, row by row (quote.ts), so rows fill in as Jupiter answers.
import { cgFetch, type FetchOpts } from '../lib/envelope.ts';
import { WalletBalances, WalletPnl, dec } from '../lib/schemas.ts';
import type { Envelope } from '../types.ts';
import type { Row, SourceRef, WalletResult } from './types.ts';

export const STABLES: Record<string, string> = {
  EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v: 'USDC',
  Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB: 'USDT',
  So11111111111111111111111111111111111111112: 'wrapped SOL',
};
export const MAX_ROWS = 5;
export const PNL_PAGE = 100;
export const MAX_PNL_PAGES = 3;
export const BALANCES_ENDPOINT = 'GET /onchain/wallets/{address}/balances';
export const PNL_ENDPOINT = 'GET /onchain/wallets/{address}/pnl';

export const ADDRESS_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

export const refOf = (e: Pick<Envelope<unknown>, 'source' | 'endpoint' | 'fetched_at' | 'label' | 'note'>): SourceRef =>
  ({ source: e.source, endpoint: e.endpoint, fetched_at: e.fetched_at, ...(e.label ? { label: e.label } : {}), ...(e.note ? { note: e.note } : {}) });

export class LookupError extends Error {
  code: 'upstream' | 'budget';
  constructor(code: 'upstream' | 'budget', message: string) { super(message); this.code = code; }
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export async function lookupWallet(wallet: string, opts: FetchOpts = {}): Promise<WalletResult> {
  const b = await cgFetch(`/onchain/wallets/${wallet}/balances?networks=solana`, BALANCES_ENDPOINT, WalletBalances, { ...opts, tag: 'page-wallet' });
  if (!b.ok) throw new LookupError(b.error.kind === 'budget' ? 'budget' : 'upstream', `CoinGecko wallet balances: ${b.error.message}`);
  const bal = b.env.value.data.attributes;
  const balRef = refOf(b.env);
  let excluded = 0, noPrice = 0;
  const candidates: Omit<Row, 'paid_usd' | 'avg_buy_price_usd' | 'refs'>[] = [];
  for (const x of bal.balances) {
    if (x.token_type !== 'spl') { if (x.token_type === 'native') excluded++; continue; }
    if (STABLES[x.address]) { excluded++; continue; }
    const price = dec(x.price_usd);
    const amount = dec(x.balance);
    if (price === null || amount === null || x.balance_raw === null || x.decimals === null) { noPrice++; continue; }
    const value = dec(x.value_usd);
    const shown = value ?? price * amount;
    if (!(shown > 0)) { noPrice++; continue; }
    candidates.push({ mint: x.address, symbol: x.symbol || x.address.slice(0, 4), name: String((x as Record<string, unknown>).name ?? x.symbol ?? ''),
      decimals: x.decimals, balance: x.balance ?? '0', balance_raw: x.balance_raw, price_usd: price, value_usd: value, shown_usd: shown,
      shown_source: value === null ? 'ours' : 'coingecko', total_reserve_usd: dec(x.total_reserve_in_usd) });
  }
  candidates.sort((a, b2) => b2.shown_usd - a.shown_usd);
  const top = candidates.slice(0, MAX_ROWS);

  // Cost: average_buy_price_usd from the PnL pages (100 tokens a page, up to 3). Absent on every page: received, not bought.
  const want = new Set(top.map(r => r.mint));
  const stats = new Map<string, number | null>();
  let pnlRef: SourceRef | null = null;
  let pages = 0;
  for (let page = 1; page <= MAX_PNL_PAGES && want.size > 0 && top.length > 0; page++) {
    const p = await cgFetch(`/onchain/wallets/${wallet}/pnl?networks=solana${page > 1 ? `&page=${page}` : ''}`, PNL_ENDPOINT, WalletPnl, { ...opts, tag: 'page-wallet' });
    if (!p.ok) {
      if (p.error.kind === 'budget') throw new LookupError('budget', `CoinGecko wallet PnL: ${p.error.message}`);
      break; // the cost column stays "unknown"; the rest of the row still stands
    }
    pages++;
    pnlRef = pnlRef ?? refOf(p.env);
    const list = p.env.value.data.attributes.token_stats;
    for (const t of list) if (want.has(t.address)) { stats.set(t.address, dec(t.average_buy_price_usd)); want.delete(t.address); }
    if (list.length < PNL_PAGE) break;
  }
  const rows: Row[] = top.map(r => {
    const avg = stats.get(r.mint) ?? null;
    const amount = Number(r.balance);
    return { ...r, avg_buy_price_usd: avg, paid_usd: avg !== null && avg > 0 ? avg * amount : null, refs: { balances: balRef, pnl: pages > 0 ? pnlRef : null } };
  });
  const totalHoldings = typeof bal.total_holdings === 'number' ? bal.total_holdings : bal.balances.length;
  const notListed = Math.max(0, totalHoldings - bal.balances.length);
  const notAnalysed = candidates.length - top.length + noPrice + notListed;
  const parts: string[] = [];
  if (notAnalysed > 0) {
    parts.push(noPrice === 0 ? `${plural(notAnalysed, 'more holding')} not analysed (smaller than the top ${MAX_ROWS})`
      : noPrice === notAnalysed ? `${plural(notAnalysed, 'more holding')} not analysed: ${notAnalysed === 1 ? 'it has no' : 'none of them has a'} CoinGecko price`
        : `${plural(notAnalysed, 'more holding')} not analysed; ${noPrice} of them ${noPrice === 1 ? 'has' : 'have'} no CoinGecko price`);
  }
  if (excluded > 0) parts.push(`${plural(excluded, 'SOL or stablecoin holding')} left out`);
  const { value: _v, ...balancesMeta } = b.env;
  return { wallet, fetched_at: b.env.fetched_at, balances_meta: { source: balancesMeta.source, endpoint: balancesMeta.endpoint,
    request: balancesMeta.request, fetched_at: balancesMeta.fetched_at, as_of: balancesMeta.as_of, body_sha256: balancesMeta.body_sha256, status: balancesMeta.status },
    rows, pnl_pages: pages,
    rest: { not_analysed: notAnalysed, no_price: noPrice, excluded_stables: excluded, sentence: parts.length ? `${parts.join('; ')}.` : '' } };
}
