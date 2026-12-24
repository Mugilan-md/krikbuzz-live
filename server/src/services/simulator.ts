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
  now?: () => number;
  onBall?: BallListener;
}

export class MatchSimulator {
  private cursor: SimulatorCursor | null = null;
  private scoreboard: ScoreboardState | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private keepWarmTimer: ReturnType<typeof setInterval> | null = null;
  private nextTickAt = 0;
  private running = false;
  private inFlightPromise: Promise<BallEventPayload> | null = null;
  private readonly intervalMs: number;
  private readonly oversPerInnings: number;
  private readonly rng: Rng;
  private readonly now: () => number;
  private readonly listeners = new Set<BallListener>();

  constructor(
    private readonly pool: DbPool,
    private readonly options: SimulatorOptions
  ) {
    this.intervalMs = Math.min(options.intervalMs, 3000);
    this.oversPerInnings = options.oversPerInnings;
    this.rng = options.rng ?? Math.random;
    this.now = options.now ?? (() => Date.now());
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
   * Starts a fixed-rate, drift-compensated, strictly non-overlapping setTimeout loop.
   * Each tick is scheduled relative to the previous scheduled slot (not completion time),
   * so DB latency does not drift the cadence. If a tick overruns its slot, the next tick
   * fires immediately (delay = 0) after it finishes — never overlapping.
   */
  start(): void {
    if (this.running) return;
    this.running = true;
    this.nextTickAt = this.now() + this.intervalMs;
    this.scheduleAt(this.intervalMs);
    this.startKeepWarm();
    logger.info(
      { matchId: this.options.matchId, intervalMs: this.intervalMs },
      'Simulator started (fixed-rate drift-compensated loop)'
    );
  }

  /**
   * Sends a lightweight SELECT 1 every 20s so the simulator's DB connection
   * stays warm (shorter than pool idleTimeoutMillis of 60s).
   */
  private startKeepWarm(): void {
    if (this.keepWarmTimer) return;
    this.keepWarmTimer = setInterval(() => {
      if (!this.running || this.inFlightPromise) return;
      void this.pool.query('SELECT 1').catch((err) => {
        logger.debug(
          { matchId: this.options.matchId, error: sanitizeDbErrorMessage(err) },
          'Keep-warm ping failed'
        );
      });
    }, 20_000);
    this.keepWarmTimer.unref?.();
  }

  private scheduleAt(delayMs: number): void {
    if (!this.running || this.timer) return;
    const safeDelay = Math.max(0, Math.round(delayMs));
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.tick().finally(() => {
        if (!this.running) return;
        const currentNow = this.now();
        this.nextTickAt += this.intervalMs;
        let nextDelay = this.nextTickAt - currentNow;
        if (nextDelay < 0) {
          // Tick overran its slot: start the next one immediately and re-anchor
          // to prevent an unbounded burst of catch-up ticks after a long stall.
          this.nextTickAt = currentNow;
          nextDelay = 0;
        }
        this.scheduleAt(nextDelay);
      });
    }, safeDelay);
    this.timer.unref?.();
  }

  pause(): void {
    this.running = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.keepWarmTimer) {
      clearInterval(this.keepWarmTimer);
      this.keepWarmTimer = null;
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
    const tickStart = performance.now();
    if (!this.cursor) {
      await this.initFromDb();
    }

    const { delivery, nextCursor } = generateNextDelivery(
      this.cursor!,
      this.oversPerInnings,
      this.rng
    );

    // seq allocation + ball insert happen atomically in one SQL statement (CTE).
    // Scoreboard is updated incrementally in O(1) using previousScoreboard.
    // On failure, neither cursor nor scoreboard is mutated so no ball/seq is skipped.
    const dbStart = performance.now();
    const { event, scoreboard } = await insertBallWithSeq(
      this.pool,
      this.options.matchId,
      delivery,
      this.scoreboard
    );
    const dbMs = Number((performance.now() - dbStart).toFixed(1));

    this.cursor = nextCursor;
    this.scoreboard = scoreboard;

    // Stamp live broadcast time on the server clock (after DB commit) so clients
    // and load tests measure true broadcast latency rather than DB clock skew.
    const broadcastEvent: BallEventPayload = {
      ...event,
      ts: new Date(this.now()).toISOString(),
    };

    for (const listener of this.listeners) {
      try {
        listener(broadcastEvent);
      } catch (err) {
        logger.error({ err }, 'Simulator ball listener failed');
      }
    }

    const totalMs = Number((performance.now() - tickStart).toFixed(1));
    if (totalMs > 1200) {
      logger.warn(
        { matchId: this.options.matchId, seq: event.seq, dbMs, totalMs },
        'Slow simulator tick'
      );
    } else {
      logger.debug(
        { matchId: this.options.matchId, seq: event.seq, dbMs, totalMs },
        'Simulator tick timing'
      );
    }

    return broadcastEvent;
  }
}
