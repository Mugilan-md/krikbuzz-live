import { render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OfflineBanner } from './components/OfflineBanner';
import { MatchListView } from './views/MatchListView';
import {
  formatSavedAtHhMm,
  loadMatchDetailSnapshot,
  loadMatchesSnapshot,
  OFFLINE_SNAPSHOT_KEY,
  saveMatchDetailSnapshot,
  saveMatchesSnapshot,
} from './lib/offlineSnapshot';
import type { BallMessage } from './hooks/useMatchSocket';
import type { MatchStateResponse, MatchSummary } from './lib/types';

const sampleMatch: MatchSummary = {
  id: 'demo',
  title: 'Deccan Royals vs Coastal Strikers',
  teamA: 'Deccan Royals',
  teamB: 'Coastal Strikers',
  status: 'live',
  lastSeq: 12,
  score: { runs: 24, wickets: 1, overs: '2.0', legalBalls: 12, runRate: '12.00', innings: 1 },
};

const sampleState: MatchStateResponse = {
  match: {
    id: 'demo',
    title: 'Deccan Royals vs Coastal Strikers',
    teamA: 'Deccan Royals',
    teamB: 'Coastal Strikers',
    status: 'live',
    lastSeq: 12,
  },
  score: sampleMatch.score,
  currentInnings: 1,
  currentOver: 2,
  nextInnings: 1,
  nextOver: 3,
  oversPerInnings: 5,
  currentOverDeliveries: 6,
  currentOverLegalBalls: 6,
  striker: 'Aarav Rao',
  nonStriker: 'Dev Malhotra',
  bowler: 'Mohit Kapoor',
  lastSeq: 12,
  simulatorRunning: true,
};

const sampleBalls: BallMessage[] = Array.from({ length: 60 }, (_, idx) => ({
  type: 'ball',
  seq: idx + 1,
  matchId: 'demo',
  innings: 1,
  over: Math.floor(idx / 6) + 1,
  ball: (idx % 6) + 1,
  deliveryInOver: (idx % 6) + 1,
  legal: true,
  runs: 1,
  extras: 0,
  extraType: null,
  wicket: false,
  wicketType: null,
  batter: 'Aarav Rao',
  nonStriker: 'Dev Malhotra',
  bowler: 'Mohit Kapoor',
  commentary: '1 run',
  score: { runs: idx + 1, wickets: 0, overs: '1.0', legalBalls: idx + 1, runRate: '6.00', innings: 1 },
  ts: '2026-12-26T06:00:00.000Z',
}));

function setNavigatorOnline(value: boolean) {
  Object.defineProperty(window.navigator, 'onLine', {
    value,
    configurable: true,
  });
}

describe('Offline scorecard snapshot & fallback', () => {
  beforeEach(() => {
    localStorage.clear();
    setNavigatorOnline(true);
    vi.restoreAllMocks();
  });

  afterEach(() => {
    setNavigatorOnline(true);
  });

  it('saves and restores snapshots capped at 50 balls with zero tokens or user data', () => {
    localStorage.setItem('krikbuzz_token', 'SHOULD_NOT_BE_IN_SNAPSHOT');
    saveMatchesSnapshot([sampleMatch], '2026-12-26T06:30:00.000Z');
    saveMatchDetailSnapshot(
      'demo',
      { state: sampleState, balls: sampleBalls, summary: null },
      '2026-12-26T06:35:00.000Z'
    );

    const mSnap = loadMatchesSnapshot();
    expect(mSnap?.matches).toHaveLength(1);
    expect(mSnap?.matches[0]?.teamA).toBe('Deccan Royals');

    const dSnap = loadMatchDetailSnapshot('demo');
    expect(dSnap?.balls).toHaveLength(50);
    expect(dSnap?.balls[0]?.seq).toBe(11);
    expect(dSnap?.balls[49]?.seq).toBe(60);

    const raw = localStorage.getItem(OFFLINE_SNAPSHOT_KEY) ?? '';
    expect(raw).not.toContain('SHOULD_NOT_BE_IN_SNAPSHOT');
    expect(raw).not.toContain('password');
    expect(raw).not.toContain('email');
    expect(raw).not.toContain('token');
  });

  it('renders cached match list and offline banner when fetch rejects', async () => {
    const savedIso = '2026-12-26T06:35:00.000Z';
    const expectedHhMm = formatSavedAtHhMm(savedIso)!;
    saveMatchesSnapshot([sampleMatch], savedIso);
    globalThis.fetch = vi.fn(() => Promise.reject(new TypeError('Failed to fetch'))) as typeof fetch;

    render(<MatchListView onSelectMatch={() => {}} />);
    await waitFor(() => {
      expect(screen.getAllByText(/Deccan Royals/i).length).toBeGreaterThan(0);
    });
    expect(screen.getByText(new RegExp(`Offline, showing the last update at ${expectedHhMm}`))).toBeTruthy();
    expect(screen.getByRole('button', { name: /retry/i })).toBeTruthy();
  });

  it('renders cached match list and OfflineBanner when navigator.onLine is false', async () => {
    const savedIso = '2026-12-26T06:40:00.000Z';
    const expectedHhMm = formatSavedAtHhMm(savedIso)!;
    saveMatchesSnapshot([sampleMatch], savedIso);
    setNavigatorOnline(false);

    render(
      <>
        <OfflineBanner />
        <MatchListView onSelectMatch={() => {}} />
      </>
    );

    await waitFor(() => {
      expect(screen.getAllByText(/Deccan Royals/i).length).toBeGreaterThan(0);
    });
    expect(screen.getAllByText(new RegExp(`Offline, showing the last update at ${expectedHhMm}`)).length).toBeGreaterThan(0);
  });

  it('shows a friendly message when offline with no saved snapshot yet', async () => {
    setNavigatorOnline(false);
    render(<MatchListView onSelectMatch={() => {}} />);

    await waitFor(() => {
      expect(screen.getByText(/no saved scorecard is available yet/i)).toBeTruthy();
    });
    expect(screen.getByRole('button', { name: /retry/i })).toBeTruthy();
  });
});
