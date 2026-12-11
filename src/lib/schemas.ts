// zod schemas for every response the engine and the page read. Objects pass unknown keys through (APIs add
// fields); the fields we read are required and typed. Long decimal strings stay strings (SPIKE-1): parse with dec().
import { z } from 'zod';

export const DecStr = z.string().regex(/^-?\d+(\.\d+)?([eE][-+]?\d+)?$/, 'decimal string');
const NullableDec = DecStr.nullable();
const Address = z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/, 'base58 address');

// ---------- CoinGecko onchain ----------
export const TxCounts = z.object({
  buys: z.number().int().nonnegative(), sells: z.number().int().nonnegative(),
  buyers: z.number().int().nonnegative(), sellers: z.number().int().nonnegative(),
  unique_traders: z.number().int().nonnegative().nullable(), // null on some pools (seen 11 Dec)
}).passthrough();
export const WINDOWS = ['m5', 'm15', 'm30', 'h1', 'h6', 'h24'] as const;
export type WindowKey = typeof WINDOWS[number];

const RelId = z.object({ data: z.object({ id: z.string() }).passthrough().nullable() }).passthrough();
export const PoolData = z.object({
  id: z.string(),
  type: z.literal('pool'),
  attributes: z.object({
    address: Address,
    name: z.string(),
    pool_created_at: z.string().nullable(),
    reserve_in_usd: NullableDec,
    base_token_price_usd: NullableDec,
    quote_token_price_usd: NullableDec,
    locked_liquidity_percentage: NullableDec.optional(),
    transactions: z.record(z.enum(WINDOWS), TxCounts.nullable()).nullable(),
  }).passthrough(),
  relationships: z.object({ base_token: RelId, quote_token: RelId, dex: RelId }).passthrough(),
}).passthrough();
export type PoolData = z.infer<typeof PoolData>;
export const PoolsMulti = z.object({ data: z.array(PoolData) }).passthrough();
export type PoolsMulti = z.infer<typeof PoolsMulti>;

export const LiquidityEvent = z.object({
  id: z.string(),
  type: z.literal('liquidity_event'),
  attributes: z.object({
    block_number: z.number().int(),
    block_timestamp: z.string(),
    tx_hash: z.string(),
    tx_from_address: z.string(),
    kind: z.enum(['add', 'remove']),
    base_token_address: z.string(),
    base_token_amount: DecStr,
    quote_token_address: z.string(),
    quote_token_amount: DecStr,
    volume_in_usd: NullableDec,
  }).passthrough(),
}).passthrough();
export type LiquidityEvent = z.infer<typeof LiquidityEvent>;
export const LiquidityEvents = z.object({
  data: z.array(LiquidityEvent),
  meta: z.object({ next_cursor: z.string().nullable() }).passthrough().optional(),
}).passthrough();
export type LiquidityEvents = z.infer<typeof LiquidityEvents>;

export const TokenPools = z.object({ data: z.array(PoolData) }).passthrough();

const WalletBalance = z.object({
  network: z.string(), address: z.string(), token_type: z.string(),
  symbol: z.string().nullable(), decimals: z.number().int().nullable(),
  balance_raw: z.string().nullable(), balance: z.string().nullable(),
  price_usd: NullableDec, value_usd: NullableDec, total_reserve_in_usd: NullableDec,
}).passthrough();
export const WalletBalances = z.object({
  data: z.object({ attributes: z.object({ wallet_address: z.string(), balances: z.array(WalletBalance) }).passthrough() }).passthrough(),
}).passthrough();

const TokenStat = z.object({
  address: z.string(), symbol: z.string().nullable(), decimals: z.number().int().nullable(),
  average_buy_price_usd: NullableDec, total_buy_token_amount: NullableDec, total_buy_usd: NullableDec,
}).passthrough();
export const WalletPnl = z.object({
  data: z.object({ attributes: z.object({ token_stats: z.array(TokenStat) }).passthrough() }).passthrough(),
}).passthrough();

// ---------- Jupiter swap v2 ----------
const RawAmount = z.string().regex(/^\d+$/, 'raw integer amount');
export const JupQuoteCore = z.object({
  inputMint: Address, outputMint: Address,
  inAmount: RawAmount, outAmount: RawAmount, otherAmountThreshold: RawAmount,
  slippageBps: z.number().int(), priceImpactPct: z.union([z.string(), z.number()]).nullable().optional(),
  routePlan: z.array(z.object({ swapInfo: z.object({ label: z.string().optional(), ammKey: z.string().optional() }).passthrough() }).passthrough()),
}).passthrough();
export const JupOrder = JupQuoteCore.extend({ router: z.string().nullable().optional() }).passthrough();
export type JupOrder = z.infer<typeof JupOrder>;
const Ix = z.object({ programId: Address, accounts: z.array(z.unknown()), data: z.string() }).passthrough();
export const JupBuild = JupQuoteCore.extend({
  swapInstruction: Ix,
  computeBudgetInstructions: z.array(Ix),
  setupInstructions: z.array(Ix),
  otherInstructions: z.array(Ix).optional(),
  cleanupInstruction: Ix.nullable().optional(),
  addressesByLookupTableAddress: z.record(z.array(z.string())).nullable().optional(),
  blockhashWithMetadata: z.unknown(),
}).passthrough();
export type JupBuild = z.infer<typeof JupBuild>;

// ---------- Solana RPC ----------
export const RpcTokenAccounts = z.object({
  result: z.object({
    context: z.object({ slot: z.number() }).passthrough(),
    value: z.array(z.object({
      pubkey: Address,
      account: z.object({
        owner: Address,
        data: z.object({ parsed: z.object({ info: z.object({
          mint: Address, owner: Address,
          tokenAmount: z.object({ amount: RawAmount, decimals: z.number().int() }).passthrough(),
        }).passthrough() }).passthrough() }).passthrough(),
      }).passthrough(),
    }).passthrough()),
  }).passthrough(),
}).passthrough();
export type RpcTokenAccounts = z.infer<typeof RpcTokenAccounts>;

/** Parses a CoinGecko decimal string. null and '' stay null ("unknown is not zero", spec 5c). */
export function dec(s: string | number | null | undefined): number | null {
  if (s === null || s === undefined || s === '') return null;
  const n = typeof s === 'number' ? s : Number(s);
  return Number.isFinite(n) ? n : null;
}

/** CoinGecko token id "solana_<mint>" to the mint. */
export const mintOfId = (id: string | undefined | null) => (id ?? '').replace(/^solana_/, '');
