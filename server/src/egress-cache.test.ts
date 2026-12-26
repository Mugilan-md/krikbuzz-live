import { describe, expect, it } from 'vitest';
import { classifySqlLabel, DbEgressTracker } from './db/egress.js';
import {
  askCache,
  CoalescingTtlCache,
  invalidateMatchCaches,
  RecentBallBuffer,
  responseCache,
} from './services/cache.js';
import { sweepUnscoredPredictions } from './services/predictions.js';
import type { DbPool } from './db/pool.js';

describe('Egress tracker & coalescing TTL cache', () => {
  it('coalesces 50 concurrent callers into a single loader call and respects TTL', async () => {
    let now = 1_000_000;
    const cache = new CoalescingTtlCache<number>({ maxEntries: 10, now: () => now });
    let loads = 0;

    const loader = async () => {
      loads += 1;
      await new Promise((r) => setTimeout(r, 15));
      return loads;
    };

    const results = await Promise.all(
      Array.from({ length: 50 }, () => cache.getOrLoad('state:demo', 5_000, loader))
    );
    expect(loads).toBe(1);
    expect(results.every((r) => r === 1)).toBe(true);

    // Within TTL: returns cached without re-loading
    const hit = await cache.getOrLoad('state:demo', 5_000, loader);
    expect(hit).toBe(1);
    expect(loads).toBe(1);

    // After TTL expires: reloads
    now += 6_000;
    const refreshed = await cache.getOrLoad('state:demo', 5_000, loader);
    expect(refreshed).toBe(2);
    expect(loads).toBe(2);
  });

  it('invalidates all match caches immediately on new ball commit', async () => {
    await responseCache.getOrLoad('matches:list', 60_000, async () => ['v1']);
    await responseCache.getOrLoad('state:demo', 60_000, async () => ({ seq: 1 }));
    await responseCache.getOrLoad('leaderboard:demo', 60_000, async () => []);
    await responseCache.getOrLoad('balls:demo:100', 60_000, async () => []);
    await responseCache.getOrLoad('summary:demo:latest', 60_000, async () => null);
    await askCache.getOrLoad('ask:demo:score', 60_000, async () => ({ answer: '1/0' }));

    invalidateMatchCaches('demo');

    const freshState = await responseCache.getOrLoad('state:demo', 60_000, async () => ({ seq: 2 }));
    expect(freshState).toEqual({ seq: 2 });
    const freshAsk = await askCache.getOrLoad('ask:demo:score', 60_000, async () => ({ answer: '5/0' }));
    expect(freshAsk).toEqual({ answer: '5/0' });
  });

  it('classifies SQL labels without leaking parameters or row data', () => {
    expect(classifySqlLabel('SELECT 1')).toBe('keepwarm_ping');
    expect(classifySqlLabel('SELECT * FROM balls WHERE match_id = $1 AND seq > $2')).toBe('balls_since');
    expect(classifySqlLabel('SELECT 1 FROM predictions WHERE scored = FALSE LIMIT 1')).toBe('predictions_unscored');

    let now = 0;
    const tracker = new DbEgressTracker(() => now);
    const sampleRows = Array.from({ length: 50 }, (_, i) => ({
      id: String(i),
      seq: i + 1,
      commentary: 'SECRET_ROW_TEXT_NEVER_EXPOSED',
    }));
    tracker.record('SELECT id, seq FROM balls WHERE match_id = $1 AND seq > $2', sampleRows);
    now = 3_600_000; // 1 hour
    const summary = tracker.getSummary(10);
    expect(summary.totalCalls).toBe(1);
    expect(summary.top[0]?.label).toBe('balls_since');
    expect(summary.top[0]?.bytesPerHour).toBeGreaterThan(0);
    expect(summary.top[0]?.mbPerDay).toBeGreaterThan(0);
    expect(JSON.stringify(summary)).not.toContain('SECRET_ROW_TEXT_NEVER_EXPOSED');
  });

  it('sweepUnscoredPredictions skips heavy GROUP BY scan when nothing is unscored', async () => {
    const queries: string[] = [];
    const mockPool = {
      query: async (sql: string) => {
        queries.push(sql);
        return { rows: [] };
      },
    } as unknown as DbPool;

    const res = await sweepUnscoredPredictions(mockPool, 5);
    expect(res).toEqual({ scoredOvers: 0, scoredPredictions: 0, voidedPredictions: 0 });
    expect(queries).toHaveLength(1);
    expect(queries[0]).toContain('SELECT 1 FROM predictions WHERE scored = FALSE LIMIT 1');
  });

  it('RecentBallBuffer serves covered ranges from RAM and falls back when older or stale', () => {
    const buf = new RecentBallBuffer<{ seq: number; runs: number }>({ maxBalls: 5, maxMatches: 2 });
    for (let seq = 1; seq <= 8; seq += 1) {
      buf.push('demo', { seq, runs: seq % 4 });
    }
    // Buffer retains seq 4..8
    expect(buf.getLatest('demo')?.seq).toBe(8);
    expect(buf.getSince('demo', 2, 8)).toBeNull(); // older than buffer
    expect(buf.getSince('demo', 5, 9)).toBeNull(); // stale compared to expectedLastSeq
    expect(buf.getSince('demo', 5, 8)?.map((b) => b.seq)).toEqual([6, 7, 8]);
    expect(buf.getSince('demo', 3, 8)?.map((b) => b.seq)).toEqual([4, 5, 6, 7, 8]);
    expect(buf.getSince('demo', 8, 8)).toEqual([]);
  });
});
