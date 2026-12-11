// Per-visitor limits and the site's daily CoinGecko cap (spec 3c). The same numbers on both hosts.
import type { Kind } from './api.ts';

/** Requests per IP: in any 10-minute window, and per UTC day. */
export const IP_LIMITS: Record<Kind, { per10min: number; perDay: number }> = {
  wallet: { per10min: 8, perDay: 40 },
  quote: { per10min: 90, perDay: 600 },
  bag: { per10min: 16, perDay: 80 },
  check: { per10min: 4, perDay: 20 },
};

/** Hard daily cap on CoinGecko calls made by the hosted site (the recorder and the agent have their own). */
export const SITE_DAILY_CAP = 3000;
/** Visitors stop here; the rest is kept for refreshing the stored examples. */
export const PUBLIC_DAILY_CAP = 2400;

export const utcDay = (d = new Date()) => d.toISOString().slice(0, 10);

/** In-memory fixed-window limiter (the Node host; the Worker keeps the same counts in its Durable Object). */
export class MemoryLimiter {
  private m = new Map<string, { w: number; n: number; day: string; d: number }>();
  hit(ip: string, kind: Kind, now = Date.now()): { ok: true } | { ok: false; message: string; retry_after_s: number } {
    const lim = IP_LIMITS[kind];
    const k = `${kind}:${ip}`;
    const w = Math.floor(now / 600_000);
    const day = utcDay(new Date(now));
    const s = this.m.get(k) ?? { w, n: 0, day, d: 0 };
    if (s.w !== w) { s.w = w; s.n = 0; }
    if (s.day !== day) { s.day = day; s.d = 0; }
    if (s.d >= lim.perDay) return { ok: false, message: `Daily limit reached for this kind of request (${lim.perDay} a day per visitor).`, retry_after_s: 3600 };
    if (s.n >= lim.per10min) return { ok: false, message: `Too many requests: ${lim.per10min} per 10 minutes per visitor.`, retry_after_s: Math.ceil(((w + 1) * 600_000 - now) / 1000) };
    s.n++; s.d++;
    this.m.set(k, s);
    return { ok: true };
  }
}
