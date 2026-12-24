import { useEffect, useRef, useState } from 'react';

export type ConnectionState = 'live' | 'reconnecting' | 'offline';

export interface ScoreSnapshot {
  runs: number;
  wickets: number;
  overs: string;
  legalBalls: number;
  runRate: string;
  innings: number;
}

export interface BallMessage {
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
  extraType: 'wide' | 'no-ball' | 'bye' | 'leg-bye' | null;
  wicket: boolean;
  wicketType: 'bowled' | 'caught' | 'lbw' | 'run-out' | 'stumped' | null;
  batter: string;
  nonStriker?: string | null;
  bowler: string;
  commentary: string | null;
  commentarySource?: 'template' | 'ai' | null;
  score: ScoreSnapshot;
  ts: string;
}

export interface CommentaryMessage {
  type: 'commentary';
  seq: number;
  text: string;
  source?: 'template' | 'ai';
}

export interface GenericWsMessage {
  type: string;
  [key: string]: unknown;
}

export interface UseMatchSocketOptions {
  matchId: string;
  initialSince?: number;
  enabled?: boolean;
  onBall?: (ball: BallMessage) => void;
  onCommentary?: (msg: CommentaryMessage) => void;
  onMessage?: (msg: GenericWsMessage) => void;
}

export interface UseMatchSocketResult {
  connectionState: ConnectionState;
  lastSeq: number;
  caughtUpCount: number | null;
  clearCaughtUp: () => void;
}

const MIN_BACKOFF_MS = 500;
const MAX_BACKOFF_MS = 15_000;

export function useMatchSocket(options: UseMatchSocketOptions): UseMatchSocketResult {
  const { matchId, initialSince = 0, enabled = true } = options;

  const [connectionState, setConnectionState] = useState<ConnectionState>(
    enabled ? 'reconnecting' : 'offline'
  );
  const [lastSeq, setLastSeq] = useState<number>(initialSince);
  const [caughtUpCount, setCaughtUpCount] = useState<number | null>(null);

  const lastSeqRef = useRef<number>(initialSince);
  const hadConnectedOnceRef = useRef<boolean>(false);
  const caughtUpInSessionRef = useRef<number>(0);

  const onBallRef = useRef(options.onBall);
  const onCommentaryRef = useRef(options.onCommentary);
  const onMessageRef = useRef(options.onMessage);

  onBallRef.current = options.onBall;
  onCommentaryRef.current = options.onCommentary;
  onMessageRef.current = options.onMessage;

  useEffect(() => {
    lastSeqRef.current = initialSince;
    setLastSeq(initialSince);
    hadConnectedOnceRef.current = false;
  }, [matchId, initialSince]);

  useEffect(() => {
    if (!enabled) {
      setConnectionState('offline');
      return;
    }

    let cancelled = false;
    let ws: WebSocket | null = null;
    let reconnectTimer: number | null = null;
    let attempt = 0;

    const connect = () => {
      if (cancelled) return;

      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const params = new URLSearchParams({ matchId });
      if (hadConnectedOnceRef.current || lastSeqRef.current > 0) {
        params.set('since', String(lastSeqRef.current));
      }
      const url = `${proto}//${window.location.host}/ws?${params.toString()}`;

      const isReconnect = hadConnectedOnceRef.current;
      caughtUpInSessionRef.current = 0;
      setConnectionState('reconnecting');

      ws = new WebSocket(url);

      ws.onopen = () => {
        if (cancelled) {
          ws?.close();
          return;
        }
        attempt = 0;
        hadConnectedOnceRef.current = true;
        setConnectionState('live');
      };

      ws.onmessage = (event) => {
        if (typeof event.data !== 'string') return;
        let msg: GenericWsMessage;
        try {
          msg = JSON.parse(event.data) as GenericWsMessage;
        } catch {
          return;
        }

        if (msg.type === 'ball') {
          const ball = msg as unknown as BallMessage;
          // Dedupe strictly by seq
          if (ball.seq <= lastSeqRef.current) return;
          lastSeqRef.current = ball.seq;
          setLastSeq(ball.seq);
          if (isReconnect) {
            caughtUpInSessionRef.current += 1;
            setCaughtUpCount(caughtUpInSessionRef.current);
          }
          onBallRef.current?.(ball);
          return;
        }

        if (msg.type === 'commentary') {
          onCommentaryRef.current?.(msg as unknown as CommentaryMessage);
          return;
        }

        if (msg.type === 'hello' && typeof msg.lastSeq === 'number' && !isReconnect) {
          if (msg.since === msg.lastSeq && msg.lastSeq > lastSeqRef.current) {
            lastSeqRef.current = msg.lastSeq;
            setLastSeq(msg.lastSeq);
          }
        }

        onMessageRef.current?.(msg);
      };

      ws.onclose = () => {
        if (cancelled) return;
        setConnectionState(navigator.onLine ? 'reconnecting' : 'offline');
        attempt += 1;
        const expDelay = Math.min(MAX_BACKOFF_MS, MIN_BACKOFF_MS * Math.pow(2, attempt - 1));
        const jitter = Math.random() * expDelay * 0.3;
        reconnectTimer = window.setTimeout(connect, Math.round(expDelay + jitter));
      };

      ws.onerror = () => {
        // onclose always follows and handles reconnection
      };
    };

    const handleOffline = () => setConnectionState('offline');
    const handleOnline = () => {
      if (reconnectTimer !== null) {
        window.clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      attempt = 0;
      connect();
    };

    window.addEventListener('offline', handleOffline);
    window.addEventListener('online', handleOnline);

    connect();

    return () => {
      cancelled = true;
      window.removeEventListener('offline', handleOffline);
      window.removeEventListener('online', handleOnline);
      if (reconnectTimer !== null) {
        window.clearTimeout(reconnectTimer);
      }
      ws?.close();
    };
  }, [matchId, enabled]);

  return {
    connectionState,
    lastSeq,
    caughtUpCount,
    clearCaughtUp: () => setCaughtUpCount(null),
  };
}
