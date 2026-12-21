import { getErrorCode, isTransientDbError, sanitizeDbErrorMessage, type DbPool } from '../db/pool.js';
import type { BallEventPayload } from '../domain/types.js';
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
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private stepping = false;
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

  async initFromDb(): Promise<void> {
    const balls = await getLatestInningsBalls(this.pool, this.options.matchId);
    this.cursor = deriveCursorFromBalls(balls, this.oversPerInnings);
    logger.info(
      {
        matchId: this.options.matchId,
        innings: this.cursor.innings,
        over: this.cursor.over,
        legalBallsInOver: this.cursor.legalBallsInOver,
      },
      'Simulator initialized from DB'
    );
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.timer = setInterval(() => {
      void this.tick();
    }, this.intervalMs);
    this.timer.unref();
    logger.info(
      { matchId: this.options.matchId, intervalMs: this.intervalMs },
      'Simulator started'
    );
  }

  pause(): void {
    this.running = false;
    if (this.timer) {
      clearInterval(this.timer);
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

  async step(): Promise<BallEventPayload> {
    if (this.stepping) {
      await new Promise((r) => setTimeout(r, 25));
      return this.step();
    }

    this.stepping = true;
    try {
      if (!this.cursor) {
        await this.initFromDb();
      }
      const { delivery, nextCursor } = generateNextDelivery(
        this.cursor!,
        this.oversPerInnings,
        this.rng
      );
      // seq allocation + ball insert happen atomically in one transaction inside insertBallWithSeq
      // If it fails, this.cursor is NOT advanced so no ball/seq is skipped.
      const event = await insertBallWithSeq(this.pool, this.options.matchId, delivery);
      this.cursor = nextCursor;

      for (const listener of this.listeners) {
        try {
          listener(event);
        } catch (err) {
          logger.error({ err }, 'Simulator ball listener failed');
        }
      }

      return event;
    } finally {
      this.stepping = false;
    }
  }
}
