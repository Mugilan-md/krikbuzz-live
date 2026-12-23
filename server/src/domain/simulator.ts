import type { BallRecord, DeliveryInput, ExtraType, WicketType } from './types.js';
import { getTeamsForInnings } from './teams.js';

export type Rng = () => number;

export interface SimulatorCursor {
  innings: number;
  over: number;
  legalBallsInOver: number;
  deliveriesInOver: number;
  wicketsInInnings: number;
  strikerIndex: number;
  nonStrikerIndex: number;
  nextBatterIndex: number;
  bowlerIndex: number;
}

export function createInitialCursor(innings = 1): SimulatorCursor {
  return {
    innings,
    over: 1,
    legalBallsInOver: 0,
    deliveriesInOver: 0,
    wicketsInInnings: 0,
    strikerIndex: 0,
    nonStrikerIndex: 1,
    nextBatterIndex: 2,
    bowlerIndex: 0,
  };
}

function swapStrikers(cursor: SimulatorCursor): SimulatorCursor {
  return {
    ...cursor,
    strikerIndex: cursor.nonStrikerIndex,
    nonStrikerIndex: cursor.strikerIndex,
  };
}

/**
 * Reconstructs simulator cursor deterministically from persisted balls of the latest innings.
 * Allows seamless resume after restarts or cold starts.
 */
export function deriveCursorFromBalls(
  balls: readonly BallRecord[],
  oversPerInnings: number
): SimulatorCursor {
  if (balls.length === 0) return createInitialCursor(1);

  const sorted = [...balls].sort((a, b) => a.seq - b.seq);
  const lastBall = sorted[sorted.length - 1]!;
  const inningsBalls = sorted.filter((b) => b.innings === lastBall.innings);

  const { batting } = getTeamsForInnings(lastBall.innings);
  let cursor = createInitialCursor(lastBall.innings);

  for (const ball of inningsBalls) {
    if (ball.over !== cursor.over) {
      cursor = {
        ...cursor,
        over: ball.over,
        legalBallsInOver: 0,
        deliveriesInOver: 0,
      };
    }

    const batterIdx = batting.batters.indexOf(ball.batter);
    if (batterIdx >= 0 && batterIdx !== cursor.strikerIndex) {
      if (batterIdx === cursor.nonStrikerIndex) {
        cursor = swapStrikers(cursor);
      } else {
        cursor = {
          ...cursor,
          strikerIndex: batterIdx,
        };
      }
    }

    cursor = advanceCursorAfterDelivery(
      cursor,
      {
        legal: ball.legal,
        runsBat: ball.runsBat,
        extras: ball.extras,
        extraType: ball.extraType,
        wicket: ball.wicket,
      },
      oversPerInnings
    );
  }

  return cursor;
}

export function advanceCursorAfterDelivery(
  cursor: SimulatorCursor,
  delivery: Pick<DeliveryInput, 'legal' | 'runsBat' | 'extras' | 'extraType' | 'wicket'>,
  oversPerInnings: number
): SimulatorCursor {
  let next: SimulatorCursor = {
    ...cursor,
    deliveriesInOver: cursor.deliveriesInOver + 1,
    legalBallsInOver: cursor.legalBallsInOver + (delivery.legal ? 1 : 0),
    wicketsInInnings: cursor.wicketsInInnings + (delivery.wicket ? 1 : 0),
  };

  if (delivery.wicket) {
    // New batter takes the striker's end (capped at 10)
    const incoming = Math.min(next.nextBatterIndex, 10);
    next = {
      ...next,
      strikerIndex: incoming,
      nextBatterIndex: next.nextBatterIndex + 1,
    };
  } else {
    // Rotate strike on odd runs off the bat or odd bye/leg-bye runs
    const runsForRotation =
      delivery.extraType === 'wide' || delivery.extraType === 'no-ball'
        ? delivery.runsBat
        : delivery.runsBat + delivery.extras;
    if (runsForRotation % 2 === 1) {
      next = swapStrikers(next);
    }
  }

  // Over complete at 6 legal balls
  if (next.legalBallsInOver >= 6) {
    // Innings complete?
    if (next.over >= oversPerInnings || next.wicketsInInnings >= 10) {
      return createInitialCursor(next.innings + 1);
    }
    const swapped = swapStrikers(next);
    return {
      ...swapped,
      over: next.over + 1,
      legalBallsInOver: 0,
      deliveriesInOver: 0,
      bowlerIndex: (next.bowlerIndex + 1) % 5,
    };
  }

  // All out mid-over
  if (next.wicketsInInnings >= 10) {
    return createInitialCursor(next.innings + 1);
  }

  return next;
}

const LEGAL_WICKET_TYPES: readonly Exclude<WicketType, null>[] = [
  'bowled',
  'caught',
  'lbw',
  'run-out',
  'stumped',
];

function pickOutcome(rng: Rng): {
  legal: boolean;
  runsBat: number;
  extras: number;
  extraType: ExtraType;
  wicket: boolean;
  wicketType: WicketType;
} {
  // Weighted outcomes per spec §4:
  // dots ~38%, singles ~30%, twos ~7%, fours ~10%, sixes ~5%, wickets ~4%, wides ~4%, no-balls ~2%
  const roll = rng();

  if (roll < 0.38) {
    return { legal: true, runsBat: 0, extras: 0, extraType: null, wicket: false, wicketType: null };
  }
  if (roll < 0.68) {
    return { legal: true, runsBat: 1, extras: 0, extraType: null, wicket: false, wicketType: null };
  }
  if (roll < 0.75) {
    return { legal: true, runsBat: 2, extras: 0, extraType: null, wicket: false, wicketType: null };
  }
  if (roll < 0.85) {
    return { legal: true, runsBat: 4, extras: 0, extraType: null, wicket: false, wicketType: null };
  }
  if (roll < 0.90) {
    return { legal: true, runsBat: 6, extras: 0, extraType: null, wicket: false, wicketType: null };
  }
  if (roll < 0.94) {
    const idx = Math.floor(rng() * LEGAL_WICKET_TYPES.length);
    const wType = LEGAL_WICKET_TYPES[idx] ?? 'caught';
    return { legal: true, runsBat: 0, extras: 0, extraType: null, wicket: true, wicketType: wType };
  }
  if (roll < 0.98) {
    // Wide: extras >= 1, not legal, no runs to batter.
    // Very rarely allow stumped/run-out on a wide (per §3).
    const rareWicket = rng() < 0.03;
    return {
      legal: false,
      runsBat: 0,
      extras: 1,
      extraType: 'wide',
      wicket: rareWicket,
      wicketType: rareWicket ? (rng() < 0.5 ? 'stumped' : 'run-out') : null,
    };
  }

  // No-ball: 1 extra + optional bat runs, not legal.
  // Only run-out wicket allowed on a no-ball (per §3).
  const batRoll = rng();
  const runsBat = batRoll < 0.5 ? 0 : batRoll < 0.8 ? 1 : batRoll < 0.95 ? 4 : 6;
  const rareRunOut = runsBat === 0 && rng() < 0.03;
  return {
    legal: false,
    runsBat,
    extras: 1,
    extraType: 'no-ball',
    wicket: rareRunOut,
    wicketType: rareRunOut ? 'run-out' : null,
  };
}

export function generateNextDelivery(
  cursor: SimulatorCursor,
  oversPerInnings: number,
  rng: Rng = Math.random
): { delivery: DeliveryInput; nextCursor: SimulatorCursor } {
  const { batting, bowling } = getTeamsForInnings(cursor.innings);
  const batter = batting.batters[cursor.strikerIndex] ?? batting.batters[0]!;
  let nonStriker = batting.batters[cursor.nonStrikerIndex] ?? batting.batters[1] ?? batting.batters[0]!;
  if (nonStriker === batter) {
    nonStriker = batting.batters.find((b) => b !== batter) ?? batter;
  }
  const bowler = bowling.bowlers[cursor.bowlerIndex % bowling.bowlers.length] ?? bowling.bowlers[0]!;

  const outcome = pickOutcome(rng);
  const deliveryInOver = cursor.deliveriesInOver + 1;
  // Legal balls get 1..6; extras repeat the slot of the next legal position (capped at 6)
  const ballInOver = outcome.legal
    ? Math.min(cursor.legalBallsInOver + 1, 6)
    : Math.min(cursor.legalBallsInOver + 1, 6);

  const delivery: DeliveryInput = {
    innings: cursor.innings,
    over: cursor.over,
    ballInOver,
    deliveryInOver,
    legal: outcome.legal,
    runsBat: outcome.runsBat,
    extras: outcome.extras,
    extraType: outcome.extraType,
    wicket: outcome.wicket,
    wicketType: outcome.wicketType,
    batter,
    nonStriker,
    bowler,
  };

  const nextCursor = advanceCursorAfterDelivery(cursor, outcome, oversPerInnings);

  return { delivery, nextCursor };
}
