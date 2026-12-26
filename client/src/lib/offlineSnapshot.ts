import type { BallMessage } from '../hooks/useMatchSocket';
import type { InningsSummary, MatchStateResponse, MatchSummary } from './types';

export const OFFLINE_SNAPSHOT_KEY = 'krikbuzz_offline_snapshot_v1';
const LAST_CACHED_KEY = 'krikbuzz_last_cached_at';
const MAX_SNAPSHOT_BYTES = 200 * 1024; // 200 KB cap
const MAX_CACHED_BALLS = 50;

export interface MatchDetailSnapshot {
  state: MatchStateResponse;
  balls: BallMessage[];
  summary: InningsSummary | null;
  savedAt: string;
}

export interface OfflineSnapshotData {
  matches: MatchSummary[];
  matchesSavedAt: string | null;
  byMatch: Record<string, MatchDetailSnapshot>;
  savedAt: string;
}

export function formatSavedAtHhMm(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function readRaw(): OfflineSnapshotData {
  try {
    const raw = localStorage.getItem(OFFLINE_SNAPSHOT_KEY);
    if (!raw) return { matches: [], matchesSavedAt: null, byMatch: {}, savedAt: '' };
    const parsed = JSON.parse(raw) as Partial<OfflineSnapshotData>;
    return {
      matches: Array.isArray(parsed.matches) ? parsed.matches : [],
      matchesSavedAt: typeof parsed.matchesSavedAt === 'string' ? parsed.matchesSavedAt : null,
      byMatch: parsed.byMatch && typeof parsed.byMatch === 'object' ? parsed.byMatch : {},
      savedAt: typeof parsed.savedAt === 'string' ? parsed.savedAt : '',
    };
  } catch {
    return { matches: [], matchesSavedAt: null, byMatch: {}, savedAt: '' };
  }
}

function writeRaw(data: OfflineSnapshotData): void {
  try {
    let serialized = JSON.stringify(data);
    // Enforce size limit by shrinking balls first, then dropping older matches
    if (serialized.length > MAX_SNAPSHOT_BYTES) {
      for (const id of Object.keys(data.byMatch)) {
        const entry = data.byMatch[id];
        if (entry && entry.balls.length > 20) {
          entry.balls = entry.balls.slice(-20);
        }
      }
      serialized = JSON.stringify(data);
    }
    if (serialized.length > MAX_SNAPSHOT_BYTES) {
      const ids = Object.keys(data.byMatch);
      while (ids.length > 1 && serialized.length > MAX_SNAPSHOT_BYTES) {
        const oldest = ids.shift();
        if (oldest) delete data.byMatch[oldest];
        serialized = JSON.stringify(data);
      }
    }
    if (serialized.length <= MAX_SNAPSHOT_BYTES) {
      localStorage.setItem(OFFLINE_SNAPSHOT_KEY, serialized);
      if (data.savedAt) {
        localStorage.setItem(LAST_CACHED_KEY, data.savedAt);
      }
    }
  } catch {
    // Ignore storage quota or private-mode errors
  }
}

/**
 * Saves ONLY public match summary data (never tokens, emails, or user info).
 */
export function saveMatchesSnapshot(matches: MatchSummary[], nowIso = new Date().toISOString()): void {
  const prev = readRaw();
  // Whitelist strictly public MatchSummary fields
  const cleanMatches: MatchSummary[] = matches.map((m) => ({
    id: m.id,
    title: m.title,
    teamA: m.teamA,
    teamB: m.teamB,
    status: m.status,
    lastSeq: m.lastSeq,
    score: m.score,
  }));
  writeRaw({
    ...prev,
    matches: cleanMatches,
    matchesSavedAt: nowIso,
    savedAt: nowIso,
  });
}

export function loadMatchesSnapshot(): { matches: MatchSummary[]; savedAt: string } | null {
  const data = readRaw();
  if (data.matches.length === 0 || !data.matchesSavedAt) return null;
  return { matches: data.matches, savedAt: data.matchesSavedAt };
}

/**
 * Saves compact match state + latest 50 balls + summary (never tokens or user info).
 */
export function saveMatchDetailSnapshot(
  matchId: string,
  detail: {
    state: MatchStateResponse;
    balls: BallMessage[];
    summary: InningsSummary | null;
  },
  nowIso = new Date().toISOString()
): void {
  const prev = readRaw();
  const latestBalls = detail.balls.slice(-MAX_CACHED_BALLS);
  const cleanState: MatchStateResponse = {
    match: {
      id: detail.state.match.id,
      title: detail.state.match.title,
      teamA: detail.state.match.teamA,
      teamB: detail.state.match.teamB,
      status: detail.state.match.status,
      lastSeq: detail.state.match.lastSeq,
    },
    score: detail.state.score,
    currentInnings: detail.state.currentInnings,
    currentOver: detail.state.currentOver,
    nextInnings: detail.state.nextInnings,
    nextOver: detail.state.nextOver,
    oversPerInnings: detail.state.oversPerInnings,
    currentOverDeliveries: detail.state.currentOverDeliveries,
    currentOverLegalBalls: detail.state.currentOverLegalBalls,
    striker: detail.state.striker,
    nonStriker: detail.state.nonStriker,
    bowler: detail.state.bowler,
    lastSeq: detail.state.lastSeq,
    simulatorRunning: detail.state.simulatorRunning,
  };
  prev.byMatch[matchId] = {
    state: cleanState,
    balls: latestBalls,
    summary: detail.summary,
    savedAt: nowIso,
  };
  prev.savedAt = nowIso;
  writeRaw(prev);
}

export function loadMatchDetailSnapshot(matchId: string): MatchDetailSnapshot | null {
  const data = readRaw();
  return data.byMatch[matchId] ?? null;
}

export function getLastSnapshotTime(): string | null {
  try {
    return localStorage.getItem(LAST_CACHED_KEY) ?? (readRaw().savedAt || null);
  } catch {
    return null;
  }
}
