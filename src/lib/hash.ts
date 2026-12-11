// Canonical JSON (sorted keys, no whitespace) and sha256, shared by receipts, plans and the fetch envelope.
import { createHash } from 'node:crypto';
import { canonicalJson } from './canonical.ts';

export { canonicalJson };

export function sha256Hex(s: string | Uint8Array): string {
  return createHash('sha256').update(s).digest('hex');
}

export const hashOf = (v: unknown) => sha256Hex(canonicalJson(v));
