// Devnet executor: when a sell step fires, it sends one Solana devnet transaction from the hot wallet that carries an
// SPL Memo anchoring the decision receipt. It does not swap (Jupiter has no devnet) and it never talks to mainnet:
// before sending it checks the RPC's genesis hash is devnet's and refuses otherwise. Decisions and prices are the same
// mainnet CoinGecko and Jupiter data the dry-run uses.
import { Connection, Keypair, PublicKey, Transaction, TransactionInstruction, sendAndConfirmTransaction } from '@solana/web3.js';
import bs58 from 'bs58';
import type { Executor, StepOrder } from './tick.ts';
import { preflight } from './executors.ts';
import { toTokens, USDC_DECIMALS } from './sizing.ts';

export const DEVNET_RPC = 'https://api.devnet.solana.com';
/** Genesis hash of Solana devnet. Mainnet-beta is 5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dpJdP. */
export const DEVNET_GENESIS = 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG';
export const MEMO_PROGRAM_ID = 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr';
/** Below this the wallet cannot pay a few memo fees (5,000 lamports each), so the executor refuses before sending. */
export const MIN_LAMPORTS = 100_000;
export const MAX_MEMO_BYTES = 500;
/** The env var the hot-wallet secret (base58, 64 bytes) is read from; bin/devnet-env.sh fills it from the secret store. */
export const KEY_ENV = 'EXITPLAN_DEVNET_KEY';

export const explorerTx = (sig: string) => `https://explorer.solana.com/tx/${sig}?cluster=devnet`;

/** What the executor needs from the chain; the real one wraps a web3.js Connection, tests pass a fake. */
export interface DevnetChain {
  readonly address: string;
  genesisHash(): Promise<string>;
  balanceLamports(): Promise<number>;
  /** Sends one memo transaction, waits for confirmation and returns its signature. */
  sendMemo(memo: string): Promise<string>;
}

const num = (raw: bigint, d: number) => {
  const s = toTokens(raw, d).toFixed(Math.min(d, 6));
  return s.includes('.') ? s.replace(/0+$/, '').replace(/\.$/, '') : s;
};

/** The memo line: the step, the full receipt hash, the amount the step would sell and its USDC minimum. */
export function devnetMemo(o: StepOrder): string {
  return `exit-plan v1 step=${o.step_id} receipt=${o.receipt_hash} sell=${num(o.amount_raw, o.decimals)} min_usdc=${num(o.min_out_raw, USDC_DECIMALS)}`;
}

export function devnetExecutor(chain: DevnetChain, now: () => Date = () => new Date()): Executor {
  return {
    kind: 'devnet',
    async execute(o: StepOrder) {
      const refuse = (reason: string) => ({ state: 'REFUSED' as const, note: `DEVNET: refused step ${o.step_id}: ${reason}. Nothing was signed or sent.` });
      const p = preflight(o, now());
      if (!p.ok) return refuse(p.reason);
      const genesis = await chain.genesisHash();
      if (genesis !== DEVNET_GENESIS) return refuse(`the RPC's genesis hash is ${genesis}, not Solana devnet's; this build only sends on devnet`);
      const bal = await chain.balanceLamports();
      if (bal < MIN_LAMPORTS) return refuse(`the hot wallet ${chain.address} holds ${bal} devnet lamports, below the ${MIN_LAMPORTS} needed for fees`);
      const memo = devnetMemo(o);
      if (Buffer.byteLength(memo) > MAX_MEMO_BYTES) return refuse(`the memo is ${Buffer.byteLength(memo)} bytes, over ${MAX_MEMO_BYTES}`);
      const sig = await chain.sendMemo(memo);
      return { state: 'DEVNET' as const, signature: sig,
        note: `DEVNET: step ${o.step_id} sent a devnet memo anchoring the decision receipt (${o.receipt_hash.slice(0, 16)}...): ${explorerTx(sig)} . `
          + `No tokens were sold: this is a devnet memo only (it records ${num(o.amount_raw, o.decimals)} tokens for at least `
          + `${num(o.min_out_raw, USDC_DECIMALS)} USDC); mainnet selling is not in this build.` };
    },
  };
}

/** Reads the hot-wallet secret from the environment and removes it from there. Errors never include the value. */
export function keypairFromEnv(env: NodeJS.ProcessEnv = process.env): Keypair {
  const v = env[KEY_ENV]?.trim();
  delete env[KEY_ENV];
  if (!v) throw new Error(`${KEY_ENV} is not set (run through bin/devnet-env.sh)`);
  let bytes: Uint8Array;
  try { bytes = bs58.decode(v); } catch { throw new Error(`${KEY_ENV} is not base58`); }
  if (bytes.length !== 64) throw new Error(`${KEY_ENV} decodes to ${bytes.length} bytes, expected 64`);
  return Keypair.fromSecretKey(bytes);
}

/** The real chain: a web3.js Connection to devnet and the hot wallet. */
export function web3DevnetChain(kp: Keypair, rpc = DEVNET_RPC): DevnetChain {
  const conn = new Connection(rpc, 'confirmed');
  const memoProgram = new PublicKey(MEMO_PROGRAM_ID);
  return {
    address: kp.publicKey.toBase58(),
    genesisHash: () => conn.getGenesisHash(),
    balanceLamports: () => conn.getBalance(kp.publicKey),
    async sendMemo(memo: string) {
      const tx = new Transaction().add(new TransactionInstruction({ programId: memoProgram,
        keys: [{ pubkey: kp.publicKey, isSigner: true, isWritable: false }], data: Buffer.from(memo, 'utf8') }));
      return sendAndConfirmTransaction(conn, tx, [kp], { commitment: 'confirmed' });
    },
  };
}
