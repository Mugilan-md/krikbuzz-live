import {
  getErrorCode,
  isTransientDbError,
  sanitizeDbErrorMessage,
  type DbPool,
} from '../db/pool.js';
import type { BallEventPayload, ScoreboardState } from '../domain/types.js';
import { computeScoreboard } from '../domain/scoreboard.js';
import {
  deriveCursorFromBalls,
  generateNextDelivery,
  type Rng,
  type SimulatorCursor,
} from '../domain/simulator.js';
import { getLatestInningsBalls, insertBallWithSeq } from './matches.js';
import { logger } from '../logger.js';

export type BallListener = (event: BallEventPayload) => void;

export interface SimulatorOptions {
  matchId: string;
  intervalMs: number;
  oversPerInnings: number;
  rng?: Rng;
  onBall?: BallListener;
}

export class MatchSimulator {
  private cursor: SimulatorCursor | null = null;
  private scoreboard: ScoreboardState | null = null;
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private inFlightPromise: Promise<BallEventPayload> | null = null;
  private readonly intervalMs: number;
  private readonly oversPerInnings: number;
  private readonly rng: Rng;
  private readonly listeners = new Set<BallListener>();

  constructor(
    private readonly pool: DbPool,
    private readonly options: SimulatorOptions
  ) {
    this.intervalMs = Math.min(options.intervalMs, 3000);
    this.oversPerInnings = options.oversPerInnings;
    this.rng = options.rng ?? Math.random;
    if (options.onBall) {
      this.listeners.add(options.onBall);
    }
  }

  onBall(listener: BallListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  isRunning(): boolean {
    return this.running;
  }

  getScoreboard(): ScoreboardState | null {
    return this.scoreboard;
  }

  async initFromDb(): Promise<void> {
    const balls = await getLatestInningsBalls(this.pool, this.options.matchId);
    this.cursor = deriveCursorFromBalls(balls, this.oversPerInnings);
    this.scoreboard = computeScoreboard(balls);
    logger.info(
      {
        matchId: this.options.matchId,
        innings: this.cursor.innings,
        over: this.cursor.over,
        legalBallsInOver: this.cursor.legalBallsInOver,
        runs: this.scoreboard.runs,
        wickets: this.scoreboard.wickets,
      },
      'Simulator initialized from DB'
    );
  }

  /**
   * Starts a strictly non-overlapping self-scheduling setTimeout loop.
   * Never uses setInterval, so slow DB calls or retries can never stack up ticks.
   */
  start(): void {
    if (this.running) return;
    this.running = true;
    this.scheduleNextTick();
    logger.info(
      { matchId: this.options.matchId, intervalMs: this.intervalMs },
      'Simulator started (non-overlapping setTimeout loop)'
    );
  }

  private scheduleNextTick(): void {
    if (!this.running || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.tick().finally(() => {
        if (this.running) {
          this.scheduleNextTick();
        }
      });
    }, this.intervalMs);
    this.timer.unref();
  }

  pause(): void {
    this.running = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    logger.info({ matchId: this.options.matchId }, 'Simulator paused');
  }

  /**
   * Executes one scheduled simulator tick. Never throws or stops the loop on
   * transient DB errors — logs a warning and skips the tick so the next one retries.
   */
  async tick(): Promise<BallEventPayload | null> {
    try {
      return await this.step();
    } catch (err) {
      if (isTransientDbError(err)) {
        logger.warn(
          {
            matchId: this.options.matchId,
            code: getErrorCode(err),
            error: sanitizeDbErrorMessage(err),
          },
          'Transient DB error during simulator tick; skipping tick and retrying next interval'
        );
        return null;
      }
      logger.error(
        {
          matchId: this.options.matchId,
          code: getErrorCode(err),
          error: sanitizeDbErrorMessage(err),
        },
        'Unexpected error during simulator tick; continuing loop'
      );
      return null;
    }
  }

  /**
   * Strictly non-overlapping step: if a step is already in flight, callers share
   * the single in-flight promise instead of spawning recursive retry loops.
   */
  step(): Promise<BallEventPayload> {
    if (this.inFlightPromise) {
      return this.inFlightPromise;
    }

    const promise = this.executeStep().finally(() => {
      this.inFlightPromise = null;
    });
    this.inFlightPromise = promise;
    return promise;
  }

  private async executeStep(): Promise<BallEventPayload> {
    if (!this.cursor) {
      await this.initFromDb();
    }

    const { delivery, nextCursor } = generateNextDelivery(
      this.cursor!,
      this.oversPerInnings,
      this.rng
    );

    // seq allocation + ball insert happen atomically in one transaction inside insertBallWithSeq.
    // Scoreboard is updated incrementally in O(1) using previousScoreboard (no full-innings SELECT).
    // On failure, neither cursor nor scoreboard is mutated so no ball/seq is skipped.
    const { event, scoreboard } = await insertBallWithSeq(
      this.pool,
      this.options.matchId,
      delivery,
      this.scoreboard
    );

    this.cursor = nextCursor;
    this.scoreboard = scoreboard;

    // Stamp live broadcast time on the server clock (after DB commit) so clients
    // and load tests measure true broadcast latency rather than DB clock skew.
    const broadcastEvent: BallEventPayload = {
      ...event,
      ts: new Date().toISOString(),
    };

    for (const listener of this.listeners) {
      try {
        listener(broadcastEvent);
      } catch (err) {
        logger.error({ err }, 'Simulator ball listener failed');
      }
    }

    return broadcastEvent;
  }
}
