import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createPool, type DbPool } from './db/pool.js';
import { runMigrations } from './db/migrate.js';
import { seedDatabase } from './db/seed.js';
import { loadConfig } from './config.js';
import { DEMO_MATCH } from './domain/teams.js';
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
    // Avoid ever printing credentials or full connection strings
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

describe.skipIf(!canRunDbTests)('Phase 1 API contract tests (Postgres)', () => {
  let pool: DbPool;
  let app: ReturnType<typeof createApp>;
  const config = loadConfig({
    NODE_ENV: 'test',
    DATABASE_URL: testDbUrl,
    JWT_SECRET: 'integration-test-secret-123456',
    ADMIN_EMAIL: 'admin@krikbuzz.test',
    ADMIN_PASSWORD: 'admin-password-123',
    SIM_OVERS_PER_INNINGS: '5',
  });

  beforeAll(async () => {
    pool = createPool(config.DATABASE_URL);
    await runMigrations(pool);
    await pool.query('TRUNCATE users, balls, predictions, chat_messages, innings_summaries, matches CASCADE');
    await seedDatabase(pool, config);

    const sim = new MatchSimulator(pool, {
      matchId: DEMO_MATCH.id,
      intervalMs: 2000,
      oversPerInnings: 5,
    });
    await sim.initFromDb();
    const simulators = new Map([[DEMO_MATCH.id, sim]]);
    app = createApp({ pool, config, simulators });
  });

  afterAll(async () => {
    await pool.end();
  });

  it('GET /api/health returns ok', async () => {
    const res = await request(app).get('/api/health');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ok' });
  });

  it('supports signup, duplicate 409, login, invalid login 401, and /me', async () => {
    const signup = await request(app).post('/api/auth/signup').send({
      email: 'Fan@Example.com',
      password: 'password123',
      name: 'Fan One',
    });
    expect(signup.status).toBe(201);
    expect(signup.body.user.role).toBe('fan');
    expect(signup.body.user.email).toBe('fan@example.com');
    expect(signup.body.token).toBeTruthy();

    const dup = await request(app).post('/api/auth/signup').send({
      email: 'fan@example.com',
      password: 'password123',
      name: 'Fan Duplicate',
    });
    expect(dup.status).toBe(409);

    const badLogin = await request(app).post('/api/auth/login').send({
      email: 'fan@example.com',
      password: 'wrong-password',
    });
    expect(badLogin.status).toBe(401);

    const me = await request(app)
      .get('/api/me')
      .set('Authorization', `Bearer ${signup.body.token}`);
    expect(me.status).toBe(200);
    expect(me.body.user.email).toBe('fan@example.com');
  });

  it('enforces admin-only access on POST /api/matches/demo/simulate', async () => {
    const unauth = await request(app).post('/api/matches/demo/simulate').send({ action: 'step' });
    expect(unauth.status).toBe(401);

    const fanLogin = await request(app).post('/api/auth/login').send({
      email: 'fan@example.com',
      password: 'password123',
    });
    const fanRes = await request(app)
      .post('/api/matches/demo/simulate')
      .set('Authorization', `Bearer ${fanLogin.body.token}`)
      .send({ action: 'step' });
    expect(fanRes.status).toBe(403);

    const adminLogin = await request(app).post('/api/auth/login').send({
      email: config.ADMIN_EMAIL,
      password: config.ADMIN_PASSWORD,
    });
    expect(adminLogin.status).toBe(200);
    expect(adminLogin.body.user.role).toBe('admin');

    const step1 = await request(app)
      .post('/api/matches/demo/simulate')
      .set('Authorization', `Bearer ${adminLogin.body.token}`)
      .send({ action: 'step' });
    expect(step1.status).toBe(200);
    expect(step1.body.ok).toBe(true);
    expect(step1.body.ball.seq).toBe(1);

    const step2 = await request(app)
      .post('/api/matches/demo/simulate')
      .set('Authorization', `Bearer ${adminLogin.body.token}`)
      .send({});
    expect(step2.status).toBe(200);
    expect(step2.body.ball.seq).toBe(2);

    const ballsSince1 = await request(app).get('/api/matches/demo/balls?since=1');
    expect(ballsSince1.status).toBe(200);
    expect(ballsSince1.body.balls).toHaveLength(1);
    expect(ballsSince1.body.balls[0].seq).toBe(2);
  });

  it('lists demo match and returns state', async () => {
    const matches = await request(app).get('/api/matches');
    expect(matches.status).toBe(200);
    expect(matches.body.matches.some((m: { id: string }) => m.id === 'demo')).toBe(true);

    const state = await request(app).get('/api/matches/demo/state');
    expect(state.status).toBe(200);
    expect(state.body.lastSeq).toBe(2);
    expect(state.body.nextOver).toBe(2);
  });
});
