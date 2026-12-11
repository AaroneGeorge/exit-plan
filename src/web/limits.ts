// Per-visitor limits and the site's daily CoinGecko cap (spec 3c). The same numbers on both hosts.
import type { Kind } from './api.ts';

/** Requests per IP: in any 10-minute window, and per UTC day. */
export const IP_LIMITS: Record<Kind, { per10min: number; perDay: number }> = {
  wallet: { per10min: 8, perDay: 40 },
  quote: { per10min: 15, perDay: 100 },
  bag: { per10min: 16, perDay: 80 },
  check: { per10min: 4, perDay: 20 },
};

/** Hard daily cap on CoinGecko calls made by the hosted site (the recorder and the agent have their own). */
export const SITE_DAILY_CAP = 3000;
/** Visitors stop here; the rest is kept for refreshing the stored examples. */
export const PUBLIC_DAILY_CAP = 2400;
/** All visitors together, per 10-minute window, so a burst from many addresses cannot spend the day in minutes. */
export const PUBLIC_CG_PER_10MIN = 300;

/**
 * The part of an address that stands for one visitor: an IPv4 address whole, an IPv6 address by its /64 network
 * (one home line or phone gets a whole /64, so rotating inside it must not reset the limits).
 */
export function ipKey(ip: string): string {
  const s = ip.trim().toLowerCase();
  if (!s.includes(':')) return s;
  if (s.includes('.')) return s.slice(s.lastIndexOf(':') + 1); // IPv4-mapped (::ffff:1.2.3.4)
  const [head, tail] = s.split('::');
  const h = head ? head.split(':') : [];
  const t = tail ? tail.split(':') : [];
  const groups = s.includes('::') ? [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill('0'), ...t] : h;
  return `${groups.slice(0, 4).map(g => (parseInt(g, 16) || 0).toString(16)).join(':')}::/64`;
}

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
