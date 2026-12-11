import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { runReplay } from '../src/replay/run.ts';
import { loadFixture } from '../src/replay/fixture.ts';
import { RunDir, receiptHash } from '../src/engine/ledger.ts';

describe('replay of the NEURABRAIN fixture (keyless)', () => {
  it('the committed fixture parses and carries attribution and raw-body hashes', () => {
    const { fx } = loadFixture();
    expect(fx.attribution).toMatch(/Data provided by CoinGecko/);
    expect(fx.events).toHaveLength(1);
    expect(fx.events[0].attributes.kind).toBe('remove');
    expect(fx.sources.trades.length).toBeGreaterThan(0);
    expect(fx.quotes).toHaveLength(0);
  });
  it('lp-pull fires on the first poll after the real $38,130 removal; a -20% price stop never does', async () => {
    const lines: string[] = [];
    const s = await runReplay({ out: l => lines.push(l) });
    expect(s.lp_rule_first_fired).toMatchObject({ at: '2026-12-10T09:51:00.000Z' });
    expect(s.lp_rule_first_fired!.value).toBeGreaterThan(50);
    expect(s.lp_rule_first_fired!.seconds_after_block).toBe(13);
    expect(s.stop_test?.triggered_at).toBeNull();
    expect(lines[0]).toMatch(/^REPLAY of real CoinGecko responses/);
    const run = new RunDir(new URL('../runs/replay/neurabrain/', import.meta.url).pathname);
    // Paper only: nothing sent; every decision has a receipt whose file name is its hash and which carries the banner.
    expect(run.steps().filter(x => x.state === 'SENT')).toHaveLength(0);
    const ticks = run.ticks();
    expect(ticks.every(t => t.mode === 'replay')).toBe(true);
    const first = ticks.flatMap(t => t.actions)[0];
    const r = JSON.parse(readFileSync(`${run.dir}receipts/${first.receipt_hash}.json`, 'utf8'));
    expect(receiptHash(r)).toBe(first.receipt_hash);
    expect(r.banner).toMatch(/No transactions were sent/);
    expect(r.decision.reason).toMatch(/not priced/);
    expect(r.inputs.find((i: any) => i.name === 'reserve_in_usd').note).toMatch(/full histories checked/);
  });
  it('is deterministic: two runs give the same receipts', async () => {
    const a = await runReplay({ out: () => {} });
    const b = await runReplay({ out: () => {} });
    expect(a.lp_rule_first_fired!.receipt_hash).toBe(b.lp_rule_first_fired!.receipt_hash);
  });
});
