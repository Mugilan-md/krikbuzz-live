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
  nextOver: number;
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
