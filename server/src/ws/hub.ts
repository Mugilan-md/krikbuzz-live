import type http from 'node:http';
import { WebSocket, WebSocketServer, type RawData } from 'ws';
import type { DbPool } from '../db/pool.js';
import type { BallEventPayload, ScoreboardState } from '../domain/types.js';
import { applyBallToScoreboard, formatOvers, formatRunRate, toScoreSnapshot } from '../domain/scoreboard.js';
import { getMatchRow, getOldestSeq, toBallEventPayload } from '../services/matches.js';
import { logger } from '../logger.js';
import type { SequencedFrame } from './replay.js';

export type ReplayFetcher = (
  matchId: string,
  since: number,
  onBatch: (frames: SequencedFrame[]) => void
) => Promise<void>;

export type MatchInfoFetcher = (
  matchId: string
) => Promise<{ lastSeq: number; oldestSeq?: number | null } | null>;

interface ClientEntry {
  ws: WebSocket;
  matchId: string;
  mode: 'buffering' | 'live';
  isAlive: boolean;
  lastSentSeq: number;
  buffer: SequencedFrame[];
  nonBallBuffer: string[];
}

export interface WsHubOptions {
  path?: string;
  heartbeatIntervalMs?: number;
  maxBufferedAmountBytes?: number;
  maxReplayBufferSize?: number;
  maxConnections?: number;
  replayBatchSize?: number;
  replayFetcher?: ReplayFetcher;
  matchInfoFetcher?: MatchInfoFetcher;
}

const DEFAULT_HEARTBEAT_MS = 15_000;
const DEFAULT_MAX_BUFFERED_BYTES = 1 * 1024 * 1024; // 1 MB
const DEFAULT_MAX_REPLAY_BUFFER = 500;
const DEFAULT_MAX_CONNECTIONS = 2000;
const DEFAULT_REPLAY_BATCH_SIZE = 200;

interface BallRow {
  id: string;
  match_id: string;
  seq: number;
  innings: number;
  over: number;
  ball_in_over: number;
  delivery_in_over: number;
  legal: boolean;
  runs_bat: number;
  extras: number;
  extra_type: BallEventPayload['extraType'];
  wicket: boolean;
  wicket_type: BallEventPayload['wicketType'];
  batter: string;
  non_striker: string | null;
  bowler: string;
  commentary: string | null;
  commentary_source?: 'template' | 'ai' | null;
  created_at: Date | string;
}

/**
 * Streams missed balls (seq > since) in bounded batches using O(batch) memory.
 * Computes exact running score snapshots incrementally via SQL seed + applyBallToScoreboard.
 */
export async function streamBallsReplayFromDb(
  pool: DbPool,
  matchId: string,
  since: number,
  batchSize: number,
  onBatch: (frames: SequencedFrame[]) => void
): Promise<void> {
  // Seed per-innings running scoreboard state for balls <= since via SQL aggregates (no full load)
  const seedMap = new Map<number, ScoreboardState>();
  if (since > 0) {
    const { rows: seedRows } = await pool.query<{
      innings: number;
      runs: string;
      wickets: string;
      legal_balls: string;
      max_over: number;
      max_seq: number;
    }>(
      `SELECT
         innings,
         COALESCE(SUM(runs_bat + extras), 0) AS runs,
         COALESCE(SUM(CASE WHEN wicket THEN 1 ELSE 0 END), 0) AS wickets,
         COALESCE(SUM(CASE WHEN legal THEN 1 ELSE 0 END), 0) AS legal_balls,
         MAX(over) AS max_over,
         MAX(seq) AS max_seq
       FROM balls
       WHERE match_id = $1 AND seq <= $2
       GROUP BY innings`,
      [matchId, since]
    );

    for (const r of seedRows) {
      const legalBalls = Number(r.legal_balls);
      const runs = Number(r.runs);
      const wickets = Number(r.wickets);
      const currentOverLegalBalls = legalBalls % 6 === 0 && legalBalls > 0 ? 6 : legalBalls % 6;
      const currentOver = currentOverLegalBalls >= 6 ? r.max_over + 1 : r.max_over;
      seedMap.set(r.innings, {
        runs,
        wickets,
        overs: formatOvers(legalBalls),
        legalBalls,
        runRate: formatRunRate(runs, legalBalls),
        innings: r.innings,
        currentOver,
        nextOver: r.max_over + 1,
        currentOverDeliveries: currentOverLegalBalls,
        currentOverLegalBalls,
        striker: null,
        nonStriker: null,
        bowler: null,
        lastSeq: r.max_seq,
      });
    }
  }

  let cursorSeq = since;
  while (true) {
    const { rows } = await pool.query<BallRow>(
      `SELECT id, match_id, seq, innings, over, ball_in_over, delivery_in_over,
              legal, runs_bat, extras, extra_type, wicket, wicket_type,
              batter, non_striker, bowler, commentary, commentary_source, created_at
       FROM balls
       WHERE match_id = $1 AND seq > $2
       ORDER BY seq ASC
       LIMIT $3`,
      [matchId, cursorSeq, batchSize]
    );

    if (rows.length === 0) break;

    const frames: SequencedFrame[] = [];
    for (const row of rows) {
      const ball = {
        id: row.id,
        matchId: row.match_id,
        seq: row.seq,
        innings: row.innings,
        over: row.over,
        ballInOver: row.ball_in_over,
        deliveryInOver: row.delivery_in_over,
        legal: row.legal,
        runsBat: row.runs_bat,
        extras: row.extras,
        extraType: row.extra_type,
        wicket: row.wicket,
        wicketType: row.wicket_type,
        batter: row.batter,
        nonStriker: row.non_striker ?? null,
        bowler: row.bowler,
        commentary: row.commentary,
        commentarySource: row.commentary_source ?? (row.commentary ? 'template' : null),
        createdAt:
          row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
      };

      const prev = seedMap.get(ball.innings) ?? null;
      const next = applyBallToScoreboard(prev, ball);
      seedMap.set(ball.innings, next);

      const payload = toBallEventPayload(ball, toScoreSnapshot(next));
      frames.push({ seq: ball.seq, raw: JSON.stringify(payload) });
      cursorSeq = ball.seq;
    }

    onBatch(frames);
    if (rows.length < batchSize) break;
  }
}

export class WsHub {
  private readonly wss: WebSocketServer;
  private readonly rooms = new Map<string, Set<ClientEntry>>();
  private readonly heartbeatTimer: NodeJS.Timeout;
  private readonly maxBufferedBytes: number;
  private readonly maxReplayBuffer: number;
  private readonly maxConnections: number;
  private readonly replayBatchSize: number;
  private readonly replayFetcher: ReplayFetcher;
  private readonly matchInfoFetcher: MatchInfoFetcher;

  constructor(
    server: http.Server,
    pool: DbPool | null,
    options: WsHubOptions = {}
  ) {
    this.maxBufferedBytes = options.maxBufferedAmountBytes ?? DEFAULT_MAX_BUFFERED_BYTES;
    this.maxReplayBuffer = options.maxReplayBufferSize ?? DEFAULT_MAX_REPLAY_BUFFER;
    this.maxConnections = options.maxConnections ?? DEFAULT_MAX_CONNECTIONS;
    this.replayBatchSize = options.replayBatchSize ?? DEFAULT_REPLAY_BATCH_SIZE;

    this.replayFetcher =
      options.replayFetcher ??
      ((matchId, since, onBatch) => {
        if (!pool) return Promise.resolve();
        return streamBallsReplayFromDb(pool, matchId, since, this.replayBatchSize, onBatch);
      });

    this.matchInfoFetcher =
      options.matchInfoFetcher ??
      (async (matchId) => {
        if (!pool) return null;
        try {
          const [match, oldestSeq] = await Promise.all([
            getMatchRow(pool, matchId),
            getOldestSeq(pool, matchId),
          ]);
          return { lastSeq: match.last_seq, oldestSeq };
        } catch {
          return null;
        }
      });

    this.wss = new WebSocketServer({
      server,
      path: options.path ?? '/ws',
      maxPayload: 16 * 1024,
    });

    this.wss.on('connection', (ws, req) => {
      void this.handleConnection(ws, req);
    });

    const heartbeatMs = options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_MS;
    this.heartbeatTimer = setInterval(() => {
      this.runHeartbeat();
    }, heartbeatMs);
    this.heartbeatTimer.unref();
  }

  getConnectionCount(matchId?: string): number {
    if (matchId) {
      return this.rooms.get(matchId)?.size ?? 0;
    }
    let total = 0;
    for (const set of this.rooms.values()) {
      total += set.size;
    }
    return total;
  }

  /**
   * Hot path: serialize ONCE, send the exact same string to every socket in the room.
   * Zero DB calls, zero LLM calls, zero per-client awaits.
   */
  broadcastBall(matchId: string, event: BallEventPayload): void {
    const room = this.rooms.get(matchId);
    if (!room || room.size === 0) return;

    const raw = JSON.stringify(event);
    const frame: SequencedFrame = { seq: event.seq, raw };

    for (const client of room) {
      if (client.ws.readyState !== WebSocket.OPEN) continue;

      if (client.mode === 'buffering') {
        if (client.buffer.length >= this.maxReplayBuffer) {
          client.ws.close(1013, 'Replay buffer overflow; reconnect with since');
          this.removeClient(client);
          continue;
        }
        client.buffer.push(frame);
        continue;
      }

      if (client.ws.bufferedAmount > this.maxBufferedBytes) {
        logger.warn({ matchId, bufferedAmount: client.ws.bufferedAmount }, 'Closing slow WS client');
        client.ws.close(1013, 'Backpressure; reconnect with since');
        this.removeClient(client);
        continue;
      }

      if (event.seq <= client.lastSentSeq) {
        continue;
      }

      client.lastSentSeq = event.seq;
      client.ws.send(raw);
    }
  }

  /**
   * Broadcasts non-ball events (commentary, leaderboard, chat, summary, status).
   * Serializes once per broadcast.
   */
  broadcastEvent(matchId: string, payload: Record<string, unknown>): void {
    const room = this.rooms.get(matchId);
    if (!room || room.size === 0) return;

    const raw = JSON.stringify(payload);
    for (const client of room) {
      if (client.ws.readyState !== WebSocket.OPEN) continue;

      if (client.mode === 'buffering') {
        if (client.nonBallBuffer.length < this.maxReplayBuffer) {
          client.nonBallBuffer.push(raw);
        }
        continue;
      }

      if (client.ws.bufferedAmount > this.maxBufferedBytes) {
        client.ws.close(1013, 'Backpressure; reconnect with since');
        this.removeClient(client);
        continue;
      }

      client.ws.send(raw);
    }
  }

  private async handleConnection(ws: WebSocket, req: http.IncomingMessage): Promise<void> {
    const url = new URL(req.url ?? '/ws', 'http://localhost');
    const matchId = (url.searchParams.get('matchId') ?? 'demo').trim() || 'demo';
    const sinceParam = url.searchParams.get('since');

    let parsedSince: number | null = null;
    if (sinceParam !== null && sinceParam !== '') {
      const n = Number(sinceParam);
      if (!Number.isInteger(n) || n < 0) {
        ws.send(
          JSON.stringify({
            type: 'error',
            error: 'invalid_since',
            message: 'since must be a non-negative integer',
          })
        );
        ws.close(1008, 'Invalid since parameter');
        return;
      }
      parsedSince = n;
    }

    // Enforce global WS connection limit (no per-IP limit below 200)
    if (this.getConnectionCount() >= this.maxConnections) {
      ws.close(1013, 'Server at maximum WebSocket capacity');
      return;
    }

    // Register socket in buffering mode BEFORE any async DB query
    const client: ClientEntry = {
      ws,
      matchId,
      mode: 'buffering',
      isAlive: true,
      lastSentSeq: parsedSince ?? 0,
      buffer: [],
      nonBallBuffer: [],
    };
    this.addClient(client);
    logger.info({ event: 'ws_connect', matchId, clients: this.getConnectionCount() }, 'WS connected');

    ws.on('pong', () => {
      client.isAlive = true;
    });

    ws.on('message', (_data: RawData) => {
      // Read-only stream; actions go through REST with JWT auth
    });

    ws.on('close', (code) => {
      this.removeClient(client);
      logger.info({ event: 'ws_disconnect', matchId, code, clients: this.getConnectionCount() }, 'WS disconnected');
    });

    ws.on('error', (err) => {
      logger.warn({ matchId, err: err.message }, 'WebSocket client error');
      this.removeClient(client);
    });

    try {
      const matchInfo = await this.matchInfoFetcher(matchId);
      if (!matchInfo) {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(
            JSON.stringify({
              type: 'error',
              error: 'match_not_found',
              message: `Match '${matchId}' not found`,
            })
          );
          ws.close(1008, 'Match not found');
        }
        this.removeClient(client);
        return;
      }

      const effectiveSince = parsedSince !== null ? parsedSince : matchInfo.lastSeq;
      const oldestSeq = matchInfo.oldestSeq ?? null;
      const truncated = oldestSeq !== null && effectiveSince < oldestSeq - 1;
      client.lastSentSeq = effectiveSince;

      if (ws.readyState !== WebSocket.OPEN) {
        this.removeClient(client);
        return;
      }

      // Send hello immediately
      ws.send(
        JSON.stringify({
          type: 'hello',
          matchId,
          lastSeq: matchInfo.lastSeq,
          since: effectiveSince,
          ...(truncated ? { truncated: true, oldestSeq } : oldestSeq !== null ? { oldestSeq } : {}),
          ts: new Date().toISOString(),
        })
      );

      // Step 3: Query DB for seq > effectiveSince in ascending order and send in batches
      await this.replayFetcher(matchId, effectiveSince, (frames) => {
        if (ws.readyState !== WebSocket.OPEN) return;
        for (const frame of frames) {
          if (frame.seq <= client.lastSentSeq) continue;
          ws.send(frame.raw);
          client.lastSentSeq = frame.seq;
        }
      });

      if (ws.readyState !== WebSocket.OPEN) {
        this.removeClient(client);
        return;
      }

      // Step 4: Flush buffered live balls, skipping any seq <= lastSentSeq, then go live
      if (client.buffer.length > 0) {
        const sorted = client.buffer.sort((a, b) => a.seq - b.seq);
        for (const frame of sorted) {
          if (frame.seq <= client.lastSentSeq) continue;
          ws.send(frame.raw);
          client.lastSentSeq = frame.seq;
        }
        client.buffer.length = 0;
      }

      if (client.nonBallBuffer.length > 0) {
        for (const raw of client.nonBallBuffer) {
          ws.send(raw);
        }
        client.nonBallBuffer.length = 0;
      }

      client.mode = 'live';
    } catch (err) {
      logger.warn(
        { matchId, err: err instanceof Error ? err.message : String(err) },
        'WS replay failed; closing socket so client can retry'
      );
      if (ws.readyState === WebSocket.OPEN) {
        ws.close(1011, 'Replay failed');
      }
      this.removeClient(client);
    }
  }

  private addClient(client: ClientEntry): void {
    let room = this.rooms.get(client.matchId);
    if (!room) {
      room = new Set();
      this.rooms.set(client.matchId, room);
    }
    room.add(client);
  }

  private removeClient(client: ClientEntry): void {
    const room = this.rooms.get(client.matchId);
    if (!room) return;
    room.delete(client);
    client.buffer.length = 0;
    client.nonBallBuffer.length = 0;
    if (room.size === 0) {
      this.rooms.delete(client.matchId);
    }
  }

  private runHeartbeat(): void {
    for (const room of this.rooms.values()) {
      for (const client of room) {
        if (!client.isAlive) {
          client.ws.terminate();
          this.removeClient(client);
          continue;
        }
        client.isAlive = false;
        if (client.ws.readyState === WebSocket.OPEN) {
          client.ws.ping();
        }
      }
    }
  }

  close(): Promise<void> {
    clearInterval(this.heartbeatTimer);
    for (const room of this.rooms.values()) {
      for (const client of room) {
        client.ws.close(1001, 'Server shutting down');
      }
    }
    this.rooms.clear();
    return new Promise((resolve) => {
      this.wss.close(() => resolve());
    });
  }
}
