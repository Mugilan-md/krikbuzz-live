import { SlidingWindowRateLimiter, type RateLimitResult } from '../auth/rateLimit.js';

/**
 * Small limiter interface so Phase 8 can swap in a Redis-backed implementation
 * without changing any route or service code.
 */
export interface RateLimiterStore {
  check(key: string): Promise<RateLimitResult>;
}

export class InMemoryRateLimiterStore implements RateLimiterStore {
  private readonly inner: SlidingWindowRateLimiter;

  constructor(maxRequests: number, windowMs: number, now?: () => number) {
    this.inner = new SlidingWindowRateLimiter(maxRequests, windowMs, now);
  }

  async check(key: string): Promise<RateLimitResult> {
    return this.inner.check(key);
  }
}
