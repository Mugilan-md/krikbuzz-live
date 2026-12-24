import crypto from 'node:crypto';
import pino from 'pino';
import { Writable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createPool, type DbPool } from './db/pool.js';
import { runMigrations } from './db/migrate.js';
import { loadConfig } from './config.js';
import { SlidingWindowRateLimiter } from './auth/rateLimit.js';
import { executeAskTool } from './ai/askTools.js';
import { insertBallWithSeq } from './services/matches.js';
import { runRetentionBatch } from './services/retention.js';
import { createApp } from './app.js';

describe('Phase 7A hardening, slim logging & bounded memory', () => {
  it('bounds SlidingWindowRateLimiter maxKeys and prunes expired entries', () => {
    let now = 1_000_000;
    const limiter = new SlidingWindowRateLimiter(5, 10_000, () => now, 50);
    for (let i = 0; i < 120; i += 1) {
      limiter.check(`user-${i}`);
    }
    expect(limiter.size).toBeLessThanOrEqual(50);

    // Advance past window and trigger prune
    now += 20_000;
    for (let i = 0; i < 260; i += 1) {
      limiter.check('active-user');
    }
    expect(limiter.size).toBe(1);
  });

  it('never logs Authorization header or client IP address, and skips /api/health', async () => {
    const lines: string[] = [];
    const sink = new Writable({
      write(chunk, _enc, cb) {
        lines.push(chunk.toString('utf8'));
        cb();
      },
    });
    const testLogger = pino({ level: 'info' }, sink);
    const cfg = loadConfig({ NODE_ENV: 'test', JWT_SECRET: 'unit-test-secret-123456' });
    const fakePool = { query: async () => ({ rows: [] }) } as unknown as DbPool;
    const app = createApp({ pool: fakePool, config: cfg, simulators: new Map(), httpLogger: testLogger });

    await request(app)
      .get('/api/health')
      .set('Authorization', 'Bearer SECRET_TOKEN_SHOULD_NOT_LOG')
      .set('X-Forwarded-For', '203.0.113.42');
    expect(lines.length).toBe(0);

    await request(app)
      .get('/api/unknown-route?token=SUPER_SECRET_QUERY')
      .set('Authorization', 'Bearer SECRET_TOKEN_SHOULD_NOT_LOG')
      .set('X-Forwarded-For', '203.0.113.42');

    const joined = lines.join('\n');
    expect(joined.length).toBeGreaterThan(0);
    expect(joined).not.toContain('SECRET_TOKEN_SHOULD_NOT_LOG');
    expect(joined).not.toContain('SUPER_SECRET_QUERY');
    expect(joined).not.toContain('203.0.113.42');
    expect(joined).not.toContain('127.0.0.1');
    expect(joined).not.toContain('::ffff:127.0.0.1');
  });

  it('rejects request bodies larger than 20 KB with 413 JSON', async () => {
    const cfg = loadConfig({ NODE_ENV: 'test', JWT_SECRET: 'unit-test-secret-123456' });
    const fakePool = { query: async () => ({ rows: [] }) } as unknown as DbPool;
    const app = createApp({ pool: fakePool, config: cfg, simulators: new Map() });
    const res = await request(app)
      .post('/api/auth/login')
      .send({ email: 'a@b.com', password: 'x'.repeat(25 * 1024) });
    expect(res.status).toBe(413);
    expect(res.body.error).toBe('payload_too_large');
  });

  it('answers "who got out last" with previous innings last wicket when current innings has 0 wickets', async () => {
    const sampleBalls = [
      { seq: 1, innings: 1, over: 1, ball_in_over: 1, runs_bat: 4, extras: 0, wicket: false, batter: 'Aarav Rao', wicket_type: null },
      { seq: 2, innings: 1, over: 1, ball_in_over: 2, runs_bat: 2, extras: 0, wicket: false, batter: 'Aarav Rao', wicket_type: null },
      { seq: 3, innings: 1, over: 1, ball_in_over: 3, runs_bat: 0, extras: 0, wicket: true, batter: 'Aarav Rao', wicket_type: 'run-out' },
      { seq: 4, innings: 2, over: 1, ball_in_over: 1, runs_bat: 1, extras: 0, wicket: false, batter: 'Kiran Das', wicket_type: null },
    ];
    const mockPool = {
      query: async (sql: string, params: unknown[]) => {
        if (sql.includes('ORDER BY seq DESC LIMIT 1')) return { rows: [{ innings: 2, over: 1 }] };
        if (sql.includes('COUNT(*)::text AS cnt')) return { rows: [{ cnt: '1' }] };
        if (sql.includes('SELECT seq, innings, over, ball_in_over')) {
          const inn = Number(params[1]);
          return { rows: sampleBalls.filter((b) => b.innings === inn) };
        }
        return { rows: [] };
      },
    } as unknown as DbPool;

    const res = await executeAskTool(mockPool, 'demo', {
      name: 'fall_of_wickets',
      args: { lastOnly: true },
      scope: 'all',
    });
    expect(res.answer).toContain('No wicket has fallen yet in the current innings (Match 1 · Innings 2).');
    expect(res.answer).toContain('Last wicket of the previous innings (Match 1 · Innings 1): 1/6 (0.3 ov) Aarav Rao, run-out.');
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

describe.skipIf(!canRun)('Phase 7A retention & truncated flag integration (isolated)', () => {
  const runId = crypto.randomUUID().slice(0, 8);
  const testMatchId = `test-ret-${runId}`;
  const userId = crypto.randomUUID();
  let pool: DbPool;
  let app: ReturnType<typeof createApp>;

  beforeAll(async () => {
    pool = createPool(testDbUrl!);
    await runMigrations(pool);
    await pool.query(
      `INSERT INTO matches (id, title, team_a, team_b, status, last_seq)
       VALUES ($1, 'Ret A vs Ret B', 'Ret A', 'Ret B', 'live', 0)`,
      [testMatchId]
    );
    await pool.query(
      `INSERT INTO users (id, email, name, password_hash, role)
       VALUES ($1, $2, 'Ret Fan', 'hash', 'fan')`,
      [userId, `ret-${runId}@krikbuzz.test`]
    );

    // Insert 12 balls across overs 1 and 2
    for (let i = 1; i <= 12; i += 1) {
      await insertBallWithSeq(pool, testMatchId, {
        innings: 1,
        over: i <= 6 ? 1 : 2,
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

    // Add an UNSCORED prediction on over 1 (must protect over 1 from deletion!)
    await pool.query(
      `INSERT INTO predictions (id, user_id, match_id, innings, over, bucket, scored)
       VALUES ($1, $2, $3, 1, 1, '6-10', FALSE)`,
      [crypto.randomUUID(), userId, testMatchId]
    );

    const cfg = loadConfig({ NODE_ENV: 'test', DATABASE_URL: testDbUrl, JWT_SECRET: `ret-${runId}` });
    app = createApp({ pool, config: cfg, simulators: new Map() });
  });

  afterAll(async () => {
    if (!pool) return;
    try {
      await pool.query('DELETE FROM matches WHERE id = $1', [testMatchId]);
      await pool.query('DELETE FROM users WHERE id = $1', [userId]);
    } finally {
      await pool.end();
    }
  });

  it('protects unscored overs, then deletes old scored overs and sets truncated=true on /balls', async () => {
    // With unscored prediction on over 1, retention must NOT delete over 1 balls
    const r1 = await runRetentionBatch(pool, {
      ballRetention: 6,
      chatRetention: 100,
      summaryRetention: 100,
      batchSize: 500,
      unscoredGraceMinutes: 60,
      matchIds: [testMatchId],
    });
    expect(r1.ballsDeleted).toBe(0);

    // Score over 1 prediction -> now retention deletes the 6 old balls
    await pool.query(
      `UPDATE predictions SET scored = TRUE, points = 10 WHERE match_id = $1 AND innings = 1 AND over = 1`,
      [testMatchId]
    );
    const r2 = await runRetentionBatch(pool, {
      ballRetention: 6,
      chatRetention: 100,
      summaryRetention: 100,
      batchSize: 500,
      unscoredGraceMinutes: 60,
      matchIds: [testMatchId],
    });
    expect(r2.ballsDeleted).toBe(6);

    // matches.last_seq must NEVER be reset or changed
    const { rows: mRows } = await pool.query<{ last_seq: number }>(
      'SELECT last_seq FROM matches WHERE id = $1',
      [testMatchId]
    );
    expect(mRows[0]?.last_seq).toBe(12);

    // /balls?since=0 must return remaining 6 balls with truncated: true and oldestSeq: 7
    const res = await request(app).get(`/api/matches/${testMatchId}/balls?since=0`);
    expect(res.status).toBe(200);
    expect(res.body.balls).toHaveLength(6);
    expect(res.body.truncated).toBe(true);
    expect(res.body.oldestSeq).toBe(7);
  });
});
