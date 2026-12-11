// Example wallets for "Try an example" (spec 3, SPIKE-8): real public wallets holding thin long-tail bags. Re-picked on
// filming day if their gaps have closed. The server refreshes and stores their results, so the page always shows something.
export const EXAMPLES = [
  { wallet: 'GELC1pQXrrEDvJc9YVcKVQo7LQogCZVCma7oC8rDFghS', label: 'LINDY holder', note: 'holds about 42% of LINDY (Meteora DAMM v2 pool)' },
  { wallet: 'ArTbfyWWNBLkDhU2ar8RBEPDHkEv6jVWJTwxjDnVYnMX', label: 'MER holder', note: 'holds about 10% of MER' },
] as const;

export const isExample = (w: string) => EXAMPLES.some(e => e.wallet === w);
