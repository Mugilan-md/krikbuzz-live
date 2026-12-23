import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  useMatchSocket,
  type BallMessage,
  type CommentaryMessage,
  type ConnectionState,
  type ScoreSnapshot,
} from '../hooks/useMatchSocket';
import { ApiError, apiGetMatchBalls, apiGetMatchState } from '../lib/api';
import type { MatchStateResponse, MatchTab, PublicUser } from '../lib/types';
import { BallFeed } from '../components/BallFeed';
import { MatchTabBar } from '../components/BottomNav';
import { CaughtUpToast } from '../components/CaughtUpToast';
import { ComingSoonTab } from '../components/ComingSoonTab';
import { ScoreboardHeader } from '../components/ScoreboardHeader';
import { SimulatorPanel } from '../components/SimulatorPanel';
import { ErrorState, FeedSkeleton, ScoreboardSkeleton } from '../components/States';

interface MatchCentreViewProps {
  matchId: string;
  user: PublicUser | null;
  onConnectionStateChange: (state: ConnectionState) => void;
  onBack: () => void;
}

const ANNOUNCE_THROTTLE_MS = 3500;
const INITIAL_BALL_WINDOW = 200;
const MAX_FEED_BALLS = 300;

export function MatchCentreView({
  matchId,
  user,
  onConnectionStateChange,
  onBack,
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

  const lastAnnouncedAtRef = useRef<number>(0);

  const loadInitial = useCallback(async () => {
    setLoading(true);
    setError(null);
    setErrorStatus(null);
    setReadyForSocket(false);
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
      const latestWithNonStriker = [...trimmed].reverse().find((b) => Boolean(b.nonStriker));
      setNonStriker(stateRes.nonStriker ?? latestWithNonStriker?.nonStriker ?? null);
      const highestSeq = trimmed.reduce((acc, b) => Math.max(acc, b.seq), stateRes.lastSeq);
      setInitialLastSeq(highestSeq);
      setReadyForSocket(true);
    } catch (err) {
      if (err instanceof ApiError) {
        setError(err.message);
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
      return {
        ...prev,
        score: ball.score,
        currentInnings: ball.innings,
        currentOver: ball.over,
        striker: ball.batter,
        bowler: ball.bowler,
        lastSeq: Math.max(prev.lastSeq, ball.seq),
      };
    });

    // Throttled aria-live announcements (always announce wickets immediately!)
    const now = Date.now();
    if (ball.wicket || now - lastAnnouncedAtRef.current >= ANNOUNCE_THROTTLE_MS) {
      lastAnnouncedAtRef.current = now;
      const summary = ball.wicket
        ? `Wicket! ${ball.batter} out. Score ${ball.score.runs} for ${ball.score.wickets}`
        : `Over ${ball.over - 1}.${ball.ball}, ${ball.runs + ball.extras} runs. Score ${ball.score.runs} for ${ball.score.wickets}`;
      setLiveAnnouncement(summary);
    }
  }, []);

  const handleCommentary = useCallback((msg: CommentaryMessage) => {
    setBalls((prev) =>
      prev.map((b) => (b.seq === msg.seq ? { ...b, commentary: msg.text } : b))
    );
  }, []);

  const { connectionState, caughtUpCount, clearCaughtUp } = useMatchSocket({
    matchId,
    initialSince: initialLastSeq,
    enabled: readyForSocket,
    onBall: handleBall,
    onCommentary: handleCommentary,
  });

  useEffect(() => {
    onConnectionStateChange(connectionState);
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

      {user?.role === 'admin' && (
        <SimulatorPanel
          matchId={matchId}
          initialRunning={matchState.simulatorRunning}
          onStatusChange={(running) =>
            setMatchState((prev) => (prev ? { ...prev, simulatorRunning: running } : prev))
          }
        />
      )}

      <MatchTabBar activeTab={activeTab} onChange={setActiveTab} />

      <div role="tabpanel" aria-label={`${activeTab} panel`}>
        {activeTab === 'live' && (
          <BallFeed balls={balls} liveAnnouncement={liveAnnouncement} />
        )}

        {activeTab === 'predict' && (
          <ComingSoonTab
            title="Over Predictions"
            description="Predict the runs bucket (0-5, 6-10, 11+) for the next over and earn points automatically."
          />
        )}

        {activeTab === 'board' && (
          <ComingSoonTab
            title="Leaderboard"
            description="Live fan rankings updated every time an over finishes and predictions are scored."
          />
        )}

        {activeTab === 'chat' && (
          <ComingSoonTab
            title="Fan Chat"
            description="Real-time match chat with rate limiting and two-layer AI moderation."
          />
        )}

        {activeTab === 'ask' && (
          <ComingSoonTab
            title="Ask the Match"
            description="Tool-grounded AI Q&A powered strictly by live match data."
          />
        )}
      </div>

      {caughtUpCount !== null && caughtUpCount > 0 && (
        <CaughtUpToast count={caughtUpCount} onDismiss={clearCaughtUp} />
      )}
    </div>
  );
}
