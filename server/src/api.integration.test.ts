import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createPool, type DbPool } from './db/pool.js';
import { runMigrations } from './db/migrate.js';
import { loadConfig } from './config.js';
import { MatchSimulator } from './services/simulator.js';
import { createApp } from './app.js';

const testDbUrl = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL;

async function checkDbReachable(url: string | undefined): Promise<{ ok: boolean; reason?: string }> {
  if (!url) {
    return { ok: false, reason: 'DATABASE_URL not set' };
  }
  const probe = createPool(url);
  try {
    await probe.query('SELECT 1');
    return { ok: true };
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    const safeMsg = rawMsg.replace(/postgres(?:ql)?:\/\/\S+/gi, '[redacted-url]');
    return { ok: false, reason: `cannot connect to database: ${safeMsg}` };
  } finally {
    await probe.end();
  }
}

const dbCheck = await checkDbReachable(testDbUrl);
if (!dbCheck.ok) {
  console.warn(`[api.integration.test] Skipping integration tests: ${dbCheck.reason}`);
}
const canRunDbTests = dbCheck.ok;

describe.skipIf(!canRunDbTests)('Phase 1 API contract tests (isolated Postgres)', () => {
  const runId = crypto.randomUUID().slice(0, 8);
  const testMatchId = `test-${runId}`;
  const fanEmail = `fan-${runId}@krikbuzz.test`;
  const fanPassword = 'FanPassword!123';
  const adminEmail = `admin-${runId}@krikbuzz.test`;
  const adminPassword = 'AdminPassword!123';
  const createdUserIds: string[] = [];

  let pool: DbPool;
  let app: ReturnType<typeof createApp>;
  const config = loadConfig({
    NODE_ENV: 'test',
    DATABASE_URL: testDbUrl,
    JWT_SECRET: `integration-test-secret-${runId}`,
    ADMIN_EMAIL: adminEmail,
    ADMIN_PASSWORD: adminPassword,
    SIM_OVERS_PER_INNINGS: '5',
  });

  beforeAll(async () => {
    pool = createPool(config.DATABASE_URL);
    await runMigrations(pool);

    // Create isolated test match — never touches 'demo' or any other match
    await pool.query(
      `INSERT INTO matches (id, title, team_a, team_b, status, last_seq)
       VALUES ($1, $2, $3, $4, 'live', 0)`,
      [testMatchId, 'Test Alpha vs Test Beta', 'Test Alpha', 'Test Beta']
    );

    // Create isolated admin user — never modifies existing users
    const adminId = crypto.randomUUID();
    const adminHash = await bcrypt.hash(adminPassword, 10);
    await pool.query(
      `INSERT INTO users (id, email, name, password_hash, role)
       VALUES ($1, $2, $3, $4, 'admin')`,
      [adminId, adminEmail, 'Test Admin', adminHash]
    );
    createdUserIds.push(adminId);

    const sim = new MatchSimulator(pool, {
      matchId: testMatchId,
      intervalMs: 2000,
      oversPerInnings: 5,
    });
    await sim.initFromDb();
    const simulators = new Map([[testMatchId, sim]]);
    app = createApp({ pool, config, simulators });
  });

  afterAll(async () => {
    if (!pool) return;
    try {
      // Clean up strictly the rows created by this test run
      await pool.query('DELETE FROM matches WHERE id = $1', [testMatchId]);
      if (createdUserIds.length > 0) {
        await pool.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [createdUserIds]);
      }
    } finally {
      await pool.end();
    }
  });

  it('GET /api/health returns ok', async () => {
    const res = await request(app).get('/api/health');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ok' });
  });

  it('supports signup, duplicate 409, login, invalid login 401, and /me', async () => {
    const signup = await request(app).post('/api/auth/signup').send({
      email: fanEmail.toUpperCase(),
      password: fanPassword,
      name: 'Fan One',
    });
    expect(signup.status).toBe(201);
    expect(signup.body.user.role).toBe('fan');
    expect(signup.body.user.email).toBe(fanEmail.toLowerCase());
    expect(signup.body.token).toBeTruthy();
    createdUserIds.push(signup.body.user.id);

    const dup = await request(app).post('/api/auth/signup').send({
      email: fanEmail,
      password: fanPassword,
      name: 'Fan Duplicate',
    });
    expect(dup.status).toBe(409);

    const badLogin = await request(app).post('/api/auth/login').send({
      email: fanEmail,
      password: 'wrong-password',
    });
    expect(badLogin.status).toBe(401);

    const me = await request(app)
      .get('/api/me')
      .set('Authorization', `Bearer ${signup.body.token}`);
    expect(me.status).toBe(200);
    expect(me.body.user.email).toBe(fanEmail.toLowerCase());
  });

  it('enforces admin-only access on POST /api/matches/:id/simulate (isolated test match)', async () => {
    const unauth = await request(app)
      .post(`/api/matches/${testMatchId}/simulate`)
      .send({ action: 'step' });
    expect(unauth.status).toBe(401);

    const fanLogin = await request(app).post('/api/auth/login').send({
      email: fanEmail,
      password: fanPassword,
    });
    const fanRes = await request(app)
      .post(`/api/matches/${testMatchId}/simulate`)
      .set('Authorization', `Bearer ${fanLogin.body.token}`)
      .send({ action: 'step' });
    expect(fanRes.status).toBe(403);

    const adminLogin = await request(app).post('/api/auth/login').send({
      email: adminEmail,
      password: adminPassword,
    });
    expect(adminLogin.status).toBe(200);
    expect(adminLogin.body.user.role).toBe('admin');

    const step1 = await request(app)
      .post(`/api/matches/${testMatchId}/simulate`)
      .set('Authorization', `Bearer ${adminLogin.body.token}`)
      .send({ action: 'step' });
    expect(step1.status).toBe(200);
    expect(step1.body.ok).toBe(true);
    expect(step1.body.ball.seq).toBe(1);
    expect(step1.body.ball.nonStriker).toBeTruthy();
    expect(step1.body.ball.batter).not.toBe(step1.body.ball.nonStriker);

    // Respect the 1 req/s per-admin simulate rate limit
    await new Promise((r) => setTimeout(r, 1100));

    const step2 = await request(app)
      .post(`/api/matches/${testMatchId}/simulate`)
      .set('Authorization', `Bearer ${adminLogin.body.token}`)
      .send({});
    expect(step2.status).toBe(200);
    expect(step2.body.ball.seq).toBe(2);
    expect(step2.body.ball.nonStriker).toBeTruthy();
    expect(step2.body.ball.batter).not.toBe(step2.body.ball.nonStriker);

    const ballsSince1 = await request(app).get(`/api/matches/${testMatchId}/balls?since=1`);
    expect(ballsSince1.status).toBe(200);
    expect(ballsSince1.body.balls).toHaveLength(1);
    expect(ballsSince1.body.balls[0].seq).toBe(2);
    expect(ballsSince1.body.balls[0].nonStriker).toBeTruthy();
    expect(ballsSince1.body.balls[0].batter).not.toBe(ballsSince1.body.balls[0].nonStriker);
  });

  it('lists the isolated test match and returns its state', async () => {
    const matches = await request(app).get('/api/matches');
    expect(matches.status).toBe(200);
    expect(matches.body.matches.some((m: { id: string }) => m.id === testMatchId)).toBe(true);

    const state = await request(app).get(`/api/matches/${testMatchId}/state`);
    expect(state.status).toBe(200);
    expect(state.body.lastSeq).toBe(2);
    expect(state.body.nextOver).toBe(2);
    expect(state.body.striker).toBeTruthy();
    expect(state.body.nonStriker).toBeTruthy();
    expect(state.body.striker).not.toBe(state.body.nonStriker);
  });
});
