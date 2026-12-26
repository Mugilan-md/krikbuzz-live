/**
 * Bounded in-memory TTL cache with single-flight request coalescing.
 * - Multiple concurrent callers for the same key share ONE underlying loader promise.
 * - Invalidated immediately on new ball commits via `invalidatePrefix` / `clear`.
 * - Bounded `maxEntries` with FIFO eviction so memory stays strictly flat.
 */

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

export class CoalescingTtlCache<T = unknown> {
  private readonly entries = new Map<string, CacheEntry<T>>();
  private readonly inFlight = new Map<string, Promise<T>>();
  private readonly now: () => number;
  private readonly maxEntries: number;

  constructor(options: { maxEntries?: number; now?: () => number } = {}) {
    this.maxEntries = options.maxEntries ?? 128;
    this.now = options.now ?? (() => Date.now());
  }

  get size(): number {
    return this.entries.size;
  }

  async getOrLoad(key: string, ttlMs: number, loader: () => Promise<T>): Promise<T> {
    const ts = this.now();
    const cached = this.entries.get(key);
    if (cached && cached.expiresAt > ts) {
      return cached.value;
    }

    const existing = this.inFlight.get(key);
    if (existing) {
      return existing;
    }

    const promise = loader()
      .then((value) => {
        if (this.entries.size >= this.maxEntries) {
          const oldest = this.entries.keys().next().value;
          if (oldest !== undefined) this.entries.delete(oldest);
        }
        this.entries.set(key, { value, expiresAt: this.now() + ttlMs });
        return value;
      })
      .finally(() => {
        this.inFlight.delete(key);
      });

    this.inFlight.set(key, promise);
    return promise;
  }

  invalidate(key: string): void {
    this.entries.delete(key);
  }

  invalidatePrefix(prefix: string): void {
    for (const k of this.entries.keys()) {
      if (k.startsWith(prefix)) {
        this.entries.delete(k);
      }
    }
  }

  clear(): void {
    this.entries.clear();
  }
}

/** Shared server response caches (all invalidated immediately on ball commit). */
export const responseCache = new CoalescingTtlCache<unknown>({ maxEntries: 128 });
export const askCache = new CoalescingTtlCache<unknown>({ maxEntries: 128 });

/**
 * Bounded in-memory ring buffer of recent ball payloads per match.
 * Eliminates repeated DB reads for recent `/balls?since=N` loads while keeping
 * memory strictly capped (max 300 balls × 16 matches ≈ <2 MB worst case).
 */
export class RecentBallBuffer<T extends { seq: number }> {
  private readonly buffers = new Map<string, T[]>();
  private readonly maxBalls: number;
  private readonly maxMatches: number;

  constructor(options: { maxBalls?: number; maxMatches?: number } = {}) {
    this.maxBalls = options.maxBalls ?? 300;
    this.maxMatches = options.maxMatches ?? 16;
  }

  push(matchId: string, ball: T): void {
    let list = this.buffers.get(matchId);
    if (!list) {
      if (this.buffers.size >= this.maxMatches) {
        const oldestKey = this.buffers.keys().next().value;
        if (oldestKey !== undefined) this.buffers.delete(oldestKey);
      }
      list = [];
      this.buffers.set(matchId, list);
    }
    const last = list[list.length - 1];
    if (last && ball.seq <= last.seq) {
      // Ignore duplicates or reset if out of order
      if (ball.seq === last.seq) return;
      list.length = 0;
    }
    list.push(ball);
    if (list.length > this.maxBalls) {
      list.splice(0, list.length - this.maxBalls);
    }
  }

  getLatest(matchId: string): T | null {
    const list = this.buffers.get(matchId);
    if (!list || list.length === 0) return null;
    return list[list.length - 1] ?? null;
  }

  getSince(matchId: string, since: number, expectedLastSeq: number): T[] | null {
    const list = this.buffers.get(matchId);
    if (!list || list.length === 0) return null;
    const first = list[0]!;
    const last = list[list.length - 1]!;
    if (last.seq !== expectedLastSeq) return null;
    if (since < first.seq - 1) return null;
    if (since >= last.seq) return [];
    // Binary search or linear scan on tiny <=300 array
    let start = 0;
    while (start < list.length && list[start]!.seq <= since) {
      start += 1;
    }
    return list.slice(start);
  }

  clear(matchId?: string): void {
    if (matchId) {
      this.buffers.delete(matchId);
    } else {
      this.buffers.clear();
    }
  }
}

export const recentBallBuffer = new RecentBallBuffer<{ seq: number } & Record<string, unknown>>({
  maxBalls: 300,
  maxMatches: 16,
});

export function invalidateMatchCaches(matchId: string): void {
  responseCache.invalidate('matches:list');
  responseCache.invalidate(`state:${matchId}`);
  responseCache.invalidate(`leaderboard:${matchId}`);
  responseCache.invalidatePrefix(`balls:${matchId}:`);
  responseCache.invalidatePrefix(`summary:${matchId}:`);
  askCache.invalidatePrefix(`ask:${matchId}:`);
}
