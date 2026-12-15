// Shared types for the engine (builder A) and the pages (builder B). Spec v2 sections 5, 7 and 8.
// Plan types are inferred from the zod schema in src/engine/plan.ts and re-exported here.

export type Source = 'coingecko' | 'jupiter' | 'solana' | 'ours';
export type Mode = 'live' | 'dry-run' | 'replay';

/** Every fetched value travels in this envelope; nothing enters a decision without it (spec 5b step 1). */
export interface Envelope<T> {
  value: T;
  source: Source;
  /** Method and templated path, safe to show: "GET /onchain/networks/solana/pools/multi/{addresses}". */
  endpoint: string;
  /** The concrete path and query that was fetched (never contains a key), so anyone with a key can re-fetch. */
  request: string;
  fetched_at: string;
  /** The moment the value stands for. Live: same as fetched_at. Replay: the replay clock. */
  as_of: string;
  /** sha256 of the raw response body as received. */
  body_sha256: string;
  status: number;
  /** Display label where one source has two meanings, e.g. "Jupiter (Metis route)". */
  label?: string;
  note?: string;
}

export type FetchErrorKind = 'http' | 'timeout' | 'network' | 'schema' | 'budget' | 'not_recorded';
export interface FetchError {
  kind: FetchErrorKind;
  source: Source;
  endpoint: string;
  request: string;
  status?: number;
  message: string;
  at: string;
}
export type Fetched<T> = { ok: true; env: Envelope<T> } | { ok: false; error: FetchError };

/** A labelled number or object that went into a decision (receipt `inputs`). */
export interface ReceiptInput {
  name: string;
  value: unknown;
  source: Source;
  endpoint: string;
  fetched_at: string;
  as_of?: string;
  data_time?: string;
  body_sha256: string;
  label?: string;
  note?: string;
}

/** A number we computed (always source "ours"), with its formula. */
export interface Derived {
  name: string;
  value: string | number | null;
  source: 'ours';
  formula: string;
}

export type TriggerStatus = 'fired' | 'not_fired' | 'not_evaluated' | 'unavailable';

/** What a pure trigger returns (spec 5a): JSON in, {fired, value, threshold, evidence[]} out. */
export interface TriggerResult {
  rule_id: string;
  type: 'lp_removed' | 'sell_pressure' | 'exit_gap';
  status: TriggerStatus;
  fired: boolean;
  value: number | null;
  threshold: number;
  /** One plain sentence: what the rule sees now. */
  reason: string;
  evidence: ReceiptInput[];
  derived: Derived[];
  /** lp_removed only: event ids this firing would consume. */
  event_ids?: string[];
}

export type DecisionAction = 'sell' | 'skip' | 'alert';

export interface Receipt {
  v: 1;
  kind: 'decision';
  mode: Mode;
  step_id: string | null;
  rule_id: string;
  plan_sha256: string;
  decided_at: string;
  wallet: string;
  mint: string;
  pool: string;
  note?: string;
  /** Replay only: "REPLAY of real CoinGecko and Jupiter responses recorded <range>, pool <address>. ..." */
  banner?: string;
  inputs: ReceiptInput[];
  derived: Derived[];
  decision: {
    action: DecisionAction;
    amount_raw: string | null;
    min_out_raw: string | null;
    floor_usd: string | null;
    reason: string;
  };
}

/** REFUSED: the executor's own pre-send check said no (stale inputs, a worse rebuilt route); nothing was sent. */
export type StepState = 'PLANNED' | 'SENT' | 'CONFIRMED' | 'EXPIRED' | 'FAILED' | 'REFUSED' | 'SIMULATED' | 'PAPER' | 'DEVNET';

/** One line of the append-only JSONL step ledger (spec 5d). */
export interface StepLine {
  at: string;
  step_id: string;
  rule_id: string;
  state: StepState;
  mode: Mode;
  receipt_hash?: string;
  amount_raw?: string;
  min_out_raw?: string;
  /** Armed amount at the rule's first step; later steps sell from the same base. */
  armed_raw?: string;
  /** Event ids consumed by this step (lp_removed). */
  consumed_event_ids?: string[];
  signature?: string;
  last_valid_block_height?: number;
  note?: string;
}

export interface TickRuleLine {
  rule_id: string;
  status: TriggerStatus | 'cooldown' | 'done';
  value: number | null;
  threshold: number;
  reason: string;
}

/** One line per tick in ticks.jsonl (spec 5e: the tick summary is computed from these and the step ledger). */
export interface TickLine {
  tick: number;
  at: string;
  mode: Mode;
  plan_sha256: string;
  outcome: 'OK' | 'SKIPPED';
  skip_reason?: string;
  rules: TickRuleLine[];
  actions: { rule_id: string; action: DecisionAction; step_id: string | null; receipt_hash: string; summary: string }[];
  calls: { coingecko: number; jupiter: number; solana: number };
}
