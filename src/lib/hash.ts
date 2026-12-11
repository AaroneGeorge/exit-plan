// Canonical JSON (sorted keys, no whitespace) and sha256, shared by receipts, plans and the fetch envelope.
import { createHash } from 'node:crypto';

export function sha256Hex(s: string | Uint8Array): string {
  return createHash('sha256').update(s).digest('hex');
}

/** Deterministic JSON: object keys sorted, arrays kept in order, undefined fields dropped. */
export function canonicalJson(v: unknown): string {
  if (v === null || typeof v !== 'object') {
    if (typeof v === 'number' && !Number.isFinite(v)) throw new Error('canonicalJson: non-finite number');
    if (typeof v === 'bigint') throw new Error('canonicalJson: bigint (store raw amounts as strings)');
    return JSON.stringify(v);
  }
  if (Array.isArray(v)) return '[' + v.map(x => (x === undefined ? 'null' : canonicalJson(x))).join(',') + ']';
  const o = v as Record<string, unknown>;
  const keys = Object.keys(o).filter(k => o[k] !== undefined).sort();
  return '{' + keys.map(k => JSON.stringify(k) + ':' + canonicalJson(o[k])).join(',') + '}';
}

export const hashOf = (v: unknown) => sha256Hex(canonicalJson(v));
