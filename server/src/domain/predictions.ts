import type { ScoreboardState } from './types.js';

export type PredictionBucket = '0-5' | '6-10' | '11+';

export const PREDICTION_BUCKETS: readonly PredictionBucket[] = ['0-5', '6-10', '11+'] as const;

const BUCKET_INDEX: Record<PredictionBucket, number> = {
  '0-5': 0,
  '6-10': 1,
  '11+': 2,
};

export function isValidBucket(value: unknown): value is PredictionBucket {
  return value === '0-5' || value === '6-10' || value === '11+';
}

export function bucketForRuns(runs: number): PredictionBucket {
  if (runs <= 5) return '0-5';
  if (runs <= 10) return '6-10';
  return '11+';
}

/**
 * Pure prediction scoring function:
 * - 10 points for exact bucket match
 * - 3 points for neighbouring bucket (0-5 <-> 6-10, 6-10 <-> 11+)
 * - 0 points otherwise (0-5 <-> 11+)
 */
export function scorePrediction(predicted: PredictionBucket, actualRuns: number): number {
  const actual = bucketForRuns(actualRuns);
  const distance = Math.abs(BUCKET_INDEX[predicted] - BUCKET_INDEX[actual]);
  if (distance === 0) return 10;
  if (distance === 1) return 3;
  return 0;
}

export interface PredictableTarget {
  nextInnings: number;
  nextOver: number;
}

/**
 * Determines the ONLY valid (innings, over) target for a new prediction (1-based).
 * - Before any ball exists: (innings, 1)
 * - If current innings ended (10 wickets or oversPerInnings completed): (innings + 1, 1)
 * - While over k is in progress (has >= 1 delivery): (innings, k + 1)
 */
export function computeNextTarget(
  state: Pick<
    ScoreboardState,
    'innings' | 'wickets' | 'legalBalls' | 'currentOver' | 'nextOver' | 'currentOverDeliveries' | 'currentOverLegalBalls'
  >,
  oversPerInnings: number
): PredictableTarget {
  // No balls bowled yet in this innings
  if (state.legalBalls === 0 && state.currentOverDeliveries === 0 && state.wickets === 0) {
    return { nextInnings: state.innings, nextOver: 1 };
  }

  const inningsEndedByWickets = state.wickets >= 10;
  const completedOversInInnings = Math.floor(state.legalBalls / 6);
  const inningsEndedByOvers =
    completedOversInInnings >= oversPerInnings && state.legalBalls % 6 === 0;
  // Once the final over of the innings has started (or finished), there is no
  // over (oversPerInnings + 1) — the next predictable over is (innings + 1, 1).
  const inOrPastLastOver = state.nextOver > oversPerInnings || state.currentOver >= oversPerInnings;

  if (inningsEndedByWickets || inningsEndedByOvers || inOrPastLastOver) {
    return { nextInnings: state.innings + 1, nextOver: 1 };
  }

  return {
    nextInnings: state.innings,
    nextOver: Math.max(1, state.nextOver),
  };
}

export interface LeaderboardEntryInput {
  userId: string;
  name: string;
  points: number;
  exactHits: number;
  predictions: number;
  signupAt: string;
}

export interface LeaderboardEntry {
  rank: number;
  userId: string;
  name: string;
  points: number;
  predictions: number;
}

/**
 * Sorts by points DESC, exact hits DESC, earliest signup ASC.
 * Uses 1-based competition ranking where ties on points share the same rank (e.g. 1, 1, 3).
 */
export function rankLeaderboard(entries: readonly LeaderboardEntryInput[]): LeaderboardEntry[] {
  const sorted = [...entries].sort((a, b) => {
    if (b.points !== a.points) return b.points - a.points;
    if (b.exactHits !== a.exactHits) return b.exactHits - a.exactHits;
    return a.signupAt.localeCompare(b.signupAt);
  });

  const ranked: LeaderboardEntry[] = [];
  let currentRank = 1;
  for (let i = 0; i < sorted.length; i += 1) {
    const entry = sorted[i]!;
    if (i > 0 && entry.points < sorted[i - 1]!.points) {
      currentRank = i + 1;
    }
    ranked.push({
      rank: currentRank,
      userId: entry.userId,
      name: entry.name,
      points: entry.points,
      predictions: entry.predictions,
    });
  }
  return ranked;
}
