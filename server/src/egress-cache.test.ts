import { describe, expect, it } from 'vitest';
import { classifySqlLabel, DbEgressTracker } from './db/egress.js';
import {
  askCache,
  CoalescingTtlCache,
  invalidateMatchCaches,
  RecentBallBuffer,
  responseCache,
} from './services/cache.js';
import { getBallsSincePaginated } from './services/matches.js';
import { handleBallForOverScoring, sweepUnscoredPredictions } from './services/predictions.js';
import { toScoreSnapshot, applyBallToScoreboard } from './domain/scoreboard.js';
import { toBallEventPayload } from './services/matches.js';
import type { DbPool } from './db/pool.js';
import type { BallRecord, ScoreboardState } from './domain/types.js';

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

  it('getBallsSincePaginated returns all 4500 retained balls ascending and never drops newest balls', async () => {
    const allRows = Array.from({ length: 4500 }, (_, i) => ({
      id: `b-${i + 1}`,
      match_id: 'demo',
      seq: i + 1,
      innings: 1,
      over: Math.floor(i / 6) + 1,
      ball_in_over: (i % 6) + 1,
      delivery_in_over: (i % 6) + 1,
      legal: true,
      runs_bat: i % 4,
      extras: 0,
      extra_type: null,
      wicket: false,
      wicket_type: null,
      batter: 'Kiran Das',
      non_striker: 'Arjun Pillai',
      bowler: 'Harsh Iyer',
      commentary: 'Line',
      commentary_source: 'template' as const,
      created_at: new Date(1_700_000_000_000 + i * 1800).toISOString(),
    }));

    const mockPool = {
      query: async (_sql: string, params: unknown[]) => {
        const since = Number(params[1] ?? 0);
        const sqlLimit = Number(params[2] ?? 10001);
        const filtered = allRows.filter((r) => r.seq > since).slice(0, sqlLimit);
        return { rows: filtered };
      },
    } as unknown as DbPool;

    // Default cap (10000) returns all 4500 retained balls in ascending order
    const full = await getBallsSincePaginated(mockPool, 'demo', 0);
    expect(full.hasMore).toBe(false);
    expect(full.nextSince).toBeNull();
    expect(full.balls).toHaveLength(4500);
    expect(full.balls[0]?.seq).toBe(1);
    expect(full.balls[full.balls.length - 1]?.seq).toBe(4500);

    // When cap is smaller than retained count, paginates cleanly with hasMore + nextSince
    const page1 = await getBallsSincePaginated(mockPool, 'demo', 0, 2000);
    expect(page1.hasMore).toBe(true);
    expect(page1.nextSince).toBe(2000);
    expect(page1.balls).toHaveLength(2000);
    expect(page1.balls[0]?.seq).toBe(1);

    const page2 = await getBallsSincePaginated(mockPool, 'demo', page1.nextSince!, 2000);
    expect(page2.hasMore).toBe(true);
    expect(page2.nextSince).toBe(4000);
    expect(page2.balls[0]?.seq).toBe(2001);

    const page3 = await getBallsSincePaginated(mockPool, 'demo', page2.nextSince!, 2000);
    expect(page3.hasMore).toBe(false);
    expect(page3.nextSince).toBeNull();
    expect(page3.balls).toHaveLength(500);
    expect(page3.balls[page3.balls.length - 1]?.seq).toBe(4500);
  });

  it('produces identical ball payloads inside and outside RecentBallBuffer', () => {
    const buf = new RecentBallBuffer<ReturnType<typeof toBallEventPayload>>({
      maxBalls: 5,
      maxMatches: 2,
    });
    const allPayloads: ReturnType<typeof toBallEventPayload>[] = [];
    let state: ScoreboardState | null = null;
    for (let i = 0; i < 10; i += 1) {
      const b: BallRecord = {
        id: `b-${i + 1}`,
        matchId: 'demo',
        seq: i + 1,
        innings: 1,
        over: Math.floor(i / 6) + 1,
        ballInOver: (i % 6) + 1,
        deliveryInOver: (i % 6) + 1,
        legal: true,
        runsBat: i % 5,
        extras: 0,
        extraType: null,
        wicket: false,
        wicketType: null,
        batter: 'Kiran Das',
        nonStriker: 'Arjun Pillai',
        bowler: 'Harsh Iyer',
        commentary: `Ball ${i + 1}`,
        commentarySource: 'template',
        createdAt: new Date(1_700_000_000_000 + i * 1800).toISOString(),
      };
      state = applyBallToScoreboard(state, b);
      const payload = toBallEventPayload(b, toScoreSnapshot(state));
      allPayloads.push(payload);
      buf.push('demo', payload);
    }

    // since=6 is inside buffer (retains seq 6..10)
    const fromBuffer = buf.getSince('demo', 6, 10);
    const fromDbSlice = allPayloads.filter((p) => p.seq > 6);
    expect(fromBuffer).toEqual(fromDbSlice);

    // since=3 is outside buffer (returns null -> falls back to DB path)
    expect(buf.getSince('demo', 3, 10)).toBeNull();
  });

  it('invalidates leaderboard cache when an over is scored', async () => {
    const matchId = 'lb-cache-test';
    await responseCache.getOrLoad(`leaderboard:${matchId}`, 60_000, async () => [{ rank: 1, points: 0 }]);

    const mockPool = {
      query: async (sql: string) => {
        if (sql.includes('SELECT id, bucket')) {
          return { rows: [{ id: 'p1', bucket: '6-10' }] };
        }
        if (sql.includes('SUM(runs_bat + extras)')) {
          return { rows: [{ total_runs: '8', cnt: '6' }] };
        }
        if (sql.includes('FROM predictions p')) {
          return {
            rows: [
              {
                user_id: 'u1',
                name: 'Fan',
                points: '10',
                exact_hits: '1',
                predictions: '1',
                signup_at: new Date().toISOString(),
              },
            ],
          };
        }
        return { rows: [{ id: matchId }] };
      },
      connect: async () => ({
        query: async (sql: string) => {
          if (sql.includes('SELECT id, bucket')) {
            return { rows: [{ id: 'p1', bucket: '6-10' }] };
          }
          if (sql.includes('SUM(runs_bat + extras)')) {
            return { rows: [{ total_runs: '8', cnt: '6' }] };
          }
          if (sql.includes('SELECT id FROM matches')) {
            return { rows: [{ id: matchId }] };
          }
          return { rows: [] };
        },
        release: () => {},
      }),
    } as unknown as DbPool;

    await handleBallForOverScoring(
      mockPool,
      () => {},
      {
        type: 'ball',
        id: 'b6',
        matchId,
        seq: 6,
        innings: 1,
        over: 1,
        ball: 6,
        delivery: 6,
        legal: true,
        runsBat: 2,
        extras: 0,
        extraType: null,
        wicket: false,
        wicketType: null,
        batter: 'Kiran Das',
        nonStriker: 'Arjun Pillai',
        bowler: 'Harsh Iyer',
        commentary: '2 runs',
        commentarySource: 'template',
        score: { runs: 8, wickets: 0, overs: '1.0', legalBalls: 6, runRate: '8.00', innings: 1 },
        ts: new Date().toISOString(),
      }
    );

    const refreshed = await responseCache.getOrLoad(`leaderboard:${matchId}`, 60_000, async () => [
      { rank: 1, points: 10 },
    ]);
    expect(refreshed).toEqual([{ rank: 1, points: 10 }]);
  });
});
