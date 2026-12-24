import { getStoredToken } from './auth';
import type {
  AskResponse,
  AuthResponse,
  BallsResponse,
  ChatMessage,
  InningsSummary,
  LeaderboardEntry,
  MatchStateResponse,
  MatchSummary,
  MyPrediction,
  PredictionBucket,
  PublicUser,
  SimulateResponse,
} from './types';

export class ApiError extends Error {
  public readonly status: number;
  public readonly code: string;
  public readonly retryAfterSeconds?: number;

  constructor(status: number, code: string, message: string, retryAfterSeconds?: number) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

async function apiFetch<T>(
  path: string,
  options: RequestInit & { token?: string | null } = {}
): Promise<T> {
  const { token, headers, ...rest } = options;
  const authToken = token !== undefined ? token : getStoredToken();

  const mergedHeaders = new Headers(headers);
  if (rest.body && !mergedHeaders.has('Content-Type')) {
    mergedHeaders.set('Content-Type', 'application/json');
  }
  if (authToken) {
    mergedHeaders.set('Authorization', `Bearer ${authToken}`);
  }

  let res: Response;
  try {
    res = await fetch(path, {
      ...rest,
      headers: mergedHeaders,
    });
  } catch {
    throw new ApiError(0, 'network_error', 'Network error — check your connection and retry.');
  }

  const text = await res.text();
  let json: unknown = null;
  if (text) {
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
  }

  if (!res.ok) {
    const errObj = json as { error?: string; message?: string; retryAfterSeconds?: number } | null;
    const retryHeader = res.headers.get('Retry-After');
    const retrySec =
      typeof errObj?.retryAfterSeconds === 'number'
        ? errObj.retryAfterSeconds
        : retryHeader && Number.isFinite(Number(retryHeader))
          ? Number(retryHeader)
          : undefined;
    throw new ApiError(
      res.status,
      errObj?.error ?? 'request_failed',
      errObj?.message ?? `Request failed (${res.status})`,
      retrySec
    );
  }

  return json as T;
}

export function apiSignup(payload: {
  email: string;
  password: string;
  name: string;
}): Promise<AuthResponse> {
  return apiFetch<AuthResponse>('/api/auth/signup', {
    method: 'POST',
    body: JSON.stringify(payload),
    token: null,
  });
}

export function apiLogin(payload: {
  email: string;
  password: string;
}): Promise<AuthResponse> {
  return apiFetch<AuthResponse>('/api/auth/login', {
    method: 'POST',
    body: JSON.stringify(payload),
    token: null,
  });
}

export function apiGetMe(token?: string | null): Promise<{ user: PublicUser }> {
  return apiFetch<{ user: PublicUser }>('/api/me', { token });
}

export function apiGetMatches(): Promise<{ matches: MatchSummary[] }> {
  return apiFetch<{ matches: MatchSummary[] }>('/api/matches');
}

export function apiGetMatchState(matchId: string): Promise<MatchStateResponse> {
  return apiFetch<MatchStateResponse>(`/api/matches/${encodeURIComponent(matchId)}/state`);
}

export function apiGetMatchBalls(matchId: string, since = 0): Promise<BallsResponse> {
  return apiFetch<BallsResponse>(
    `/api/matches/${encodeURIComponent(matchId)}/balls?since=${encodeURIComponent(String(since))}`
  );
}

export function apiSimulate(
  matchId: string,
  action: 'step' | 'start' | 'pause'
): Promise<SimulateResponse> {
  return apiFetch<SimulateResponse>(`/api/matches/${encodeURIComponent(matchId)}/simulate`, {
    method: 'POST',
    body: JSON.stringify({ action }),
  });
}

export function apiPlacePrediction(
  matchId: string,
  payload: { innings: number; over: number; bucket: PredictionBucket }
): Promise<{ ok: boolean; prediction: MyPrediction }> {
  return apiFetch<{ ok: boolean; prediction: MyPrediction }>(
    `/api/matches/${encodeURIComponent(matchId)}/predictions`,
    {
      method: 'POST',
      body: JSON.stringify(payload),
    }
  );
}

export function apiGetMyPredictions(
  matchId: string
): Promise<{ predictions: MyPrediction[] }> {
  return apiFetch<{ predictions: MyPrediction[] }>(
    `/api/matches/${encodeURIComponent(matchId)}/predictions/mine`
  );
}

export function apiGetLeaderboard(
  matchId: string
): Promise<{ leaderboard: LeaderboardEntry[] }> {
  return apiFetch<{ leaderboard: LeaderboardEntry[] }>(
    `/api/matches/${encodeURIComponent(matchId)}/leaderboard`
  );
}

export function apiGetChatMessages(
  matchId: string
): Promise<{ messages: ChatMessage[] }> {
  return apiFetch<{ messages: ChatMessage[] }>(
    `/api/matches/${encodeURIComponent(matchId)}/chat`
  );
}

export function apiPostChatMessage(
  matchId: string,
  text: string
): Promise<{ message: ChatMessage }> {
  return apiFetch<{ message: ChatMessage }>(
    `/api/matches/${encodeURIComponent(matchId)}/chat`,
    {
      method: 'POST',
      body: JSON.stringify({ text }),
    }
  );
}

export function apiAskMatch(
  matchId: string,
  question: string
): Promise<AskResponse> {
  return apiFetch<AskResponse>(`/api/matches/${encodeURIComponent(matchId)}/ask`, {
    method: 'POST',
    body: JSON.stringify({ question }),
  });
}

export function apiGetSummary(
  matchId: string,
  innings?: number
): Promise<{ summary: InningsSummary | null }> {
  const qs = innings !== undefined ? `?innings=${encodeURIComponent(String(innings))}` : '';
  return apiFetch<{ summary: InningsSummary | null }>(
    `/api/matches/${encodeURIComponent(matchId)}/summary${qs}`
  );
}
