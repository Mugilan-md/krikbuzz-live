import type { BallMessage, ScoreSnapshot } from '../hooks/useMatchSocket';

export type UserRole = 'fan' | 'admin';

export interface PublicUser {
  id: string;
  email: string;
  name: string;
  role: UserRole;
}

export interface AuthResponse {
  token: string;
  user: PublicUser;
}

export interface MatchSummary {
  id: string;
  title: string;
  teamA: string;
  teamB: string;
  status: string;
  lastSeq: number;
  score: ScoreSnapshot;
}

export interface MatchStateResponse {
  match: {
    id: string;
    title: string;
    teamA: string;
    teamB: string;
    status: string;
    lastSeq: number;
  };
  score: ScoreSnapshot;
  currentInnings: number;
  currentOver: number;
  nextInnings?: number;
  nextOver: number;
  oversPerInnings?: number;
  currentOverDeliveries: number;
  currentOverLegalBalls: number;
  striker: string | null;
  nonStriker?: string | null;
  bowler: string | null;
  lastSeq: number;
  simulatorRunning: boolean;
}

export interface BallsResponse {
  balls: BallMessage[];
}

export interface SimulateResponse {
  ok: boolean;
  action: 'step' | 'start' | 'pause';
  running: boolean;
  ball?: BallMessage;
}

export type MatchTab = 'live' | 'predict' | 'board' | 'chat' | 'ask';

export type PredictionBucket = '0-5' | '6-10' | '11+';

export interface MyPrediction {
  id: string;
  userId: string;
  matchId: string;
  innings: number;
  over: number;
  bucket: PredictionBucket;
  points: number | null;
  scored: boolean;
  actualRuns: number | null;
  createdAt: string;
}

export interface LeaderboardEntry {
  rank: number;
  userId: string;
  name: string;
  points: number;
  predictions: number;
}

export interface ChatMessage {
  id: string;
  user: {
    id: string;
    name: string;
  };
  text: string;
  ts: string;
}

export interface AskResponse {
  answer: string;
  scope: string;
  ballCount: number;
  source: 'rules' | 'planner' | 'refusal';
}

export interface InningsSummary {
  innings: number;
  headline: string;
  highlights: string[];
  createdAt?: string;
}
