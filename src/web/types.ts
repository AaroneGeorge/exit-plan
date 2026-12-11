// What the page's API returns (spec 3). Shared by the server code and the browser code (types only).
import type { Receipt, Source, TickLine, TriggerStatus } from '../types.ts';
import type { RunSummary } from '../engine/store.ts';

/** Where a number came from, for the source badge (M12): hover or tap shows the endpoint and the fetch time. */
export interface SourceRef { source: Source; endpoint: string; fetched_at: string; label?: string; note?: string }

export interface Row {
  mint: string;
  symbol: string;
  name: string;
  decimals: number;
  balance: string;
  balance_raw: string;
  price_usd: number;
  /** CoinGecko value_usd, or null when CoinGecko returns a price but no value. */
  value_usd: number | null;
  /** What a wallet app shows: value_usd, or price x balance (ours) when value_usd is null. */
  shown_usd: number;
  shown_source: 'coingecko' | 'ours';
  /** average_buy_price_usd x balance (ours), or null: no buy history (received, not bought). */
  paid_usd: number | null;
  avg_buy_price_usd: number | null;
  /** CoinGecko total_reserve_in_usd: token-side reserve over its pools; never called the pool reserve. */
  total_reserve_usd: number | null;
  refs: { balances: SourceRef; pnl: SourceRef | null };
}

export interface WalletResult {
  /** The balances response's envelope fields (no body), so a check within a minute can reuse the balance with its provenance. */
  balances_meta?: { source: Source; endpoint: string; request: string; fetched_at: string; as_of: string; body_sha256: string; status: number };
  wallet: string;
  fetched_at: string;
  rows: Row[];
  /** "7 more holdings not analysed; 3 have no CoinGecko price" */
  rest: { not_analysed: number; no_price: number; excluded_stables: number; sentence: string };
  pnl_pages: number;
  /** Set when this is a stored example (or a fallback to one), with its fetch time. */
  stored?: { reason: 'example' | 'limit' | 'budget'; message: string };
  /** Whole-bag quotes, filled in for stored examples (live lookups fetch them row by row). */
  quotes?: Record<string, QuoteResult>;
}

export type QuoteResult =
  | { ok: true; mint: string; amount_raw: string; out_usdc: number; min_out_usdc: number; router: string | null;
      route: string[]; price_impact_pct: number | null; ref: SourceRef; ms: number }
  | { ok: false; mint: string; amount_raw: string; no_route: boolean; message: string; ms: number };

export interface LpStatus {
  pool: { address: string; name: string; dex: string | null; reserve_usd: number | null; ref: SourceRef } | null;
  /** One sentence, worded per DEX (spec 3a). */
  sentence: string;
  events_24h: { adds: number; removes: number; added_usd: number; removed_usd: number } | null;
  ref: SourceRef | null;
}

export interface SliceStep { pct: number; amount_raw: string; out_usdc: number | null; gap_pct: number | null; passed: boolean; note?: string }
export interface BagResult {
  mint: string;
  lp: LpStatus;
  /** Largest slice within 10% of the shown value: first passing size of 100, 50, 25, 10, 5, 2, 1%. */
  slice: { within_pct: number; steps: SliceStep[]; best: SliceStep | null; sentence: string; ref: SourceRef | null };
  /** A plain link to Jupiter's swap page for this pair. */
  sell_link: string;
}

export interface RuleView {
  rule_id: string;
  type: 'lp_removed' | 'sell_pressure' | 'exit_gap';
  sentence: string;
  status: TriggerStatus | 'cooldown' | 'done';
  value: number | null;
  threshold: number;
  reason: string;
  sources: SourceRef[];
}

export interface CheckResult {
  mode: 'dry-run';
  wallet: string;
  mint: string;
  pool: string;
  plan_text: string;
  plan_sha256: string;
  plan_sentences: string[];
  outcome: TickLine['outcome'];
  skip_reason?: string;
  rules: RuleView[];
  /** "would sell X% now for at least N USDC [Jupiter, Metis route]" / "nothing fired" / "skipped: <reason>" */
  verdict: { kind: 'sell' | 'alert' | 'nothing' | 'skipped'; sentence: string };
  receipts: { hash: string; receipt: Receipt; summary: string }[];
  calls: { coingecko: number; jupiter: number; solana: number };
  checked_at: string;
}

export interface SiteStatus {
  keyless: boolean;
  budget: { used: number; cap: number; public_cap: number; day: string };
  queue: { waiting: number; gap_ms: number };
  examples: { wallet: string; label: string; fetched_at: string | null }[];
  agent_wallet: string;
}

export interface AgentFeed {
  updated_at: string;
  mode: 'live' | 'dry-run';
  plan_sha256: string;
  plan_sentences: string[];
  wallet: string;
  summary: RunSummary;
  ticks: TickLine[];
  /** Receipt hashes the server holds, newest first. */
  receipts: string[];
  agent_wallet: { address: string; status: string };
}

export interface ReplayData {
  banner: string;
  attribution: string;
  fixture: string;
  pool: { address: string; name: string; dex: string; base_mint: string };
  replay: { from: string; to: string; tick_s: number };
  candles: [number, number, number, number, number, number][];
  events: { id: string; kind: string; block_timestamp: string; volume_in_usd: string | null; tx_hash: string; tx_from_address: string }[];
  lp_rule_first_fired: { at: string; value: number | null; receipt_hash: string | null; seconds_after_block: number | null } | null;
  stop_test: { stop_pct: number; reference_price_usd: number; stop_level_usd: number; triggered_at: string | null; sentence: string } | null;
  summary: RunSummary;
  ticks: TickLine[];
  receipts: Record<string, Receipt>;
  plan_sentences: string[];
}

export interface ApiError { error: string; code: 'bad_request' | 'limit' | 'budget' | 'keyless' | 'upstream' | 'not_found' | 'internal'; retry_after_s?: number }
