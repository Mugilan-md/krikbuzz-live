import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createPool, type DbPool } from './db/pool.js';
import { runMigrations } from './db/migrate.js';
import { loadConfig } from './config.js';
import { createApp } from './app.js';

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

describe.skipIf(!canRun)('Phase 7B GET /api/admin/status (isolated)', () => {
  const runId = crypto.randomUUID().slice(0, 8);
  const createdUserIds: string[] = [];
  let pool: DbPool;
  let app: ReturnType<typeof createApp>;
  let fanToken = '';
  let adminToken = '';

  beforeAll(async () => {
    pool = createPool(testDbUrl!);
    await runMigrations(pool);
    const cfg = loadConfig({ NODE_ENV: 'test', DATABASE_URL: testDbUrl, JWT_SECRET: `p7b-${runId}` });
    app = createApp({ pool, config: cfg, simulators: new Map(), getWsClientCount: () => 42 });

    const fanRes = await request(app).post('/api/auth/signup').send({
      email: `p7b-fan-${runId}@krikbuzz.test`,
      password: 'Password!123',
      name: 'P7B Fan',
    });
    fanToken = fanRes.body.token;
    createdUserIds.push(fanRes.body.user.id);

    const adminId = crypto.randomUUID();
    const adminEmail = `p7b-admin-${runId}@krikbuzz.test`;
    const adminPassword = 'AdminPassword!123';
    const hash = await bcrypt.hash(adminPassword, 10);
    await pool.query(
      `INSERT INTO users (id, email, name, password_hash, role) VALUES ($1, $2, 'P7B Admin', $3, 'admin')`,
      [adminId, adminEmail, hash]
    );
    createdUserIds.push(adminId);

    const adminLogin = await request(app).post('/api/auth/login').send({
      email: adminEmail,
      password: adminPassword,
    });
    adminToken = adminLogin.body.token;
  });

  afterAll(async () => {
    if (!pool) return;
    try {
      if (createdUserIds.length > 0) {
        await pool.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [createdUserIds]);
      }
    } finally {
      await pool.end();
    }
  });

  it('enforces 401 without token, 403 for fan, and returns safe numbers for admin', async () => {
    const unauth = await request(app).get('/api/admin/status');
    expect(unauth.status).toBe(401);

    const fan = await request(app)
      .get('/api/admin/status')
      .set('Authorization', `Bearer ${fanToken}`);
    expect(fan.status).toBe(403);

    const admin = await request(app)
      .get('/api/admin/status')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(admin.status).toBe(200);
    expect(typeof admin.body.uptimeSeconds).toBe('number');
    expect(typeof admin.body.memory?.heapUsedMB).toBe('number');
    expect(typeof admin.body.memory?.rssMB).toBe('number');
    expect(admin.body.wsClients).toBe(42);
    expect(typeof admin.body.demo?.ballsRetained).toBe('number');
    expect(typeof admin.body.demo?.chatRows).toBe('number');
    expect(typeof admin.body.retention?.ballRetention).toBe('number');
    expect(Array.isArray(admin.body.ai?.providers)).toBe(true);

    const serialized = JSON.stringify(admin.body);
    expect(serialized).not.toContain('DATABASE_URL');
    expect(serialized).not.toContain('API_KEY');
    expect(serialized).not.toContain('JWT_SECRET');
    expect(serialized).not.toContain('password');
  });
});
