import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DbPool } from './db/pool.js';
import { createPool } from './db/pool.js';
import { runMigrations } from './db/migrate.js';
import { insertBallWithSeq } from './services/matches.js';
import { SequentialRetentionScheduler } from './services/retention.js';
import { MatchSimulator } from './services/simulator.js';

describe('Phase 7D SequentialRetentionScheduler unit tests', () => {
  it('sets session statement_timeout once, runs single-CTE batches (1 round trip), and backs off 5m on error', async () => {
    let now = 1_000_000;
    const executedSql: string[] = [];
    let shouldFail = false;

    const mockClient = {
      query: async (sql: string) => {
        executedSql.push(sql);
        if (shouldFail && sql.includes('DELETE FROM')) {
          const err = new Error('canceling statement due to statement timeout') as Error & { code: string };
          err.code = '57014';
          throw err;
        }
        if (sql.includes('DELETE FROM')) return { rows: [{ cnt: 5 }], rowCount: 1 };
        return { rows: [], rowCount: 0 };
      },
      on: () => {},
      release: () => {},
    };
    const mockPool = {
      connect: async () => mockClient,
    } as unknown as DbPool;

    const sched = new SequentialRetentionScheduler(mockPool, {
      ballRetention: 10,
      chatRetention: 10,
      summaryRetention: 10,
      batchSize: 150,
      intervalMs: 30_000,
      backoffMs: 5 * 60_000,
      statementTimeoutMs: 800,
      now: () => now,
    });

    // Slot 1: sets session statement_timeout ONCE, executes 1 CTE statement (no BEGIN/COMMIT/SET LOCAL)
    const r1 = await sched.maybeRun('demo', { lastTickDurations: [100], lastTickFailed: false });
    expect(r1.slot).toBe('balls');
    expect(r1.ballsDeleted).toBe(5);
    expect(executedSql.filter((s) => s.includes('SET statement_timeout = 800')).length).toBe(1);
    expect(executedSql.some((s) => /\b(BEGIN|COMMIT|SET LOCAL)\b/.test(s))).toBe(false);
    expect(executedSql.filter((s) => s.includes('DELETE FROM')).length).toBe(1);

    // Too soon (< 30s) -> skipped
    const rEarly = await sched.maybeRun('demo', { lastTickDurations: [100], lastTickFailed: false });
    expect(rEarly.skippedReason).toBe('interval');

    // Slot 2 after 30s: triggers timeout -> backs off for 5 minutes and reconnects cleanly later
    now += 31_000;
    shouldFail = true;
    const rFail = await sched.maybeRun('demo', { lastTickDurations: [100], lastTickFailed: false });
    expect(rFail.skippedReason).toBe('error_backoff');
    expect(sched.isBackedOff()).toBe(true);

    // 2 minutes later: still backed off
    now += 2 * 60_000;
    const rBackoff = await sched.maybeRun('demo', { lastTickDurations: [100], lastTickFailed: false });
    expect(rBackoff.skippedReason).toBe('backoff');

    // After 5 minutes: resumes cleanly on the next slot (re-applies session timeout on new client)
    now += 4 * 60_000;
    shouldFail = false;
    const rResume = await sched.maybeRun('demo', { lastTickDurations: [100], lastTickFailed: false });
    expect(rResume.skippedReason).toBeUndefined();
    expect(rResume.slot).toBe('summaries');
    expect(executedSql.filter((s) => s.includes('SET statement_timeout = 800')).length).toBe(2);
    sched.close();
  });

  it('never runs retention hook while a simulator tick is in flight', async () => {
    const order: string[] = [];
    const mockPool = {
      query: async () => {
        order.push('db_insert_start');
        await new Promise((r) => setTimeout(r, 20));
        order.push('db_insert_end');
        return {
          rows: [
            {
              id: '1',
              match_id: 'seq-test',
              seq: 1,
              innings: 1,
              over: 1,
              ball_in_over: 1,
              delivery_in_over: 1,
              legal: true,
              runs_bat: 1,
              extras: 0,
              extra_type: null,
              wicket: false,
              wicket_type: null,
              batter: 'A',
              non_striker: 'B',
              bowler: 'C',
              commentary: 'line',
              commentary_source: 'template',
              created_at: new Date(),
            },
          ],
        };
      },
    } as unknown as DbPool;

    const sim = new MatchSimulator(mockPool, {
      matchId: 'seq-test',
      intervalMs: 1800,
      oversPerInnings: 5,
      afterBroadcastHook: async () => {
        order.push('retention_start');
        await new Promise((r) => setTimeout(r, 10));
        order.push('retention_end');
      },
    });
    // Seed empty state so step doesn't hit initFromDb
    (sim as unknown as { cursor: unknown; scoreboard: unknown }).cursor = {
      innings: 1,
      over: 1,
      legalBallsInOver: 0,
      deliveriesInOver: 0,
      wickets: 0,
      strikerIdx: 0,
      nonStrikerIdx: 1,
      nextBatterIdx: 2,
      bowlerIdx: 0,
    };
    (sim as unknown as { scoreboard: unknown }).scoreboard = null;

    await sim.step();
    expect(order).toEqual(['db_insert_start', 'db_insert_end', 'retention_start', 'retention_end']);
  });
});

const testDbUrl = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL;
async function isDbReachable(url: string | undefined): Promise<boolean> {
  if (!url) return false;
  const probe = createPool(url);
  try {
    await probe.query('SELECT 1');
    return true;
  } catch {
    return false;
  } finally {
    await probe.end();
  }
}
const canRun = await isDbReachable(testDbUrl);

describe.skipIf(!canRun)('Phase 7D retention keeps newest N balls (isolated)', () => {
  const runId = crypto.randomUUID().slice(0, 8);
  const testMatchId = `test-7d-${runId}`;
  let pool: DbPool;

  beforeAll(async () => {
    pool = createPool(testDbUrl!);
    await runMigrations(pool);
    await pool.query(
      `INSERT INTO matches (id, title, team_a, team_b, status, last_seq)
       VALUES ($1, '7D A vs 7D B', '7D A', '7D B', 'live', 0)`,
      [testMatchId]
    );
    for (let i = 1; i <= 15; i += 1) {
      await insertBallWithSeq(pool, testMatchId, {
        innings: 1,
        over: Math.ceil(i / 6),
        ballInOver: ((i - 1) % 6) + 1,
        deliveryInOver: ((i - 1) % 6) + 1,
        legal: true,
        runsBat: 1,
        extras: 0,
        extraType: null,
        wicket: false,
        wicketType: null,
        batter: 'Aarav Rao',
        nonStriker: 'Dev Malhotra',
        bowler: 'Mohit Kapoor',
      });
    }
  });

  afterAll(async () => {
    if (!pool) return;
    try {
      await pool.query('DELETE FROM matches WHERE id = $1', [testMatchId]);
    } finally {
      await pool.end();
    }
  });

  it('deletes oldest balls by (match_id, seq) index range and always keeps newest N', async () => {
    const sched = new SequentialRetentionScheduler(pool, {
      ballRetention: 10,
      chatRetention: 10,
      summaryRetention: 10,
      batchSize: 100,
      intervalMs: 0,
      statementTimeoutMs: 800,
    });
    const res = await sched.maybeRun(testMatchId, { lastTickDurations: [100], lastTickFailed: false });
    expect(res.slot).toBe('balls');
    expect(res.ballsDeleted).toBe(5);
    sched.close();

    const { rows } = await pool.query<{ cnt: string; min_seq: number; max_seq: number }>(
      'SELECT COUNT(*)::text AS cnt, MIN(seq) AS min_seq, MAX(seq) AS max_seq FROM balls WHERE match_id = $1',
      [testMatchId]
    );
    expect(Number(rows[0]?.cnt)).toBe(10);
    expect(rows[0]?.min_seq).toBe(6);
    expect(rows[0]?.max_seq).toBe(15);
  });
});
