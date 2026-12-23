import type { BallRecord, ScoreboardState, ScoreSnapshot } from './types.js';

export function formatOvers(legalBalls: number): string {
  const safeLegal = Math.max(0, Math.floor(legalBalls));
  const completedOvers = Math.floor(safeLegal / 6);
  const ballsInCurrent = safeLegal % 6;
  return `${completedOvers}.${ballsInCurrent}`;
}

export function formatRunRate(runs: number, legalBalls: number): string {
  if (legalBalls <= 0) return '0.00';
  const rate = runs / (legalBalls / 6);
  return rate.toFixed(2);
}

/**
 * Pure scoreboard computation for the latest (or specified) innings.
 * Uses legal balls only for overs and run rate.
 */
export function computeScoreboard(
  balls: readonly BallRecord[],
  targetInnings?: number
): ScoreboardState {
  if (balls.length === 0) {
    const innings = targetInnings ?? 1;
    return {
      runs: 0,
      wickets: 0,
      overs: '0.0',
      legalBalls: 0,
      runRate: '0.00',
      innings,
      currentOver: 1,
      nextOver: 1,
      currentOverDeliveries: 0,
      currentOverLegalBalls: 0,
      striker: null,
      nonStriker: null,
      bowler: null,
      lastSeq: 0,
    };
  }

  let lastSeq = 0;
  let maxInnings = 1;
  for (const ball of balls) {
    if (ball.seq > lastSeq) lastSeq = ball.seq;
    if (ball.innings > maxInnings) maxInnings = ball.innings;
  }

  const innings = targetInnings ?? maxInnings;
  const inningsBalls = balls.filter((b) => b.innings === innings);

  if (inningsBalls.length === 0) {
    return {
      runs: 0,
      wickets: 0,
      overs: '0.0',
      legalBalls: 0,
      runRate: '0.00',
      innings,
      currentOver: 1,
      nextOver: 1,
      currentOverDeliveries: 0,
      currentOverLegalBalls: 0,
      striker: null,
      nonStriker: null,
      bowler: null,
      lastSeq,
    };
  }

  let runs = 0;
  let wickets = 0;
  let legalBalls = 0;
  let highestOver = 1;

  for (const ball of inningsBalls) {
    runs += ball.runsBat + ball.extras;
    if (ball.wicket) wickets += 1;
    if (ball.legal) legalBalls += 1;
    if (ball.over > highestOver) highestOver = ball.over;
  }

  const latestBall = inningsBalls.reduce((acc, curr) =>
    curr.seq > acc.seq ? curr : acc
  );

  let currentOverDeliveries = 0;
  let currentOverLegalBalls = 0;
  for (const ball of inningsBalls) {
    if (ball.over === highestOver) {
      currentOverDeliveries += 1;
      if (ball.legal) currentOverLegalBalls += 1;
    }
  }

  const overComplete = currentOverLegalBalls >= 6;
  const currentOver = overComplete ? highestOver + 1 : highestOver;
  // Predictable next over: if highestOver has deliveries, fans must predict highestOver + 1
  const nextOver = currentOverDeliveries > 0 ? highestOver + 1 : highestOver;

  return {
    runs,
    wickets,
    overs: formatOvers(legalBalls),
    legalBalls,
    runRate: formatRunRate(runs, legalBalls),
    innings,
    currentOver,
    nextOver,
    currentOverDeliveries,
    currentOverLegalBalls,
    striker: latestBall.batter,
    nonStriker: latestBall.nonStriker ?? null,
    bowler: latestBall.bowler,
    lastSeq,
  };
}

export function toScoreSnapshot(state: ScoreboardState): ScoreSnapshot {
  return {
    runs: state.runs,
    wickets: state.wickets,
    overs: state.overs,
    legalBalls: state.legalBalls,
    runRate: state.runRate,
    innings: state.innings,
  };
}

/**
 * O(1) incremental scoreboard update for a single newly committed ball.
 * Avoids reloading all balls of an innings from the DB on every simulator tick.
 */
export function applyBallToScoreboard(
  prev: ScoreboardState | null,
  ball: BallRecord
): ScoreboardState {
  if (!prev || prev.innings !== ball.innings) {
    const legalBalls = ball.legal ? 1 : 0;
    const runs = ball.runsBat + ball.extras;
    const wickets = ball.wicket ? 1 : 0;
    const overComplete = legalBalls >= 6;
    return {
      runs,
      wickets,
      overs: formatOvers(legalBalls),
      legalBalls,
      runRate: formatRunRate(runs, legalBalls),
      innings: ball.innings,
      currentOver: overComplete ? ball.over + 1 : ball.over,
      nextOver: ball.over + 1,
      currentOverDeliveries: 1,
      currentOverLegalBalls: legalBalls,
      striker: ball.batter,
      nonStriker: ball.nonStriker ?? null,
      bowler: ball.bowler,
      lastSeq: ball.seq,
    };
  }

  const runs = prev.runs + ball.runsBat + ball.extras;
  const wickets = prev.wickets + (ball.wicket ? 1 : 0);
  const legalBalls = prev.legalBalls + (ball.legal ? 1 : 0);

  const sameOver = prev.currentOverLegalBalls < 6 && ball.over === prev.currentOver;
  const currentOverDeliveries = sameOver ? prev.currentOverDeliveries + 1 : 1;
  const currentOverLegalBalls = sameOver
    ? prev.currentOverLegalBalls + (ball.legal ? 1 : 0)
    : ball.legal
      ? 1
      : 0;
  const overComplete = currentOverLegalBalls >= 6;
  const currentOver = overComplete ? ball.over + 1 : ball.over;
  const nextOver = ball.over + 1;

  return {
    runs,
    wickets,
    overs: formatOvers(legalBalls),
    legalBalls,
    runRate: formatRunRate(runs, legalBalls),
    innings: ball.innings,
    currentOver,
    nextOver,
    currentOverDeliveries,
    currentOverLegalBalls,
    striker: ball.batter,
    nonStriker: ball.nonStriker ?? null,
    bowler: ball.bowler,
    lastSeq: Math.max(prev.lastSeq, ball.seq),
  };
}
