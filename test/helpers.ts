import { readFileSync } from 'node:fs';
import type { Envelope } from '../src/types.ts';
import { sha256Hex } from '../src/lib/hash.ts';

/** Loads a spike sample ({request, status, body}) and wraps its body in an envelope, as the fetcher would. */
export function sample<T = any>(name: string, source: Envelope<T>['source'] = 'coingecko', fetched_at = '2026-12-11T10:15:00.000Z'): Envelope<T> {
  const s = JSON.parse(readFileSync(new URL(`../spike/samples/${name}`, import.meta.url), 'utf8'));
  const text = JSON.stringify(s.body);
  return { value: s.body, source, endpoint: s.request.replace(/\?.*$/, ''), request: s.request, fetched_at, as_of: fetched_at,
    body_sha256: sha256Hex(text), status: s.status };
}
