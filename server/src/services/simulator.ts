import type { DbPool } from '../db/pool.js';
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
      void this.step().catch((err) => {
        logger.error({ err, matchId: this.options.matchId }, 'Simulator tick failed');
      });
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

  async step(): Promise<BallEventPayload> {
    if (this.stepping) {
      // Wait briefly if another step is already committing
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
