// Devnet executor: memo content, refusals (pre-send check, wrong cluster, empty wallet), and that the engine treats a
// devnet step as done. The chain is a fake; nothing here touches the network.
import { describe, expect, it } from 'vitest';
import { Keypair } from '@solana/web3.js';
import bs58 from 'bs58';
import type { StepOrder } from '../src/engine/tick.ts';
import { DEVNET_GENESIS, devnetExecutor, devnetMemo, keypairFromEnv, KEY_ENV, MAX_MEMO_BYTES, type DevnetChain } from '../src/engine/devnet.ts';
import { DONE_STATES } from '../src/engine/store.ts';

const T0 = Date.parse('2026-12-15T12:00:00Z');
const HASH = 'ab'.repeat(32);
const order = (over: Partial<StepOrder> = {}): StepOrder => ({ step_id: 'demo:lp-pull:1', rule_id: 'lp-pull', mint: 'L1NDYkXzdVm5VYNC58SUuZJWKkGfg3RQGaAfxSQQar6',
  decimals: 6, wallet: 'GELC1pQXrrEDvJc9YVcKVQo7LQogCZVCma7oC8rDFghS', amount_raw: 1_234_567_890n, min_out_raw: 5_250_000n, receipt_hash: HASH,
  memo: 'm', oldest_as_of: new Date(T0).toISOString(), ...over });

function fakeChain(over: Partial<{ genesis: string; lamports: number }> = {}) {
  const sent: string[] = [];
  const chain: DevnetChain = {
    address: 'HX9msva8jJaJpgNy1iztP19GNZRB3agzTvevrDsRKrid',
    genesisHash: async () => over.genesis ?? DEVNET_GENESIS,
    balanceLamports: async () => over.lamports ?? 1_000_000_000,
    sendMemo: async m => { sent.push(m); return 'SiG' + sent.length; },
  };
  return { chain, sent };
}
const at = (ms: number) => () => new Date(T0 + ms);

describe('devnet executor', () => {
  it('builds a compact memo with the step, the full receipt hash, the amount and the USDC minimum', () => {
    const m = devnetMemo(order());
    expect(m).toBe(`exit-plan v1 step=demo:lp-pull:1 receipt=${HASH} sell=1234.56789 min_usdc=5.25`);
    expect(Buffer.byteLength(m)).toBeLessThan(MAX_MEMO_BYTES);
  });

  it('sends one memo on devnet and returns a done DEVNET state with the signature and an explorer link', async () => {
    const { chain, sent } = fakeChain();
    const r = await devnetExecutor(chain, at(10_000)).execute(order());
    expect(sent).toEqual([devnetMemo(order())]);
    expect(r.state).toBe('DEVNET');
    expect(r.signature).toBe('SiG1');
    expect(r.note).toContain('https://explorer.solana.com/tx/SiG1?cluster=devnet');
    expect(r.note).toMatch(/No tokens were sold/);
    expect(r.note).toMatch(/mainnet selling is not in this build/);
    expect(DONE_STATES).toContain('DEVNET');
  });

  it('refuses without sending when the pre-send check fails (inputs too old)', async () => {
    const { chain, sent } = fakeChain();
    const r = await devnetExecutor(chain, at(120_000)).execute(order());
    expect(r.state).toBe('REFUSED');
    expect(r.note).toMatch(/120 s old/);
    expect(r.note).toMatch(/Nothing was signed or sent/);
    expect(sent).toEqual([]);
  });

  it('refuses without sending when the RPC is not devnet (mainnet genesis)', async () => {
    const { chain, sent } = fakeChain({ genesis: '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dpJdP' });
    const r = await devnetExecutor(chain, at(10_000)).execute(order());
    expect(r.state).toBe('REFUSED');
    expect(r.note).toMatch(/not Solana devnet/);
    expect(sent).toEqual([]);
  });

  it('refuses without sending when the wallet cannot pay fees', async () => {
    const { chain, sent } = fakeChain({ lamports: 4_000 });
    const r = await devnetExecutor(chain, at(10_000)).execute(order());
    expect(r.state).toBe('REFUSED');
    expect(r.note).toMatch(/4000 devnet lamports/);
    expect(sent).toEqual([]);
  });

  it('reads the wallet secret from the environment, drops it there, and never puts it in an error', () => {
    const kp = Keypair.generate();
    const env: NodeJS.ProcessEnv = { [KEY_ENV]: bs58.encode(kp.secretKey) };
    expect(keypairFromEnv(env).publicKey.toBase58()).toBe(kp.publicKey.toBase58());
    expect(env[KEY_ENV]).toBeUndefined();
    const bad = bs58.encode(kp.secretKey.slice(0, 32));
    let msg = '';
    try { keypairFromEnv({ [KEY_ENV]: bad }); } catch (e) { msg = (e as Error).message; }
    expect(msg).toMatch(/32 bytes, expected 64/);
    expect(msg).not.toContain(bad);
    expect(() => keypairFromEnv({})).toThrow(/not set/);
  });
});
