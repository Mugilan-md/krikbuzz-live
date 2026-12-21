export interface RateLimitResult {
  allowed: boolean;
  retryAfterSeconds: number;
  remaining: number;
}

export class SlidingWindowRateLimiter {
  private readonly hits = new Map<string, number[]>();

  constructor(
    private readonly maxRequests: number,
    private readonly windowMs: number,
    private readonly now: () => number = () => Date.now()
  ) {}

  check(key: string): RateLimitResult {
    const ts = this.now();
    const cutoff = ts - this.windowMs;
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
