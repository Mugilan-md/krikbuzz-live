export type UserRole = 'fan' | 'admin';

export interface PublicUser {
  id: string;
  email: string;
  name: string;
  role: UserRole;
}

export type ExtraType = 'wide' | 'no-ball' | 'bye' | 'leg-bye' | null;

export type WicketType =
  | 'bowled'
  | 'caught'
  | 'lbw'
  | 'run-out'
  | 'stumped'
  | null;

export interface BallRecord {
  id?: string | number;
  matchId: string;
  seq: number;
  innings: number;
  over: number;
  ballInOver: number;
  deliveryInOver: number;
  legal: boolean;
  runsBat: number;
  extras: number;
  extraType: ExtraType;
  wicket: boolean;
  wicketType: WicketType;
  batter: string;
  nonStriker?: string | null;
  bowler: string;
  commentary: string | null;
  commentarySource?: 'template' | 'ai' | null;
  createdAt: string;
}

export interface ScoreSnapshot {
  runs: number;
  wickets: number;
  overs: string;
  legalBalls: number;
  runRate: string;
  innings: number;
}

export interface ScoreboardState extends ScoreSnapshot {
  currentOver: number;
  nextOver: number;
  currentOverDeliveries: number;
  currentOverLegalBalls: number;
  striker: string | null;
  nonStriker: string | null;
  bowler: string | null;
  lastSeq: number;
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

export interface DeliveryInput {
  innings: number;
  over: number;
  ballInOver: number;
  deliveryInOver: number;
  legal: boolean;
  runsBat: number;
  extras: number;
  extraType: ExtraType;
  wicket: boolean;
  wicketType: WicketType;
  batter: string;
  nonStriker?: string;
  bowler: string;
}

export interface BallEventPayload {
  type: 'ball';
  seq: number;
  matchId: string;
  innings: number;
  over: number;
  ball: number;
  deliveryInOver: number;
  legal: boolean;
  runs: number;
  extras: number;
  extraType: ExtraType;
  wicket: boolean;
  wicketType: WicketType;
  batter: string;
  nonStriker?: string;
  bowler: string;
  commentary: string | null;
  commentarySource?: 'template' | 'ai' | null;
  score: ScoreSnapshot;
  ts: string;
}
