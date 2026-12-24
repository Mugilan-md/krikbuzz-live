export interface RateLimitResult {
  allowed: boolean;
  retryAfterSeconds: number;
  remaining: number;
}

export class SlidingWindowRateLimiter {
  private readonly hits = new Map<string, number[]>();
  private checksSincePrune = 0;

  constructor(
    private readonly maxRequests: number,
    private readonly windowMs: number,
    private readonly now: () => number = () => Date.now(),
    private readonly maxKeys = 10_000
  ) {}

  private prune(cutoff: number): void {
    for (const [k, list] of this.hits) {
      const active = list.filter((t) => t > cutoff);
      if (active.length === 0) {
        this.hits.delete(k);
      } else if (active.length !== list.length) {
        this.hits.set(k, active);
      }
    }
    while (this.hits.size >= this.maxKeys) {
      const oldestKey = this.hits.keys().next().value;
      if (oldestKey === undefined) break;
      this.hits.delete(oldestKey);
    }
  }

  get size(): number {
    return this.hits.size;
  }

  check(key: string): RateLimitResult {
    const ts = this.now();
    const cutoff = ts - this.windowMs;
    this.checksSincePrune += 1;
    if (this.checksSincePrune >= 256 || this.hits.size >= this.maxKeys) {
      this.checksSincePrune = 0;
      this.prune(cutoff);
    }

    const prev = this.hits.get(key) ?? [];
    const active = prev.filter((t) => t > cutoff);

    if (active.length >= this.maxRequests) {
      const oldest = active[0] ?? ts;
      const retryAfterMs = Math.max(1000, oldest + this.windowMs - ts);
      this.hits.set(key, active);
      return {
        allowed: false,
        retryAfterSeconds: Math.ceil(retryAfterMs / 1000),
        remaining: 0,
      };
    }

    active.push(ts);
    this.hits.set(key, active);
    return {
      allowed: true,
      retryAfterSeconds: 0,
      remaining: Math.max(0, this.maxRequests - active.length),
    };
  }
}
