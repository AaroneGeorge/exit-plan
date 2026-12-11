// Canonical JSON (sorted keys, no whitespace): the bytes a receipt hash is taken over. No Node imports, so the
// browser's receipt page runs exactly this code to recompute a hash (with Web Crypto).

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

/** sha256 hex of a string with Web Crypto (browsers, Workers and Node 22 all have crypto.subtle). */
export async function sha256HexWeb(s: string): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map(b => b.toString(16).padStart(2, '0')).join('');
}
