import { describe, expect, it } from 'vitest';
import { computeScoreboard, formatOvers, formatRunRate } from './scoreboard.js';
import type { BallRecord } from './types.js';

function makeBall(overrides: Partial<BallRecord> & { seq: number }): BallRecord {
  return {
    matchId: 'demo',
    innings: 1,
    over: 1,
    ballInOver: 1,
    deliveryInOver: 1,
    legal: true,
    runsBat: 0,
    extras: 0,
    extraType: null,
    wicket: false,
    wicketType: null,
    batter: 'Aarav Rao',
    bowler: 'Mohit Kapoor',
    commentary: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

describe('formatOvers', () => {
  it('formats legal ball counts into O.B', () => {
    expect(formatOvers(0)).toBe('0.0');
    expect(formatOvers(1)).toBe('0.1');
    expect(formatOvers(5)).toBe('0.5');
    expect(formatOvers(6)).toBe('1.0');
    expect(formatOvers(75)).toBe('12.3');
  });
});

describe('formatRunRate', () => {
  it('returns 0.00 when no legal balls have been bowled', () => {
    expect(formatRunRate(0, 0)).toBe('0.00');
    expect(formatRunRate(5, 0)).toBe('0.00');
  });

  it('computes runs per over to 2 decimals', () => {
    expect(formatRunRate(6, 6)).toBe('6.00');
    expect(formatRunRate(10, 3)).toBe('20.00');
    expect(formatRunRate(45, 36)).toBe('7.50');
    expect(formatRunRate(42, 39)).toBe('6.46');
  });
});

describe('computeScoreboard', () => {
  it('handles empty ball list', () => {
    const state = computeScoreboard([]);
    expect(state).toEqual({
      runs: 0,
      wickets: 0,
      overs: '0.0',
      legalBalls: 0,
      runRate: '0.00',
      innings: 1,
      currentOver: 1,
      nextOver: 1,
      currentOverDeliveries: 0,
      currentOverLegalBalls: 0,
      striker: null,
      nonStriker: null,
      bowler: null,
      lastSeq: 0,
    });
  });

  it('counts wides and no-balls as extras without advancing legalBalls or overs', () => {
    const balls: BallRecord[] = [
      makeBall({ seq: 1, over: 1, ballInOver: 1, deliveryInOver: 1, legal: true, runsBat: 1 }),
      makeBall({ seq: 2, over: 1, ballInOver: 2, deliveryInOver: 2, legal: false, runsBat: 0, extras: 1, extraType: 'wide' }),
      makeBall({ seq: 3, over: 1, ballInOver: 2, deliveryInOver: 3, legal: false, runsBat: 4, extras: 1, extraType: 'no-ball' }),
      makeBall({ seq: 4, over: 1, ballInOver: 2, deliveryInOver: 4, legal: true, runsBat: 0, extras: 2, extraType: 'bye' }),
      makeBall({ seq: 5, over: 1, ballInOver: 3, deliveryInOver: 5, legal: true, runsBat: 0, extras: 1, extraType: 'leg-bye' }),
    ];

    const state = computeScoreboard(balls);
    // runs = 1 + 1 + (4+1) + 2 + 1 = 10
    expect(state.runs).toBe(10);
    // legal balls = 3 (ball 1, bye, leg-bye)
    expect(state.legalBalls).toBe(3);
    expect(state.overs).toBe('0.3');
    expect(state.runRate).toBe('20.00');
    expect(state.currentOver).toBe(1);
    expect(state.nextOver).toBe(2);
    expect(state.currentOverDeliveries).toBe(5);
    expect(state.currentOverLegalBalls).toBe(3);
  });

  it('rolls over to the next over after 6 legal balls', () => {
    const balls: BallRecord[] = [
      makeBall({ seq: 1, ballInOver: 1, deliveryInOver: 1, runsBat: 0 }),
      makeBall({ seq: 2, ballInOver: 2, deliveryInOver: 2, runsBat: 1 }),
      makeBall({ seq: 3, ballInOver: 3, deliveryInOver: 3, runsBat: 4 }),
      makeBall({ seq: 4, ballInOver: 4, deliveryInOver: 4, runsBat: 0, wicket: true, wicketType: 'bowled' }),
      makeBall({ seq: 5, ballInOver: 5, deliveryInOver: 5, runsBat: 6 }),
      makeBall({ seq: 6, ballInOver: 6, deliveryInOver: 6, runsBat: 2 }),
    ];

    const state = computeScoreboard(balls);
    expect(state.runs).toBe(13);
    expect(state.wickets).toBe(1);
    expect(state.legalBalls).toBe(6);
    expect(state.overs).toBe('1.0');
    expect(state.runRate).toBe('13.00');
    expect(state.currentOver).toBe(2);
    expect(state.nextOver).toBe(2);
  });

  it('computes scoreboard for the latest innings when multiple innings exist', () => {
    const balls: BallRecord[] = [
      makeBall({ seq: 1, innings: 1, over: 1, ballInOver: 1, runsBat: 6 }),
      makeBall({ seq: 2, innings: 1, over: 1, ballInOver: 2, runsBat: 4 }),
      makeBall({ seq: 3, innings: 2, over: 1, ballInOver: 1, deliveryInOver: 1, runsBat: 2, batter: 'Kiran Das' }),
    ];

    const latest = computeScoreboard(balls);
    expect(latest.innings).toBe(2);
    expect(latest.runs).toBe(2);
    expect(latest.overs).toBe('0.1');
    expect(latest.lastSeq).toBe(3);
    expect(latest.striker).toBe('Kiran Das');

    const inn1 = computeScoreboard(balls, 1);
    expect(inn1.innings).toBe(1);
    expect(inn1.runs).toBe(10);
    expect(inn1.overs).toBe('0.2');
  });
});
