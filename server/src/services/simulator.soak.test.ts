import { describe, expect, it, vi } from 'vitest';
import { applyBallToScoreboard, computeScoreboard } from '../domain/scoreboard.js';
import type { BallRecord } from '../domain/types.js';
import type { DbPool } from '../db/pool.js';
import { MatchSimulator } from './simulator.js';

function createSeededRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (1664525 * state + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

function createMockPool() {
  let nextSeq = 0;
  let fullInningsSelects = 0;

  // Use plain functions instead of vi.fn() so mock call history doesn't retain 2,100 ticks in RAM
  const pool = {
    query: async (sql: string, values?: unknown[]) => {
      if (sql.includes('SELECT innings FROM balls')) {
        return { rows: [] };
      }
      if (sql.includes('WITH next_seq AS')) {
        nextSeq += 1;
        const v = values ?? [];
        return {
          rows: [
            {
              id: String(nextSeq),
              match_id: v[0],
              seq: nextSeq,
              innings: v[1],
              over: v[2],
              ball_in_over: v[3],
              delivery_in_over: v[4],
              legal: v[5],
              runs_bat: v[6],
              extras: v[7],
              extra_type: v[8],
              wicket: v[9],
              wicket_type: v[10],
              batter: v[11],
              bowler: v[12],
              commentary: v[13],
              created_at: '2026-01-01T00:00:00.000Z',
            },
          ],
        };
      }
      if (sql.includes('SELECT') && sql.includes('FROM balls')) {
        fullInningsSelects += 1;
        return { rows: [] };
      }
      return { rows: [] };
    },
  } as unknown as DbPool;

  return {
    pool,
    getNextSeq: () => nextSeq,
    getFullInningsSelects: () => fullInningsSelects,
  };
}

describe('MatchSimulator memory & concurrency safety', () => {
  it('incremental applyBallToScoreboard matches computeScoreboard across 100 balls', async () => {
    const mock = createMockPool();
    const sim = new MatchSimulator(mock.pool, {
      matchId: 'demo',
      intervalMs: 2000,
      oversPerInnings: 5,
      rng: createSeededRng(123),
    });

    await sim.initFromDb();
    const allBalls: BallRecord[] = [];

    for (let i = 0; i < 100; i += 1) {
      const event = await sim.tick();
      expect(event).not.toBeNull();
      allBalls.push({
        matchId: event!.matchId,
        seq: event!.seq,
        innings: event!.innings,
        over: event!.over,
        ballInOver: event!.ball,
        deliveryInOver: event!.deliveryInOver,
        legal: event!.legal,
        runsBat: event!.runs,
        extras: event!.extras,
        extraType: event!.extraType,
        wicket: event!.wicket,
        wicketType: event!.wicketType,
        batter: event!.batter,
        bowler: event!.bowler,
        commentary: event!.commentary,
        createdAt: event!.ts,
      });

      const incremental = sim.getScoreboard();
      const expected = computeScoreboard(allBalls);
      expect(incremental).toEqual(expected);
    }

    // Standalone applyBallToScoreboard sanity check
    const rebuilt = allBalls.reduce(
      (acc, b) => applyBallToScoreboard(acc, b),
      null as ReturnType<typeof computeScoreboard> | null
    );
    expect(rebuilt).toEqual(computeScoreboard(allBalls));
  });

  it('prevents overlapping step() calls without recursive spinning', async () => {
    let releaseCommit!: () => void;
    const commitGate = new Promise<void>((resolve) => {
      releaseCommit = resolve;
    });

    const mock = createMockPool();
    let queryCount = 0;
    const origQuery = mock.pool.query;
    mock.pool.query = (async (sql: string, values?: unknown[]) => {
      if (sql.includes('WITH next_seq AS')) {
        queryCount += 1;
        await commitGate;
        const v = values ?? [];
        return {
          rows: [
            {
              id: '1',
              match_id: v[0],
              seq: 1,
              innings: v[1],
              over: v[2],
              ball_in_over: v[3],
              delivery_in_over: v[4],
              legal: v[5],
              runs_bat: v[6],
              extras: v[7],
              extra_type: v[8],
              wicket: v[9],
              wicket_type: v[10],
              batter: v[11],
              bowler: v[12],
              commentary: null,
              created_at: '2026-01-01T00:00:00.000Z',
            },
          ],
        };
      }
      return origQuery(sql as never, values as never);
    }) as DbPool['query'];

    const sim = new MatchSimulator(mock.pool, {
      matchId: 'demo',
      intervalMs: 2000,
      oversPerInnings: 5,
      rng: createSeededRng(7),
    });
    await sim.initFromDb();

    const p1 = sim.step();
    const p2 = sim.step();
    const p3 = sim.step();
    // All concurrent callers share the exact same in-flight promise
    expect(p1).toBe(p2);
    expect(p2).toBe(p3);

    releaseCommit();
    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    expect(r1.seq).toBe(1);
    expect(r2.seq).toBe(1);
    expect(r3.seq).toBe(1);
    expect(queryCount).toBe(1);
  });

  it('runs 2000 ticks with flat heapUsed and zero full-innings DB reloads', async () => {
    const mock = createMockPool();
    const sim = new MatchSimulator(mock.pool, {
      matchId: 'demo',
      intervalMs: 2000,
      oversPerInnings: 5,
      rng: createSeededRng(99),
    });

    await sim.initFromDb();

    // Warm up
    for (let i = 0; i < 100; i += 1) {
      await sim.tick();
    }

    const maybeGc = (globalThis as { gc?: () => void }).gc;
    maybeGc?.();
    const baselineHeapMB = process.memoryUsage().heapUsed / (1024 * 1024);

    for (let i = 0; i < 2000; i += 1) {
      const event = await sim.tick();
      expect(event).not.toBeNull();
    }

    maybeGc?.();
    const afterHeapMB = process.memoryUsage().heapUsed / (1024 * 1024);
    const growthMB = afterHeapMB - baselineHeapMB;

    expect(mock.getNextSeq()).toBe(2100);
    expect(mock.getFullInningsSelects()).toBe(0);
    // Heap must remain bounded (allow modest GC sawtooth headroom when --expose-gc is off)
    expect(growthMB).toBeLessThan(20);
  });
});
