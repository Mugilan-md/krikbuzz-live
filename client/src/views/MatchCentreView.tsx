import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  useMatchSocket,
  type BallMessage,
  type CommentaryMessage,
  type ConnectionState,
  type GenericWsMessage,
  type ScoreSnapshot,
} from '../hooks/useMatchSocket';
import { ApiError, apiGetMatchBalls, apiGetMatchState, apiGetSummary } from '../lib/api';
import type { ChatMessage, InningsSummary, LeaderboardEntry, MatchStateResponse, MatchTab, PublicUser } from '../lib/types';
import { AdminStatusCard } from '../components/AdminStatusCard';
import { AskTab } from '../components/AskTab';
import { BallFeed } from '../components/BallFeed';
import { MatchTabBar } from '../components/BottomNav';
import { CaughtUpToast } from '../components/CaughtUpToast';
import { ChatTab } from '../components/ChatTab';
import { InningsSummaryCard } from '../components/InningsSummaryCard';
import { LeaderboardTab } from '../components/LeaderboardTab';
import { PredictTab } from '../components/PredictTab';
import { ScoreboardHeader } from '../components/ScoreboardHeader';
import { SimulatorPanel } from '../components/SimulatorPanel';
import { WicketAlertsToggle } from '../components/WicketAlertsToggle';
import { recordCachedScorecardTime } from '../components/OfflineBanner';
import {
  formatSavedAtHhMm,
  loadMatchDetailSnapshot,
  saveMatchDetailSnapshot,
} from '../lib/offlineSnapshot';
import { ErrorState, FeedSkeleton, ScoreboardSkeleton } from '../components/States';

interface MatchCentreViewProps {
  matchId: string;
  user: PublicUser | null;
  onConnectionStateChange: (state: ConnectionState) => void;
  onBack: () => void;
  onGoAuth: () => void;
}

const ANNOUNCE_THROTTLE_MS = 3500;
const INITIAL_BALL_WINDOW = 200;
const MAX_FEED_BALLS = 300;

export function MatchCentreView({
  matchId,
  user,
  onConnectionStateChange,
  onBack,
  onGoAuth,
}: MatchCentreViewProps) {
  const [matchState, setMatchState] = useState<MatchStateResponse | null>(null);
  const [balls, setBalls] = useState<BallMessage[]>([]);
  const [initialLastSeq, setInitialLastSeq] = useState<number>(0);
  const [readyForSocket, setReadyForSocket] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [errorStatus, setErrorStatus] = useState<number | null>(null);
  const [activeTab, setActiveTab] = useState<MatchTab>('live');
  const [nonStriker, setNonStriker] = useState<string | null>(null);
  const [liveAnnouncement, setLiveAnnouncement] = useState('');
  const [liveLeaderboard, setLiveLeaderboard] = useState<LeaderboardEntry[] | null>(null);
  const [liveChatMessages, setLiveChatMessages] = useState<ChatMessage[]>([]);
  const [latestSummary, setLatestSummary] = useState<InningsSummary | null>(null);
  const [offlineSavedAt, setOfflineSavedAt] = useState<string | null>(null);
  const [predictRefreshSignal, setPredictRefreshSignal] = useState(0);
  const [chatReconnectSignal, setChatReconnectSignal] = useState(0);
  const prevConnRef = useRef<ConnectionState | null>(null);

  const lastAnnouncedAtRef = useRef<number>(0);
  const lastSnapshotSavedAtRef = useRef<number>(0);
  const panelHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const didMountTabRef = useRef(false);

  useEffect(() => {
    if (!didMountTabRef.current) {
      didMountTabRef.current = true;
      return;
    }
    panelHeadingRef.current?.focus();
  }, [activeTab]);

  const loadInitial = useCallback(async () => {
    setLoading(true);
    setError(null);
    setErrorStatus(null);
    setOfflineSavedAt(null);
    setReadyForSocket(false);

    const applyOfflineFallback = (): boolean => {
      const snap = loadMatchDetailSnapshot(matchId);
      if (!snap) return false;
      setMatchState(snap.state);
      setBalls(snap.balls);
      setNonStriker(snap.state.nonStriker ?? null);
      setLatestSummary(snap.summary);
      setInitialLastSeq(snap.state.lastSeq);
      setOfflineSavedAt(snap.savedAt);
      setReadyForSocket(true);
      return true;
    };

    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      if (!applyOfflineFallback()) {
        setError('You are offline and no saved scorecard is available yet. Connect once to cache the live match.');
        setErrorStatus(0);
      }
      setLoading(false);
      return;
    }

    try {
      const stateRes = await apiGetMatchState(matchId);
      const since = Math.max(0, stateRes.lastSeq - INITIAL_BALL_WINDOW);
      const ballsRes = await apiGetMatchBalls(matchId, since);
      const trimmed =
        ballsRes.balls.length > MAX_FEED_BALLS
          ? ballsRes.balls.slice(ballsRes.balls.length - MAX_FEED_BALLS)
          : ballsRes.balls;
      setMatchState(stateRes);
      setBalls(trimmed);
      recordCachedScorecardTime();
      const latestWithNonStriker = [...trimmed].reverse().find((b) => Boolean(b.nonStriker));
      setNonStriker(stateRes.nonStriker ?? latestWithNonStriker?.nonStriker ?? null);
      const highestSeq = trimmed.reduce((acc, b) => Math.max(acc, b.seq), stateRes.lastSeq);
      setInitialLastSeq(highestSeq);
      setReadyForSocket(true);
      saveMatchDetailSnapshot(matchId, { state: stateRes, balls: trimmed, summary: null });
      void apiGetSummary(matchId)
        .then((s) => {
          setLatestSummary(s.summary);
          saveMatchDetailSnapshot(matchId, { state: stateRes, balls: trimmed, summary: s.summary });
        })
        .catch(() => {});
    } catch (err) {
      if (err instanceof ApiError && err.status === 0 && applyOfflineFallback()) {
        return;
      }
      if (err instanceof ApiError) {
        setError(
          err.status === 0
            ? 'You are offline and no saved scorecard is available yet. Connect once to cache the live match.'
            : err.message
        );
        setErrorStatus(err.status);
      } else {
        setError('Unable to load match data.');
        setErrorStatus(0);
      }
    } finally {
      setLoading(false);
    }
  }, [matchId]);

  useEffect(() => {
    void loadInitial();
  }, [loadInitial]);

  // Automatically recover when DB/service is temporarily unavailable (503 or offline)
  useEffect(() => {
    if (!error || (errorStatus !== 503 && errorStatus !== 0)) return;
    const t = window.setTimeout(() => {
      void loadInitial();
    }, 4000);
    return () => window.clearTimeout(t);
  }, [error, errorStatus, loadInitial]);

  const handleBall = useCallback((ball: BallMessage) => {
    setBalls((prev) => {
      if (prev.some((b) => b.seq === ball.seq)) return prev;
      const next = [...prev, ball];
      return next.length > MAX_FEED_BALLS ? next.slice(next.length - MAX_FEED_BALLS) : next;
    });

    if (ball.nonStriker) {
      setNonStriker(ball.nonStriker);
    }

    setMatchState((prev) => {
      if (!prev) return prev;
      const limit = prev.oversPerInnings ?? 5;
      // Keep nextInnings/nextOver in sync with server rollover rule as balls arrive
      const rollToNextInnings =
        (ball.wicket && ball.score.wickets >= 10) || ball.over >= limit;
      const nextInnings = rollToNextInnings
        ? ball.innings + 1
        : prev.nextInnings ?? ball.innings;
      const nextOver = rollToNextInnings ? 1 : Math.max(prev.nextOver, ball.over + 1);
      return {
        ...prev,
        score: ball.score,
        currentInnings: ball.innings,
        currentOver: ball.over,
        nextInnings,
        nextOver,
        striker: ball.batter,
        bowler: ball.bowler,
        lastSeq: Math.max(prev.lastSeq, ball.seq),
      };
    });

    // Automatically switch back to live once online & WS reconnects
    if (offlineSavedAt) {
      setOfflineSavedAt(null);
    }

    // Throttled offline snapshot save (at most once every 5s during live updates)
    const snapNow = Date.now();
    if (snapNow - lastSnapshotSavedAtRef.current >= 5000 && matchState) {
      lastSnapshotSavedAtRef.current = snapNow;
      const nextBalls = [...balls.filter((b) => b.seq !== ball.seq), ball].slice(-50);
      saveMatchDetailSnapshot(matchId, {
        state: {
          ...matchState,
          score: ball.score,
          currentInnings: ball.innings,
          currentOver: ball.over,
          striker: ball.batter,
          nonStriker: ball.nonStriker ?? nonStriker,
          bowler: ball.bowler,
          lastSeq: Math.max(matchState.lastSeq, ball.seq),
        },
        balls: nextBalls,
        summary: latestSummary,
      });
    }

    // Throttled aria-live announcements (always announce wickets immediately!)
    const now = Date.now();
    if (ball.wicket || now - lastAnnouncedAtRef.current >= ANNOUNCE_THROTTLE_MS) {
      lastAnnouncedAtRef.current = now;
      const summary = ball.wicket
        ? `Wicket! ${ball.batter} out. Score ${ball.score.runs} for ${ball.score.wickets}`
        : `Over ${ball.over - 1}.${ball.ball}, ${ball.runs + ball.extras} runs. Score ${ball.score.runs} for ${ball.score.wickets}`;
      setLiveAnnouncement(summary);
    }
  }, [balls, latestSummary, matchId, matchState, nonStriker, offlineSavedAt]);

  const handleCommentary = useCallback((msg: CommentaryMessage) => {
    setBalls((prev) =>
      prev.map((b) =>
        b.seq === msg.seq
          ? { ...b, commentary: msg.text, commentarySource: msg.source ?? 'ai' }
          : b
      )
    );
  }, []);

  const handleWsMessage = useCallback(
    (msg: GenericWsMessage) => {
      if (msg.type === 'over_complete') {
        const over = typeof msg.over === 'number' ? msg.over : 0;
        const runs = typeof msg.runs === 'number' ? msg.runs : 0;
        const bucket = typeof msg.bucket === 'string' ? msg.bucket : '';
        setLiveAnnouncement(`Over ${over} complete: ${runs} runs (${bucket}).`);
        setPredictRefreshSignal((n) => n + 1);
        // Refresh /state so nextInnings/nextOver matches server authoritatively
        void apiGetMatchState(matchId)
          .then((s) => setMatchState(s))
          .catch(() => {});
        return;
      }

      if (msg.type === 'leaderboard' && Array.isArray(msg.leaderboard)) {
        setLiveLeaderboard(msg.leaderboard as LeaderboardEntry[]);
        return;
      }

      if (msg.type === 'summary' && typeof msg.headline === 'string' && Array.isArray(msg.highlights)) {
        setLatestSummary({
          innings: typeof msg.innings === 'number' ? msg.innings : 1,
          headline: msg.headline,
          highlights: msg.highlights.map(String),
        });
        return;
      }

      if (msg.type === 'chat' && typeof msg.id === 'string' && typeof msg.text === 'string') {
        const userObj = msg.user as { id?: string; name?: string } | undefined;
        setLiveChatMessages((prev) => {
          if (prev.some((m) => m.id === msg.id)) return prev;
          const next: ChatMessage[] = [
            ...prev,
            {
              id: msg.id as string,
              user: {
                id: String(userObj?.id ?? ''),
                name: String(userObj?.name ?? 'Fan'),
              },
              text: msg.text as string,
              ts: typeof msg.ts === 'string' ? msg.ts : new Date().toISOString(),
            },
          ];
          return next.length > 100 ? next.slice(next.length - 100) : next;
        });
      }
    },
    [matchId]
  );

  const { connectionState, caughtUpCount, clearCaughtUp } = useMatchSocket({
    matchId,
    initialSince: initialLastSeq,
    enabled: readyForSocket,
    onBall: handleBall,
    onCommentary: handleCommentary,
    onMessage: handleWsMessage,
  });

  useEffect(() => {
    onConnectionStateChange(connectionState);
    if (
      prevConnRef.current &&
      prevConnRef.current !== 'live' &&
      connectionState === 'live'
    ) {
      // Refetch latest 50 chat messages on WS reconnect (deduped by id)
      setChatReconnectSignal((n) => n + 1);
    }
    prevConnRef.current = connectionState;
  }, [connectionState, onConnectionStateChange]);

  const score: ScoreSnapshot = useMemo(() => {
    if (balls.length > 0) {
      const latest = balls.reduce((acc, b) => (b.seq > acc.seq ? b : acc));
      return latest.score;
    }
    return (
      matchState?.score ?? {
        runs: 0,
        wickets: 0,
        overs: '0.0',
        legalBalls: 0,
        runRate: '0.00',
        innings: 1,
      }
    );
  }, [balls, matchState]);

  const thisOverBalls = useMemo(() => {
    if (balls.length === 0) return [];
    const latest = balls.reduce((acc, b) => (b.seq > acc.seq ? b : acc));
    return balls
      .filter((b) => b.innings === latest.innings && b.over === latest.over)
      .sort((a, b) => a.seq - b.seq);
  }, [balls]);

  if (loading) {
    return (
      <div className="space-y-4 py-4">
        <ScoreboardSkeleton />
        <FeedSkeleton />
      </div>
    );
  }

  if (error || !matchState) {
    return (
      <div className="space-y-4 py-6">
        <ErrorState
          message={error ?? 'Match not found.'}
          onRetry={() => void loadInitial()}
        />
        <div className="text-center">
          <button
            type="button"
            onClick={onBack}
            className="inline-flex min-h-[44px] items-center rounded-xl border border-slate-200 px-4 text-sm font-semibold text-slate-700 hover:bg-slate-100 dark:border-slate-800 dark:text-slate-200 dark:hover:bg-slate-900"
          >
            Back to matches
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-4 pb-24 pt-0 sm:py-4 md:pb-8">
      <ScoreboardHeader
        teamA={matchState.match.teamA}
        teamB={matchState.match.teamB}
        score={score}
        striker={matchState.striker}
        nonStriker={nonStriker}
        bowler={matchState.bowler}
        thisOverBalls={thisOverBalls}
        connectionState={connectionState}
      />

      {offlineSavedAt && formatSavedAtHhMm(offlineSavedAt) && (
        <div
          role="status"
          aria-live="polite"
          className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-300 bg-amber-50 px-3.5 py-2.5 text-xs font-semibold text-amber-950 dark:border-amber-800 dark:bg-amber-950/50 dark:text-amber-100"
        >
          <span>Offline, showing the last update at {formatSavedAtHhMm(offlineSavedAt)}</span>
          <button
            type="button"
            onClick={() => void loadInitial()}
            className="inline-flex min-h-[36px] items-center rounded-lg bg-amber-700 px-3 text-xs font-semibold text-white hover:bg-amber-800"
          >
            Retry
          </button>
        </div>
      )}

      <WicketAlertsToggle matchId={matchId} />

      {user?.role === 'admin' && (
        <div className="space-y-3">
          <SimulatorPanel
            matchId={matchId}
            initialRunning={matchState.simulatorRunning}
            onStatusChange={(running) =>
              setMatchState((prev) => (prev ? { ...prev, simulatorRunning: running } : prev))
            }
          />
          <AdminStatusCard />
        </div>
      )}

      <MatchTabBar activeTab={activeTab} onChange={setActiveTab} />

      <div
        id={`panel-${activeTab}`}
        role="tabpanel"
        aria-labelledby={`tab-${activeTab}`}
      >
        <h2
          ref={panelHeadingRef}
          tabIndex={-1}
          className="sr-only focus:not-sr-only focus:mb-2 focus:text-sm focus:font-semibold focus:outline-none"
        >
          {activeTab === 'live'
            ? 'Live ball-by-ball commentary'
            : activeTab === 'predict'
              ? 'Predict the next over'
              : activeTab === 'board'
                ? 'Leaderboard'
                : activeTab === 'chat'
                  ? 'Fan chat'
                  : 'Ask the match'}
        </h2>
        {activeTab === 'live' && (
          <div className="space-y-4">
            {latestSummary && <InningsSummaryCard summary={latestSummary} />}
            <BallFeed balls={balls} liveAnnouncement={liveAnnouncement} />
          </div>
        )}

        {activeTab === 'predict' && (
          <PredictTab
            matchId={matchId}
            user={user}
            nextInnings={matchState.nextInnings ?? matchState.currentInnings}
            nextOver={matchState.nextOver}
            onGoAuth={onGoAuth}
            refreshSignal={predictRefreshSignal}
            onMyPointsChange={(msg) => setLiveAnnouncement(msg)}
          />
        )}

        {activeTab === 'board' && (
          <LeaderboardTab
            matchId={matchId}
            user={user}
            liveLeaderboard={liveLeaderboard}
          />
        )}

        {activeTab === 'chat' && (
          <ChatTab
            matchId={matchId}
            user={user}
            liveMessages={liveChatMessages}
            reconnectSignal={chatReconnectSignal}
            onGoAuth={onGoAuth}
          />
        )}

        {activeTab === 'ask' && (
          <AskTab matchId={matchId} user={user} onGoAuth={onGoAuth} />
        )}
      </div>

      {caughtUpCount !== null && caughtUpCount > 0 && (
        <CaughtUpToast count={caughtUpCount} onDismiss={clearCaughtUp} />
      )}
    </div>
  );
}
