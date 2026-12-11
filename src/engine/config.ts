// Tuned numbers (spec 5c "Two sources agree", 13 "the rule that fires live"), written by `npm run thresholds`
// from the recorder's data. Missing file or pool: the spec default.
import { existsSync, readFileSync } from 'node:fs';
import { DEFAULT_PRICE_TOLERANCE_PCT } from './gate.ts';

export const thresholdsFile = () => new URL('../../config/thresholds.json', import.meta.url).pathname;

export interface Thresholds {
  computed_at: string;
  price_tolerance_pct: { default: number; by_pool: Record<string, { pct: number; samples: number; p95_diff_pct: number | null; reason: string }> };
  lp_removed_demo_pct?: { value: number | null; reason: string };
}

export function loadThresholds(file = thresholdsFile()): Thresholds | null {
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null;
}

export function toleranceFor(t: Thresholds | null): (pool: string) => number {
  return pool => t?.price_tolerance_pct.by_pool[pool]?.pct ?? t?.price_tolerance_pct.default ?? DEFAULT_PRICE_TOLERANCE_PCT;
}
