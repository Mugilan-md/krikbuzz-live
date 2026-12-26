import crypto from 'node:crypto';
import http from 'node:http';
import bcrypt from 'bcryptjs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import WebSocket from 'ws';
import { createPool, type DbPool } from './db/pool.js';
import { runMigrations } from './db/migrate.js';
import { loadConfig } from './config.js';
import { createApp } from './app.js';
import { WsHub } from './ws/hub.js';
import { MatchSimulator } from './services/simulator.js';
import { invalidateMatchCaches, recentBallBuffer } from './services/cache.js';
import type { BallEventPayload } from './domain/types.js';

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

describe.skipIf(!canRun)('Freshness & agreement correctness tests (isolated)', () => {
  const runId = crypto.randomUUID().slice(0, 8);
  const testMatchId = `test-fresh-${runId}`;
  const createdUserIds: string[] = [];

  let pool: DbPool;
  let server: http.Server;
  let wsHub: WsHub;
  let sim: MatchSimulator;
  let baseUrl = '';
  let wsUrl = '';
  let adminToken = '';
  let fanToken = '';

  const config = loadConfig({
    NODE_ENV: 'test',
    DATABASE_URL: testDbUrl,
    JWT_SECRET: `fresh-test-secret-${runId}`,
    GEMINI_API_KEY: '',
    GROQ_API_KEY: '',
  });

  beforeAll(async () => {
    pool = createPool(config.DATABASE_URL);
    await runMigrations(pool);

    await pool.query(
      `INSERT INTO matches (id, title, team_a, team_b, status, last_seq)
       VALUES ($1, 'Fresh Alpha vs Fresh Beta', 'Fresh Alpha', 'Fresh Beta', 'live', 0)`,
      [testMatchId]
    );

    sim = new MatchSimulator(pool, {
      matchId: testMatchId,
      intervalMs: 60_000,
      oversPerInnings: 5,
    });
    await sim.initFromDb();

    const app = createApp({
      pool,
      config,
      simulators: new Map([[testMatchId, sim]]),
    });
    server = http.createServer(app);
    wsHub = new WsHub(server, pool);

    sim.onBall((event) => {
      recentBallBuffer.push(event.matchId, event as unknown as { seq: number } & Record<string, unknown>);
      invalidateMatchCaches(event.matchId);
      wsHub.broadcastBall(event.matchId, event);
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as { port: number };
    baseUrl = `http://127.0.0.1:${addr.port}`;
    wsUrl = `ws://127.0.0.1:${addr.port}/ws?matchId=${testMatchId}&since=0`;

    const fanRes = await request(baseUrl).post('/api/auth/signup').send({
      email: `fresh-fan-${runId}@krikbuzz.test`,
      password: 'Password!123',
      name: 'Fresh Fan',
    });
    fanToken = fanRes.body.token;
    createdUserIds.push(fanRes.body.user.id);

    const adminEmail = `fresh-admin-${runId}@krikbuzz.test`;
    const adminId = crypto.randomUUID();
    const hash = await bcrypt.hash('AdminPass!123', 4);
    await pool.query(
      `INSERT INTO users (id, email, password_hash, name, role)
       VALUES ($1, $2, $3, 'Fresh Admin', 'admin')`,
      [adminId, adminEmail, hash]
    );
    createdUserIds.push(adminId);
    const loginRes = await request(baseUrl).post('/api/auth/login').send({
      email: adminEmail,
      password: 'AdminPass!123',
    });
    adminToken = loginRes.body.token;
  });

  afterAll(async () => {
    sim?.pause();
    await wsHub?.close();
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    if (pool) {
      await pool.query('DELETE FROM matches WHERE id = $1', [testMatchId]);
      if (createdUserIds.length > 0) {
        await pool.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [createdUserIds]);
      }
      await pool.end();
    }
  });

  it('Ask answer changes immediately after a new ball, agreeing with /state and WebSocket', async () => {
    const wsBalls: BallEventPayload[] = [];
    const ws = new WebSocket(wsUrl);
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString()) as { type?: string } & BallEventPayload;
      if (msg.type === 'ball') wsBalls.push(msg);
    });
    await new Promise<void>((resolve) => ws.once('open', () => resolve()));

    try {
      // Deliver first ball
      const step1 = await request(baseUrl)
        .post(`/api/matches/${testMatchId}/simulate`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ action: 'step' });
      expect(step1.status).toBe(200);

      // Query Ask & /state right after ball 1
      const [ask1, state1] = await Promise.all([
        request(baseUrl)
          .post(`/api/matches/${testMatchId}/ask`)
          .set('Authorization', `Bearer ${fanToken}`)
          .send({ question: 'what is the current score?' }),
        request(baseUrl).get(`/api/matches/${testMatchId}/state`),
      ]);
      expect(ask1.status).toBe(200);
      expect(state1.status).toBe(200);
      const s1 = state1.body.score ?? state1.body.scoreboard;
      expect(s1).toBeDefined();
      const score1 = `${s1.runs}/${s1.wickets}`;
      expect(ask1.body.answer).toContain(score1);

      // Wait just past the 1 req/s simulate limit, then step until score/ball count changes
      await new Promise((r) => setTimeout(r, 1100));
      const step2 = await request(baseUrl)
        .post(`/api/matches/${testMatchId}/simulate`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ action: 'step' });
      expect(step2.status).toBe(200);

      // Query Ask & /state immediately after ball 2 (must NOT be stale!)
      const [ask2, state2] = await Promise.all([
        request(baseUrl)
          .post(`/api/matches/${testMatchId}/ask`)
          .set('Authorization', `Bearer ${fanToken}`)
          .send({ question: 'what is the current score?' }),
        request(baseUrl).get(`/api/matches/${testMatchId}/state`),
      ]);
      expect(ask2.status).toBe(200);
      expect(state2.status).toBe(200);
      const s2 = state2.body.score ?? state2.body.scoreboard;
      expect(s2).toBeDefined();
      const score2 = `${s2.runs}/${s2.wickets}`;
      expect(state2.body.lastSeq).toBe(state1.body.lastSeq + 1);
      expect(ask2.body.answer).toContain(score2);
      expect(ask2.body.ballCount).toBe(state2.body.lastSeq);

      // Wait briefly for WS ball 2 to arrive and verify all three agree
      await new Promise((r) => setTimeout(r, 250));
      const lastWs = wsBalls[wsBalls.length - 1];
      expect(lastWs).toBeDefined();
      expect(lastWs!.seq).toBe(state2.body.lastSeq);
      expect(`${lastWs!.score.runs}/${lastWs!.score.wickets}`).toBe(score2);
    } finally {
      ws.close();
    }
  });
});
