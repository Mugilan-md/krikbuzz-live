import crypto from 'node:crypto';
import http from 'node:http';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { WebSocket } from 'ws';
import { createPool, type DbPool } from './db/pool.js';
import { runMigrations } from './db/migrate.js';
import { loadConfig } from './config.js';
import { ModerationService } from './moderation/llm.js';
import { InMemoryRateLimiterStore } from './services/rateLimitStore.js';
import { WsHub } from './ws/hub.js';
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

describe.skipIf(!canRun)('Phase 5 chat, rate limit & moderation integration tests (isolated)', () => {
  const runId = crypto.randomUUID().slice(0, 8);
  const testMatchId = `test-chat-${runId}`;
  const createdUserIds: string[] = [];

  let pool: DbPool;
  let server: http.Server;
  let wsHub: WsHub;
  let port = 0;
  let fanToken = '';
  let modSpy: ReturnType<typeof vi.spyOn>;

  const config = loadConfig({
    NODE_ENV: 'test',
    DATABASE_URL: testDbUrl,
    JWT_SECRET: `chat-test-secret-${runId}`,
    GROQ_API_KEY: '',
    GEMINI_API_KEY: '',
  });

  beforeAll(async () => {
    pool = createPool(config.DATABASE_URL);
    await runMigrations(pool);

    await pool.query(
      `INSERT INTO matches (id, title, team_a, team_b, status, last_seq)
       VALUES ($1, 'Chat Alpha vs Chat Beta', 'Chat Alpha', 'Chat Beta', 'live', 0)`,
      [testMatchId]
    );

    const moderation = new ModerationService({ primary: null, fallback: null });
    modSpy = vi.spyOn(moderation, 'moderate');
    // Fixed clock inside this test prevents remote-DB latency from sliding the 10s window mid-assertion
    const chatRateLimiter = new InMemoryRateLimiterStore(5, 10_000, () => 1_700_000_000_000);

    const app = createApp({
      pool,
      config,
      simulators: new Map(),
      moderation,
      chatRateLimiter,
      broadcastEvent: (matchId, payload) => wsHub.broadcastEvent(matchId, payload),
    });

    server = http.createServer(app);
    wsHub = new WsHub(server, pool);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    port = (server.address() as { port: number }).port;

    const signup = await request(app).post('/api/auth/signup').send({
      email: `chat-fan-${runId}@krikbuzz.test`,
      password: 'Password!123',
      name: 'Chat Fan',
    });
    expect(signup.status).toBe(201);
    fanToken = signup.body.token;
    createdUserIds.push(signup.body.user.id);
  });

  afterAll(async () => {
    if (wsHub) await wsHub.close();
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    if (!pool) return;
    try {
      await pool.query('DELETE FROM matches WHERE id = $1', [testMatchId]);
      if (createdUserIds.length > 0) {
        await pool.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [createdUserIds]);
      }
    } finally {
      await pool.end();
    }
  });

  it('enforces 401 unauth, 400 validation, 404 unknown match, and 422 moderation (not stored)', async () => {
    const base = `http://127.0.0.1:${port}`;

    const unauth = await request(base).post(`/api/matches/${testMatchId}/chat`).send({ text: 'hi' });
    expect(unauth.status).toBe(401);

    const notFound = await request(base)
      .post(`/api/matches/missing-${runId}/chat`)
      .set('Authorization', `Bearer ${fanToken}`)
      .send({ text: 'hi' });
    expect(notFound.status).toBe(404);

    const empty = await request(base)
      .post(`/api/matches/${testMatchId}/chat`)
      .set('Authorization', `Bearer ${fanToken}`)
      .send({ text: '   \u200B  ' });
    expect(empty.status).toBe(400);

    const tooLong = await request(base)
      .post(`/api/matches/${testMatchId}/chat`)
      .set('Authorization', `Bearer ${fanToken}`)
      .send({ text: 'a'.repeat(281) });
    expect(tooLong.status).toBe(400);

    // Abusive message -> 422 and NOT stored (counts toward rate limit: hit 1/5)
    const blocked = await request(base)
      .post(`/api/matches/${testMatchId}/chat`)
      .set('Authorization', `Bearer ${fanToken}`)
      .send({ text: 'you are a worthless idiot' });
    expect(blocked.status).toBe(422);
    expect(blocked.body.error).toBe('message_blocked');

    const recent = await request(base).get(`/api/matches/${testMatchId}/chat`);
    expect(recent.status).toBe(200);
    expect(recent.body.messages).toHaveLength(0);
  });

  it('broadcasts clean messages over WebSocket and enforces 429 BEFORE moderation', async () => {
    const base = `http://127.0.0.1:${port}`;
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?matchId=${testMatchId}`);
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    // Wait briefly for socket to enter live mode after empty replay
    await new Promise((r) => setTimeout(r, 80));

    const wsChatPromise = new Promise<{ type: string; text: string; user: { name: string } }>(
      (resolve, reject) => {
        const t = setTimeout(() => reject(new Error('WS chat timeout')), 10_000);
        ws.on('message', (raw) => {
          const msg = JSON.parse(raw.toString()) as {
            type: string;
            text?: string;
            user?: { name: string };
          };
          if (msg.type === 'chat') {
            clearTimeout(t);
            resolve({ type: msg.type, text: msg.text ?? '', user: msg.user ?? { name: '' } });
          }
        });
      }
    );
    // Avoid unhandledRejection if ok1 takes longer than expected before we await wsChatPromise
    wsChatPromise.catch(() => {});

    // Note: 1 blocked message already counted above -> 4 more clean messages allowed (hits 2..5)
    const ok1 = await request(base)
      .post(`/api/matches/${testMatchId}/chat`)
      .set('Authorization', `Bearer ${fanToken}`)
      .send({ text: 'What a rubbish shot!' });
    expect(ok1.status).toBe(200);
    expect(ok1.body.message.text).toBe('What a rubbish shot!');

    const wsMsg = await wsChatPromise;
    expect(wsMsg.type).toBe('chat');
    expect(wsMsg.text).toBe('What a rubbish shot!');
    expect(wsMsg.user.name).toBe('Chat Fan');
    ws.close();

    for (const msg of ['Great six!', 'Pathetic bowling', 'Close call!']) {
      const res = await request(base)
        .post(`/api/matches/${testMatchId}/chat`)
        .set('Authorization', `Bearer ${fanToken}`)
        .send({ text: msg });
      expect(res.status).toBe(200);
    }

    // 6th message within 10s -> 429 BEFORE moderation is called!
    const callsBeforeRateLimit = modSpy.mock.calls.length;
    const rateLimited = await request(base)
      .post(`/api/matches/${testMatchId}/chat`)
      .set('Authorization', `Bearer ${fanToken}`)
      .send({ text: 'This should hit 429 before moderation' });
    expect(rateLimited.status).toBe(429);
    expect(rateLimited.body.error).toBe('rate_limited');
    expect(rateLimited.body.retryAfterSeconds).toBeGreaterThan(0);
    expect(rateLimited.headers['retry-after']).toBeTruthy();
    expect(modSpy.mock.calls.length).toBe(callsBeforeRateLimit);

    // Public GET returns the 4 clean stored messages (blocked message was NOT stored)
    const history = await request(base).get(`/api/matches/${testMatchId}/chat`);
    expect(history.status).toBe(200);
    expect(history.body.messages).toHaveLength(4);
  });
});
