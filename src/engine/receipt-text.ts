// Plain-text view of a receipt for the terminal: every number with its source badge, endpoint and time (M12).
import type { Receipt } from '../types.ts';

const BADGE: Record<string, string> = { coingecko: 'CoinGecko', jupiter: 'Jupiter', solana: 'Solana', ours: 'Ours' };
const show = (v: unknown) => (typeof v === 'string' ? (v.length > 60 ? `${v.slice(0, 57)}...` : v) : JSON.stringify(v));

export function receiptText(r: Receipt, hash: string): string[] {
  const out = [`receipt ${hash}  (${r.mode}, ${r.decision.action.toUpperCase()}, rule ${r.rule_id}${r.step_id ? `, step ${r.step_id}` : ''}, decided ${r.decided_at})`];
  if (r.banner) out.push(`  ${r.banner}`);
  for (const i of r.inputs) {
    const v = i.name === 'liquidity_event' && typeof i.value === 'object' && i.value
      ? `${(i.value as any).kind} $${Number((i.value as any).volume_in_usd).toFixed(2)} tx ${String((i.value as any).tx_hash).slice(0, 12)}... at ${i.data_time}`
      : show(i.value);
    out.push(`  ${i.name} = ${v}  [${i.label ?? BADGE[i.source]}: ${i.endpoint}, fetched ${i.fetched_at}${i.as_of ? `, as of ${i.as_of}` : ''}]`);
  }
  for (const d of r.derived) out.push(`  ${d.name} = ${show(d.value)}  [Ours: ${d.formula}]`);
  out.push(`  decision: ${r.decision.reason}`);
  if (r.decision.amount_raw) out.push(`  amount_raw ${r.decision.amount_raw}, min_out_raw ${r.decision.min_out_raw}, floor $${r.decision.floor_usd}`);
  return out;
}
