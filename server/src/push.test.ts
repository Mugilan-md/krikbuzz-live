import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { createPool, type DbPool } from './db/pool.js';
import { runMigrations } from './db/migrate.js';
import { loadConfig } from './config.js';
import {
  buildWicketPushBody,
  handleBallForWicketPush,
  WicketPushService,
  type PushSender,
} from './services/push.js';
import { createApp } from './app.js';
import type { BallEventPayload } from './domain/types.js';

const sampleWicket: BallEventPayload = {
  type: 'ball',
  seq: 10,
  matchId: 'demo',
  innings: 1,
  over: 2,
  ball: 4,
  deliveryInOver: 4,
  legal: true,
  runs: 0,
  extras: 0,
  extraType: null,
  wicket: true,
  wicketType: 'run-out',
  batter: 'Kabir Nair',
  bowler: 'Tarun Bhatia',
  commentary: 'WICKET!',
  score: { runs: 12, wickets: 1, overs: '1.4', legalBalls: 10, runRate: '7.20', innings: 1 },
  ts: new Date().toISOString(),
};

describe('Phase 8 wicket push unit tests (mocked web-push)', () => {
  it('formats wicket notification strictly from ball data', () => {
    const body = buildWicketPushBody(sampleWicket);
    expect(body.body).toBe('WICKET! Kabir Nair, run-out. 12/1 after 1.4');
  });

  it('does not throw or block when push sender fails forever', () => {
    const failingSender: PushSender = {
      sendNotification: () => Promise.reject(new Error('network down')),
    };
    const svc = new WicketPushService({
      publicKey: 'pub-test',
      privateKey: '',
      subject: 'mailto:demo@krikbuzz.local',
      sender: failingSender,
    });
    const fakePool = { query: async () => ({ rows: [{ id: '1', endpoint: 'https://e.test/1', keys: { p256dh: 'p', auth: 'a' } }] }) } as unknown as DbPool;
    const t0 = performance.now();
    handleBallForWicketPush(fakePool, svc, sampleWicket);
    expect(performance.now() - t0).toBeLessThan(15);
  });

  it('serves /sw.js and /manifest.webmanifest with proper headers', async () => {
    const cfg = loadConfig({ NODE_ENV: 'test', JWT_SECRET: 'unit-test-secret-123456' });
    const fakePool = { query: async () => ({ rows: [] }) } as unknown as DbPool;
    const app = createApp({ pool: fakePool, config: cfg, simulators: new Map() });

    const sw = await request(app).get('/sw.js');
    expect(sw.status).toBe(200);
    expect(String(sw.headers['content-type'])).toContain('javascript');
    expect(String(sw.headers['cache-control'])).toContain('no-cache');

    const mf = await request(app).get('/manifest.webmanifest');
    expect(mf.status).toBe(200);
    expect(String(mf.headers['content-type'])).toContain('manifest+json');
    expect(mf.body.display).toBe('standalone');
    expect(mf.body.icons.length).toBeGreaterThanOrEqual(3);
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

describe.skipIf(!canRun)('Phase 8 push subscriptions DB tests (isolated)', () => {
  const runId = crypto.randomUUID().slice(0, 8);
  const matchId = `test-push-${runId}`;
  const ep1 = `https://push.test/${runId}-1`;
  const ep410 = `https://push.test/${runId}-410`;
  let pool: DbPool;

  beforeAll(async () => {
    pool = createPool(testDbUrl!);
    await runMigrations(pool);
    await pool.query(
      `INSERT INTO matches (id, title, team_a, team_b, status, last_seq)
       VALUES ($1, 'Push A vs Push B', 'Push A', 'Push B', 'live', 0)`,
      [matchId]
    );
  });

  afterAll(async () => {
    if (!pool) return;
    try {
      await pool.query('DELETE FROM matches WHERE id = $1', [matchId]);
    } finally {
      await pool.end();
    }
  });

  it('subscribes, sends on wicket only, throttles 60s, deletes 410, and unsubscribes', async () => {
    let now = Date.now();
    const sentTo: string[] = [];
    const mockSender: PushSender = {
      sendNotification: vi.fn(async (sub) => {
        if (sub.endpoint === ep410) {
          const err = new Error('Gone') as Error & { statusCode: number };
          err.statusCode = 410;
          throw err;
        }
        sentTo.push(sub.endpoint);
      }),
    };

    const svc = new WicketPushService({
      publicKey: 'pub-key-test',
      privateKey: '',
      subject: 'mailto:demo@krikbuzz.local',
      sender: mockSender,
      now: () => now,
    });

    await svc.subscribe(pool, matchId, { endpoint: ep1, keys: { p256dh: 'p1', auth: 'a1' } });
    await svc.subscribe(pool, matchId, { endpoint: ep410, keys: { p256dh: 'p2', auth: 'a2' } });

    // Non-wicket ball sends NOTHING
    const nonWicket = { ...sampleWicket, matchId, wicket: false };
    const r0 = await svc.sendForWicket(pool, nonWicket);
    expect(r0).toEqual({ sent: 0, removed: 0, skipped: 0 });

    // Wicket ball sends to ep1 and deletes ep410 (HTTP 410)
    const r1 = await svc.sendForWicket(pool, { ...sampleWicket, matchId });
    expect(r1.sent).toBe(1);
    expect(r1.removed).toBe(1);
    expect(sentTo).toEqual([ep1]);

    // Immediate second wicket is throttled (within 60s)
    const r2 = await svc.sendForWicket(pool, { ...sampleWicket, matchId, seq: 11 });
    expect(r2.sent).toBe(0);

    // After 61s, sends again
    now += 61_000;
    const r3 = await svc.sendForWicket(pool, { ...sampleWicket, matchId, seq: 12 });
    expect(r3.sent).toBe(1);

    // Unsubscribe removes endpoint
    const removed = await svc.unsubscribe(pool, ep1);
    expect(removed).toBe(true);
  });
});
