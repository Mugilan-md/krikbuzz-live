import { describe, expect, it } from 'vitest';
import {
  bucketForRuns,
  computeNextTarget,
  rankLeaderboard,
  scorePrediction,
} from './predictions.js';

describe('bucketForRuns', () => {
  it('handles exact boundaries 5/6 and 10/11', () => {
    expect(bucketForRuns(0)).toBe('0-5');
    expect(bucketForRuns(5)).toBe('0-5');
    expect(bucketForRuns(6)).toBe('6-10');
    expect(bucketForRuns(10)).toBe('6-10');
    expect(bucketForRuns(11)).toBe('11+');
    expect(bucketForRuns(36)).toBe('11+');
  });
});

describe('scorePrediction', () => {
  it('scores every bucket pair accurately (10 exact, 3 neighbour, 0 opposite)', () => {
    // Actual in 0-5 (boundary: 0, 5)
    for (const runs of [0, 3, 5]) {
      expect(scorePrediction('0-5', runs)).toBe(10);
      expect(scorePrediction('6-10', runs)).toBe(3);
      expect(scorePrediction('11+', runs)).toBe(0);
    }

    // Actual in 6-10 (boundary: 6, 10)
    for (const runs of [6, 8, 10]) {
      expect(scorePrediction('0-5', runs)).toBe(3);
      expect(scorePrediction('6-10', runs)).toBe(10);
      expect(scorePrediction('11+', runs)).toBe(3);
    }

    // Actual in 11+ (boundary: 11, 24)
    for (const runs of [11, 15, 24]) {
      expect(scorePrediction('0-5', runs)).toBe(0);
      expect(scorePrediction('6-10', runs)).toBe(3);
      expect(scorePrediction('11+', runs)).toBe(10);
    }
  });
});

describe('computeNextTarget', () => {
  it('returns (1, 1) before any ball exists', () => {
    expect(
      computeNextTarget(
        {
          innings: 1,
          wickets: 0,
          legalBalls: 0,
          currentOver: 1,
          nextOver: 1,
          currentOverDeliveries: 0,
          currentOverLegalBalls: 0,
        },
        5
      )
    ).toEqual({ nextInnings: 1, nextOver: 1 });
  });

  it('returns (innings, over+1) while an over is in progress', () => {
    expect(
      computeNextTarget(
        {
          innings: 1,
          wickets: 1,
          legalBalls: 8,
          currentOver: 2,
          nextOver: 3,
          currentOverDeliveries: 2,
          currentOverLegalBalls: 2,
        },
        5
      )
    ).toEqual({ nextInnings: 1, nextOver: 3 });
  });

  it('advances to (innings+1, 1) when oversPerInnings completes or 10 wickets fall', () => {
    expect(
      computeNextTarget(
        {
          innings: 1,
          wickets: 3,
          legalBalls: 30,
          currentOver: 6,
          nextOver: 6,
          currentOverDeliveries: 6,
          currentOverLegalBalls: 6,
        },
        5
      )
    ).toEqual({ nextInnings: 2, nextOver: 1 });

    expect(
      computeNextTarget(
        {
          innings: 1,
          wickets: 2,
          legalBalls: 26, // In the middle of over 5 (the last over)
          currentOver: 5,
          nextOver: 6,
          currentOverDeliveries: 2,
          currentOverLegalBalls: 2,
        },
        5
      )
    ).toEqual({ nextInnings: 2, nextOver: 1 });

    expect(
      computeNextTarget(
        {
          innings: 2,
          wickets: 10,
          legalBalls: 14,
          currentOver: 3,
          nextOver: 4,
          currentOverDeliveries: 2,
          currentOverLegalBalls: 2,
        },
        5
      )
    ).toEqual({ nextInnings: 3, nextOver: 1 });
  });
});

describe('rankLeaderboard', () => {
  it('sorts by points desc, exact hits desc, signup asc, and shares ranks on point ties', () => {
    const ranked = rankLeaderboard([
      { userId: 'u3', name: 'Cara', points: 10, exactHits: 1, predictions: 2, signupAt: '2026-01-01T00:00:03Z' },
      { userId: 'u2', name: 'Bob', points: 13, exactHits: 1, predictions: 2, signupAt: '2026-01-01T00:00:02Z' },
      { userId: 'u1', name: 'Alice', points: 13, exactHits: 1, predictions: 2, signupAt: '2026-01-01T00:00:01Z' },
      { userId: 'u4', name: 'Dan', points: 10, exactHits: 0, predictions: 4, signupAt: '2026-01-01T00:00:00Z' },
      { userId: 'u5', name: 'Eve', points: 3, exactHits: 0, predictions: 1, signupAt: '2026-01-01T00:00:04Z' },
    ]);

    expect(ranked.map((r) => [r.rank, r.userId, r.points])).toEqual([
      [1, 'u1', 13],
      [1, 'u2', 13],
      [3, 'u3', 10],
      [3, 'u4', 10],
      [5, 'u5', 3],
    ]);
  });
});
