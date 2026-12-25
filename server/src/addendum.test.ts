import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { createPool, type DbPool } from './db/pool.js';
import { runMigrations } from './db/migrate.js';
import { enforceExclusiveAdmin, upsertSeedUser } from './db/seed.js';
import { loadConfig } from './config.js';
import { shouldSkipRetention } from './services/retention.js';
import { MatchSimulator } from './services/simulator.js';
import { createApp } from './app.js';

describe('Addendum 1 & 2 unit tests', () => {
  it('shouldSkipRetention skips when any of the last 3 ticks > 1200ms or last tick failed', () => {
    expect(shouldSkipRetention({ lastTickDurations: [200, 350, 400], lastTickFailed: false })).toBe(false);
    expect(shouldSkipRetention({ lastTickDurations: [1300, 200, 300], lastTickFailed: false })).toBe(true);
    expect(shouldSkipRetention({ lastTickDurations: [200, 200, 1201], lastTickFailed: false })).toBe(true);
    expect(shouldSkipRetention({ lastTickDurations: [200, 200, 200], lastTickFailed: true })).toBe(true);
    expect(shouldSkipRetention({ lastTickDurations: [], lastTickFailed: false })).toBe(false);
  });

  it('watchdog restarts a stopped simulator once stopped longer than maxPausedMs', () => {
    vi.useFakeTimers();
    try {
      let now = 1_000_000;
      const fakePool = { query: async () => ({ rows: [] }) } as unknown as DbPool;
      const sim = new MatchSimulator(fakePool, {
        matchId: 'wd-test',
        intervalMs: 1800,
        oversPerInnings: 5,
        now: () => now,
      });

      sim.pause();
      expect(sim.isRunning()).toBe(false);
      sim.startWatchdog(120_000, 15_000);

      now += 60_000;
      vi.advanceTimersByTime(15_000);
      expect(sim.isRunning()).toBe(false);

      now += 65_000;
      vi.advanceTimersByTime(15_000);
      expect(sim.isRunning()).toBe(true);

      sim.stopWatchdog();
      sim.pause();
    } finally {
      vi.useRealTimers();
    }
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

describe.skipIf(!canRun)('Addendum 1 & 2 DB tests (isolated)', () => {
  const runId = crypto.randomUUID().slice(0, 8);
  const testMatchId = `test-add-${runId}`;
  const adminEmail = `add-admin-${runId}@krikbuzz.test`;
  const fanEmail = `add-fan-${runId}@krikbuzz.test`;
  let pool: DbPool;
  let app: ReturnType<typeof createApp>;
  let adminToken = '';

  beforeAll(async () => {
    pool = createPool(testDbUrl!);
    await runMigrations(pool);
    await pool.query(
      `INSERT INTO matches (id, title, team_a, team_b, status, last_seq)
       VALUES ($1, 'Add A vs Add B', 'Add A', 'Add B', 'live', 0)`,
      [testMatchId]
    );
    const cfg = loadConfig({ NODE_ENV: 'test', DATABASE_URL: testDbUrl, JWT_SECRET: `add-${runId}` });
    const sim = new MatchSimulator(pool, { matchId: testMatchId, intervalMs: 1800, oversPerInnings: 5 });
    app = createApp({ pool, config: cfg, simulators: new Map([[testMatchId, sim]]) });
  });

  afterAll(async () => {
    if (!pool) return;
    try {
      await pool.query('DELETE FROM matches WHERE id = $1', [testMatchId]);
      await pool.query('DELETE FROM users WHERE LOWER(email) = ANY($1::text[])', [[adminEmail, fanEmail]]);
    } finally {
      await pool.end();
    }
  });

  it('upserts admin and demo fan users so password changes take effect on redeploy', async () => {
    const a1 = await upsertSeedUser(pool, adminEmail, 'FirstPass!123', 'Admin', 'admin');
    expect(a1).toBe('inserted');

    const a2 = await upsertSeedUser(pool, adminEmail, 'SecondPass!456', 'Admin', 'admin');
    expect(a2).toBe('updated');

    const { rows } = await pool.query<{ password_hash: string; role: string }>(
      'SELECT password_hash, role FROM users WHERE LOWER(email) = $1',
      [adminEmail]
    );
    expect(rows[0]?.role).toBe('admin');
    expect(await bcrypt.compare('SecondPass!456', rows[0]!.password_hash)).toBe(true);
    expect(await bcrypt.compare('FirstPass!123', rows[0]!.password_hash)).toBe(false);

    // Upserting updates display name as well
    await upsertSeedUser(pool, adminEmail, 'SecondPass!456', 'Judge Admin', 'admin');
    const nameRow = await pool.query<{ name: string }>(
      'SELECT name FROM users WHERE LOWER(email) = $1',
      [adminEmail]
    );
    expect(nameRow.rows[0]?.name).toBe('Judge Admin');

    const f1 = await upsertSeedUser(pool, fanEmail, 'FanPass!123', 'Demo Fan', 'fan');
    expect(f1).toBe('inserted');
    const fanRow = await pool.query<{ name: string; role: string }>(
      'SELECT name, role FROM users WHERE LOWER(email) = $1',
      [fanEmail]
    );
    expect(fanRow.rows[0]?.name).toBe('Demo Fan');
    expect(fanRow.rows[0]?.role).toBe('fan');
    const login = await request(app).post('/api/auth/login').send({ email: adminEmail, password: 'SecondPass!456' });
    expect(login.status).toBe(200);
    adminToken = login.body.token;
  });

  it('enforceExclusiveAdmin demotes all non-configured admin accounts and returns count', async () => {
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const mockPool = {
      query: async (sql: string, params: unknown[]) => {
        calls.push({ sql, params });
        return { rows: [], rowCount: 3 };
      },
    } as unknown as DbPool;

    const demoted = await enforceExclusiveAdmin(mockPool, '  ADMIN@EXAMPLE.COM ');
    expect(demoted).toBe(3);
    expect(calls[0]?.sql).toContain("SET role = 'fan'");
    expect(calls[0]?.sql).toContain("LOWER(email) <> $1");
    expect(calls[0]?.params).toEqual(['admin@example.com']);
  });

  it('rate-limits /simulate to 1 req/s per admin and sets autoResumeSeconds on pause', async () => {
    const r1 = await request(app)
      .post(`/api/matches/${testMatchId}/simulate`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ action: 'pause' });
    expect(r1.status).toBe(200);
    expect(r1.body.autoResumeSeconds).toBe(60);

    const r2 = await request(app)
      .post(`/api/matches/${testMatchId}/simulate`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ action: 'start' });
    expect(r2.status).toBe(429);
    expect(r2.body.error).toBe('rate_limited');
  });
});
