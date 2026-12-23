import { describe, expect, it } from 'vitest';
import {
  advanceCursorAfterDelivery,
  createInitialCursor,
  deriveCursorFromBalls,
  generateNextDelivery,
} from './simulator.js';
import type { BallRecord } from './types.js';

function createSeededRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (1664525 * state + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

describe('simulator', () => {
  it('generates deterministic deliveries with a seeded RNG and advances innings after oversPerInnings', () => {
    const rng = createSeededRng(42);
    let cursor = createInitialCursor(1);
    const deliveries = [];

    for (let i = 0; i < 60; i += 1) {
      const result = generateNextDelivery(cursor, 2, rng);
      deliveries.push(result.delivery);
      cursor = result.nextCursor;
    }

    // Should have progressed past innings 1 into innings 2+
    const inningsSeen = new Set(deliveries.map((d) => d.innings));
    expect(inningsSeen.has(1)).toBe(true);
    expect(inningsSeen.has(2)).toBe(true);

    // Every legal ball has ballInOver in 1..6 and striker !== nonStriker
    for (const d of deliveries) {
      expect(d.nonStriker).toBeTruthy();
      expect(d.batter).not.toBe(d.nonStriker);
      expect(d.ballInOver).toBeGreaterThanOrEqual(1);
      expect(d.ballInOver).toBeLessThanOrEqual(6);
      expect(d.over).toBeGreaterThanOrEqual(1);
      expect(d.over).toBeLessThanOrEqual(2);
      if (d.extraType === 'wide' && d.wicket) {
        expect(['stumped', 'run-out']).toContain(d.wicketType);
      }
      if (d.extraType === 'no-ball' && d.wicket) {
        expect(d.wicketType).toBe('run-out');
      }
    }
  });

  it('switches innings immediately when 10 wickets fall', () => {
    let cursor = createInitialCursor(1);
    for (let i = 0; i < 10; i += 1) {
      cursor = advanceCursorAfterDelivery(
        cursor,
        { legal: true, runsBat: 0, extras: 0, extraType: null, wicket: true },
        5
      );
    }
    expect(cursor.innings).toBe(2);
    expect(cursor.over).toBe(1);
    expect(cursor.legalBallsInOver).toBe(0);
    expect(cursor.wicketsInInnings).toBe(0);
  });

  it('reconstructs cursor from stored balls to survive restarts', () => {
    const balls: BallRecord[] = [
      {
        matchId: 'demo',
        seq: 1,
        innings: 1,
        over: 1,
        ballInOver: 1,
        deliveryInOver: 1,
        legal: true,
        runsBat: 1,
        extras: 0,
        extraType: null,
        wicket: false,
        wicketType: null,
        batter: 'Aarav Rao',
        bowler: 'Mohit Kapoor',
        commentary: null,
        createdAt: '2026-01-01T00:00:00.000Z',
      },
      {
        matchId: 'demo',
        seq: 2,
        innings: 1,
        over: 1,
        ballInOver: 2,
        deliveryInOver: 2,
        legal: false,
        runsBat: 0,
        extras: 1,
        extraType: 'wide',
        wicket: false,
        wicketType: null,
        batter: 'Dev Malhotra',
        bowler: 'Mohit Kapoor',
        commentary: null,
        createdAt: '2026-01-01T00:00:02.000Z',
      },
    ];

    const cursor = deriveCursorFromBalls(balls, 5);
    expect(cursor.innings).toBe(1);
    expect(cursor.over).toBe(1);
    expect(cursor.legalBallsInOver).toBe(1);
    expect(cursor.deliveriesInOver).toBe(2);
  });
});
