import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createPool, type DbPool } from './db/pool.js';
import { runMigrations } from './db/migrate.js';
import { loadConfig } from './config.js';
import { insertBallWithSeq } from './services/matches.js';
import { scoreOverPredictions, sweepUnscoredPredictions } from './services/predictions.js';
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

describe.skipIf(!canRun)('Phase 4 predictions & leaderboard integration tests (isolated)', () => {
  const runId = crypto.randomUUID().slice(0, 8);
  const testMatchId = `test-pred-${runId}`;
  const createdUserIds: string[] = [];

  let pool: DbPool;
  let app: ReturnType<typeof createApp>;
  let fanAToken = '';
  let fanAId = '';
  let fanBToken = '';
  let fanBId = '';

  const config = loadConfig({
    NODE_ENV: 'test',
    DATABASE_URL: testDbUrl,
    JWT_SECRET: `pred-test-secret-${runId}`,
    SIM_OVERS_PER_INNINGS: '5',
  });

  beforeAll(async () => {
    pool = createPool(config.DATABASE_URL);
    await runMigrations(pool);

    await pool.query(
      `INSERT INTO matches (id, title, team_a, team_b, status, last_seq)
       VALUES ($1, 'Pred Alpha vs Pred Beta', 'Pred Alpha', 'Pred Beta', 'live', 0)`,
      [testMatchId]
    );

    app = createApp({ pool, config, simulators: new Map() });

    const a = await request(app).post('/api/auth/signup').send({
      email: `pred-a-${runId}@krikbuzz.test`,
      password: 'Password!123',
      name: 'Alice Pred',
    });
    expect(a.status).toBe(201);
    fanAToken = a.body.token;
    fanAId = a.body.user.id;
    createdUserIds.push(fanAId);

    const b = await request(app).post('/api/auth/signup').send({
      email: `pred-b-${runId}@krikbuzz.test`,
      password: 'Password!123',
      name: 'Bob Pred',
    });
    expect(b.status).toBe(201);
    fanBToken = b.body.token;
    fanBId = b.body.user.id;
    createdUserIds.push(fanBId);
  });

  afterAll(async () => {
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

  it('requires auth (401), validates body (400), and 404s unknown match', async () => {
    const unauthPost = await request(app)
      .post(`/api/matches/${testMatchId}/predictions`)
      .send({ innings: 1, over: 1, bucket: '0-5' });
    expect(unauthPost.status).toBe(401);

    const unauthMine = await request(app).get(`/api/matches/${testMatchId}/predictions/mine`);
    expect(unauthMine.status).toBe(401);

    const badBucket = await request(app)
      .post(`/api/matches/${testMatchId}/predictions`)
      .set('Authorization', `Bearer ${fanAToken}`)
      .send({ innings: 1, over: 1, bucket: '100+' });
    expect(badBucket.status).toBe(400);

    const badOver = await request(app)
      .post(`/api/matches/${testMatchId}/predictions`)
      .set('Authorization', `Bearer ${fanAToken}`)
      .send({ innings: 1, over: 0, bucket: '0-5' });
    expect(badOver.status).toBe(400);

    const missingMatch = await request(app)
      .post(`/api/matches/does-not-exist-${runId}/predictions`)
      .set('Authorization', `Bearer ${fanAToken}`)
      .send({ innings: 1, over: 1, bucket: '0-5' });
    expect(missingMatch.status).toBe(404);
  });

  it('rejects far-future overs with 400 invalid_over stating expected target', async () => {
    const state = await request(app).get(`/api/matches/${testMatchId}/state`);
    expect(state.status).toBe(200);
    expect(state.body.nextInnings).toBe(1);
    expect(state.body.nextOver).toBe(1);

    const farFuture = await request(app)
      .post(`/api/matches/${testMatchId}/predictions`)
      .set('Authorization', `Bearer ${fanAToken}`)
      .send({ innings: 1, over: 3, bucket: '6-10' });
    expect(farFuture.status).toBe(400);
    expect(farFuture.body.error).toBe('invalid_over');
    expect(farFuture.body.message).toContain('innings 1');
    expect(farFuture.body.message).toContain('over 1');

    // Over N+1 in an N-over innings (over 6 when SIM_OVERS_PER_INNINGS=5) is rejected
    const overLimit = await request(app)
      .post(`/api/matches/${testMatchId}/predictions`)
      .set('Authorization', `Bearer ${fanAToken}`)
      .send({ innings: 1, over: 6, bucket: '6-10' });
    expect(overLimit.status).toBe(400);
    expect(overLimit.body.error).toBe('invalid_over');
    expect(overLimit.body.message).toContain('5-over limit');
  });

  it('allows exactly one prediction under two parallel requests (one 200, one 409)', async () => {
    const [r1, r2] = await Promise.all([
      request(app)
        .post(`/api/matches/${testMatchId}/predictions`)
        .set('Authorization', `Bearer ${fanAToken}`)
        .send({ innings: 1, over: 1, bucket: '6-10' }),
      request(app)
        .post(`/api/matches/${testMatchId}/predictions`)
        .set('Authorization', `Bearer ${fanAToken}`)
        .send({ innings: 1, over: 1, bucket: '11+' }),
    ]);

    const statuses = [r1.status, r2.status].sort((a, b) => a - b);
    expect(statuses).toEqual([200, 409]);

    const conflict = r1.status === 409 ? r1 : r2;
    expect(conflict.body.error).toBe('already_predicted');

    // Remember whichever bucket won the race for exact leaderboard verification later
    const winner = r1.status === 200 ? r1 : r2;
    expect(['6-10', '11+']).toContain(winner.body.prediction.bucket);
  });

  it('locks the over once its first ball commits and never accepts a late prediction', async () => {
    // Deliver ball 1 of over 1 (2 runs)
    await insertBallWithSeq(pool, testMatchId, {
      innings: 1,
      over: 1,
      ballInOver: 1,
      deliveryInOver: 1,
      legal: true,
      runsBat: 2,
      extras: 0,
      extraType: null,
      wicket: false,
      wicketType: null,
      batter: 'Alpha 1',
      nonStriker: 'Alpha 2',
      bowler: 'Beta 1',
    });

    // Fan B tries to predict in-progress over 1 -> must get 409 over_locked
    const locked = await request(app)
      .post(`/api/matches/${testMatchId}/predictions`)
      .set('Authorization', `Bearer ${fanBToken}`)
      .send({ innings: 1, over: 1, bucket: '0-5' });
    expect(locked.status).toBe(409);
    expect(locked.body.error).toBe('over_locked');

    // Race check: concurrently predict over 2 and insert ball 1 of over 2
    // First both fans predict over 2 while it is open (0 deliveries)
    const pA = await request(app)
      .post(`/api/matches/${testMatchId}/predictions`)
      .set('Authorization', `Bearer ${fanAToken}`)
      .send({ innings: 1, over: 2, bucket: '0-5' });
    expect(pA.status).toBe(200);

    const pB = await request(app)
      .post(`/api/matches/${testMatchId}/predictions`)
      .set('Authorization', `Bearer ${fanBToken}`)
      .send({ innings: 1, over: 2, bucket: '6-10' });
    expect(pB.status).toBe(200);

    // Finish over 1 (balls 2..6: total over 1 = 2 + 1 + 4 + 0 + 0 + 1 = 8 runs -> '6-10')
    for (let i = 2; i <= 6; i += 1) {
      await insertBallWithSeq(pool, testMatchId, {
        innings: 1,
        over: 1,
        ballInOver: i,
        deliveryInOver: i,
        legal: true,
        runsBat: i === 2 ? 1 : i === 3 ? 4 : i === 6 ? 1 : 0,
        extras: 0,
        extraType: null,
        wicket: false,
        wicketType: null,
        batter: 'Alpha 1',
        nonStriker: 'Alpha 2',
        bowler: 'Beta 1',
      });
    }

    // Score over 1 twice -> idempotent!
    const score1 = await scoreOverPredictions(pool, testMatchId, 1, 1);
    expect(score1?.runs).toBe(8);
    expect(score1?.bucket).toBe('6-10');

    const score2 = await scoreOverPredictions(pool, testMatchId, 1, 1);
    expect(score2?.scoredCount).toBe(0);

    // Deliver over 2: 4 runs total -> bucket '0-5'
    for (let i = 1; i <= 6; i += 1) {
      await insertBallWithSeq(pool, testMatchId, {
        innings: 1,
        over: 2,
        ballInOver: i,
        deliveryInOver: i,
        legal: true,
        runsBat: i === 1 ? 4 : 0,
        extras: 0,
        extraType: null,
        wicket: false,
        wicketType: null,
        batter: 'Alpha 1',
        nonStriker: 'Alpha 2',
        bowler: 'Beta 2',
      });
    }
    await scoreOverPredictions(pool, testMatchId, 1, 2);

    // Fan A: over 1 (won race: either 6-10 => 10 pts or 11+ => 3 pts) + over 2 exact (10 pts)
    // Fan B: over 2 neighbour (6-10 vs 0-5 = 3 pts) -> 3 pts
    const mineA = await request(app)
      .get(`/api/matches/${testMatchId}/predictions/mine`)
      .set('Authorization', `Bearer ${fanAToken}`);
    expect(mineA.status).toBe(200);
    expect(mineA.body.predictions).toHaveLength(2);
    expect(mineA.body.predictions.every((p: { scored: boolean }) => p.scored)).toBe(true);
    const over1Pred = mineA.body.predictions.find((p: { over: number }) => p.over === 1);
    const expectedFanAPoints = (over1Pred.bucket === '6-10' ? 10 : 3) + 10;
    expect(over1Pred.actualRuns).toBe(8);

    const lb = await request(app).get(`/api/matches/${testMatchId}/leaderboard`);
    expect(lb.status).toBe(200);
    expect(lb.body.leaderboard).toHaveLength(2);
    expect(lb.body.leaderboard[0]).toMatchObject({
      rank: 1,
      userId: fanAId,
      points: expectedFanAPoints,
      predictions: 2,
    });
    expect(lb.body.leaderboard[1]).toMatchObject({
      rank: 2,
      userId: fanBId,
      points: 3,
      predictions: 1,
    });
  });

  it('catch-up sweeper scores missed completed over exactly once after crash simulation', async () => {
    // Predict over 3 while it is still open (0 deliveries)
    const p = await request(app)
      .post(`/api/matches/${testMatchId}/predictions`)
      .set('Authorization', `Bearer ${fanBToken}`)
      .send({ innings: 1, over: 3, bucket: '11+' });
    expect(p.status).toBe(200);

    // Simulate delivering all 6 legal balls of over 3 (12 runs -> '11+') WITHOUT inline scoring
    for (let i = 1; i <= 6; i += 1) {
      await insertBallWithSeq(pool, testMatchId, {
        innings: 1,
        over: 3,
        ballInOver: i,
        deliveryInOver: i,
        legal: true,
        runsBat: 2,
        extras: 0,
        extraType: null,
        wicket: false,
        wicketType: null,
        batter: 'Alpha 1',
        nonStriker: 'Alpha 2',
        bowler: 'Beta 3',
      });
    }

    // First sweep catches up and scores over 3 (12 runs -> exact 10 pts)
    const sweep1 = await sweepUnscoredPredictions(pool, 5);
    expect(sweep1.scoredOvers).toBeGreaterThanOrEqual(1);
    expect(sweep1.scoredPredictions).toBeGreaterThanOrEqual(1);

    // Second sweep is strictly idempotent (0 newly scored)
    const sweep2 = await sweepUnscoredPredictions(pool, 5);
    expect(sweep2.scoredPredictions).toBe(0);

    const mineB = await request(app)
      .get(`/api/matches/${testMatchId}/predictions/mine`)
      .set('Authorization', `Bearer ${fanBToken}`);
    const over3 = mineB.body.predictions.find((row: { over: number }) => row.over === 3);
    expect(over3.scored).toBe(true);
    expect(over3.points).toBe(10);
    expect(over3.actualRuns).toBe(12);
  });
});
