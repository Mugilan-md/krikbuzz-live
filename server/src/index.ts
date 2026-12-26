import http from 'node:http';
import { config } from './config.js';
import {
  createPool,
  getErrorCode,
  isTransientDbError,
  sanitizeDbErrorMessage,
} from './db/pool.js';
import { runMigrations } from './db/migrate.js';
import { seedDatabase } from './db/seed.js';
import { DEMO_MATCH } from './domain/teams.js';
import { MatchSimulator } from './services/simulator.js';
import { SequentialRetentionScheduler } from './services/retention.js';
import { invalidateMatchCaches, recentBallBuffer } from './services/cache.js';
import { dbEgressTracker } from './db/egress.js';
import { createWicketPushServiceFromConfig, handleBallForWicketPush } from './services/push.js';
import {
  handleBallForOverScoring,
  sweepUnscoredPredictions,
} from './services/predictions.js';
import { AiBudgetRegistry } from './ai/budget.js';
import { runProviderSelfTests } from './ai/selfTest.js';
import { CommentaryUpgrader, handleBallForCommentaryUpgrade } from './ai/commentary.js';
import { handleBallForInningsSummary } from './ai/summary.js';
import { WsHub } from './ws/hub.js';
import { createApp } from './app.js';
import { logger } from './logger.js';

process.on('unhandledRejection', (reason) => {
  if (isTransientDbError(reason)) {
    logger.warn(
      { code: getErrorCode(reason), error: sanitizeDbErrorMessage(reason) },
      'Transient DB unhandledRejection (keeping process alive)'
    );
    return;
  }
  logger.fatal(
    { err: reason, error: sanitizeDbErrorMessage(reason) },
    'Unhandled promise rejection; exiting'
  );
  process.exit(1);
});

process.on('uncaughtException', (err) => {
  if (isTransientDbError(err)) {
    logger.warn(
      { code: getErrorCode(err), error: sanitizeDbErrorMessage(err) },
      'Transient DB uncaughtException (keeping process alive)'
    );
    return;
  }
  logger.fatal(
    { err, error: sanitizeDbErrorMessage(err) },
    'Uncaught exception; exiting'
  );
  process.exit(1);
});

async function main(): Promise<void> {
  const pool = createPool(config.DATABASE_URL);

  await runMigrations(pool);
  await seedDatabase(pool, config);

  const retentionScheduler = new SequentialRetentionScheduler(pool, {
    ballRetention: config.DEMO_BALL_RETENTION,
    chatRetention: config.CHAT_RETENTION,
    summaryRetention: config.SUMMARY_RETENTION,
    batchSize: config.RETENTION_BATCH_SIZE,
    unscoredGraceMinutes: 60,
    intervalMs: 30_000,
    backoffMs: 5 * 60_000,
    statementTimeoutMs: 800,
  });

  const demoSimulator = new MatchSimulator(pool, {
    matchId: DEMO_MATCH.id,
    intervalMs: config.SIM_INTERVAL_MS,
    oversPerInnings: config.SIM_OVERS_PER_INNINGS,
    afterBroadcastHook: async (health) => {
      await retentionScheduler.maybeRun(DEMO_MATCH.id, health);
    },
  });
  await demoSimulator.initFromDb();

  const aiBudget = new AiBudgetRegistry();
  aiBudget.register({
    id: `gemini:${config.COMMENTARY_PREFERRED_MODEL}`,
    provider: 'gemini',
    model: config.COMMENTARY_PREFERRED_MODEL,
    rpmLimit: config.GEMINI_RPM_LIMIT,
    rpdLimit: config.GEMINI_RPD_LIMIT,
    commentaryDailyShare: config.COMMENTARY_RPD_SHARE,
  });
  aiBudget.register({
    id: `gemini:${config.COMMENTARY_FALLBACK_MODEL}`,
    provider: 'gemini',
    model: config.COMMENTARY_FALLBACK_MODEL,
    rpmLimit: config.GEMINI_RPM_LIMIT,
    rpdLimit: config.GEMINI_RPD_LIMIT,
    commentaryDailyShare: config.COMMENTARY_RPD_SHARE,
  });
  aiBudget.register({
    id: `groq:${config.COMMENTARY_GROQ_MODEL}`,
    provider: 'groq',
    model: config.COMMENTARY_GROQ_MODEL,
    rpmLimit: config.GROQ_RPM_LIMIT,
    rpdLimit: config.GROQ_RPD_LIMIT,
    commentaryDailyShare: config.COMMENTARY_RPD_SHARE,
  });
  if (config.ENABLE_GEMMA_COMMENTARY) {
    aiBudget.register({
      id: 'gemini:gemma-4-31b-it',
      provider: 'gemini',
      model: 'gemma-4-31b-it',
      rpmLimit: config.GEMMA_RPM_LIMIT,
      rpdLimit: config.GEMMA_RPD_LIMIT,
      commentaryDailyShare: config.COMMENTARY_RPD_SHARE,
    });
  }

  const commentaryUpgrader = new CommentaryUpgrader({
    preferred: config.GEMINI_API_KEY
      ? {
          id: `gemini:${config.COMMENTARY_PREFERRED_MODEL}`,
          provider: 'gemini',
          model: config.COMMENTARY_PREFERRED_MODEL,
          apiKey: config.GEMINI_API_KEY,
        }
      : null,
    fallback: config.GEMINI_API_KEY
      ? {
          id: `gemini:${config.COMMENTARY_FALLBACK_MODEL}`,
          provider: 'gemini',
          model: config.COMMENTARY_FALLBACK_MODEL,
          apiKey: config.GEMINI_API_KEY,
        }
      : null,
    groqFallback: config.GROQ_API_KEY
      ? {
          id: `groq:${config.COMMENTARY_GROQ_MODEL}`,
          provider: 'groq',
          model: config.COMMENTARY_GROQ_MODEL,
          apiKey: config.GROQ_API_KEY,
        }
      : null,
    gemmaOptional:
      config.ENABLE_GEMMA_COMMENTARY && config.GEMINI_API_KEY
        ? {
            id: 'gemini:gemma-4-31b-it',
            provider: 'gemini',
            model: 'gemma-4-31b-it',
            apiKey: config.GEMINI_API_KEY,
          }
        : null,
    budget: aiBudget,
  });

  const simulators = new Map<string, MatchSimulator>([[DEMO_MATCH.id, demoSimulator]]);
  // Late-bound broadcast wrapper so routes share the WsHub attached right after createApp
  let wsHub: WsHub | null = null;
  const broadcastEvent = (matchId: string, payload: Record<string, unknown>) => {
    wsHub?.broadcastEvent(matchId, payload);
  };
  const pushService = createWicketPushServiceFromConfig(config);
  const app = createApp({
    pool,
    config,
    simulators,
    aiBudget,
    broadcastEvent,
    pushService,
    getWsClientCount: () => wsHub?.getConnectionCount() ?? 0,
  });
  const server = http.createServer(app);
  wsHub = new WsHub(server, pool);

  // Hot path: broadcast immediately after DB commit, zero DB/LLM calls.
  // Scoring, commentary upgrade, and innings summary all run asynchronously AFTER broadcast.
  demoSimulator.onBall((event) => {
    recentBallBuffer.push(event.matchId, event as unknown as { seq: number } & Record<string, unknown>);
    invalidateMatchCaches(event.matchId);
    wsHub?.broadcastBall(event.matchId, event);
    void handleBallForOverScoring(pool, broadcastEvent, event);
    handleBallForCommentaryUpgrade(
      pool,
      commentaryUpgrader,
      event,
      (matchId) => wsHub?.getConnectionCount(matchId) ?? 0,
      broadcastEvent
    );
    handleBallForInningsSummary(pool, event, config.SIM_OVERS_PER_INNINGS, broadcastEvent);
    handleBallForWicketPush(pool, pushService, event);
  });

  demoSimulator.start();
  demoSimulator.startWatchdog(120_000, 15_000);

  // Catch-up prediction sweeper: run once on boot and every 30s (non-overlapping)
  let sweepInFlight = false;
  const runSweep = () => {
    if (sweepInFlight) return;
    sweepInFlight = true;
    void sweepUnscoredPredictions(pool, config.SIM_OVERS_PER_INNINGS, broadcastEvent).finally(
      () => {
        sweepInFlight = false;
      }
    );
  };
  runSweep();
  const sweepTimer = setInterval(runSweep, 30_000);
  sweepTimer.unref();

  server.listen(config.PORT, '0.0.0.0', () => {
    logger.info(
      { host: '0.0.0.0', port: config.PORT, env: config.NODE_ENV, simIntervalMs: config.SIM_INTERVAL_MS },
      'Krikbuzz Live server listening'
    );
    // One tiny non-blocking self-test per configured AI provider (counted in budget, never logs keys)
    void runProviderSelfTests(aiBudget, config).catch(() => {});
  });

  // Periodic memory telemetry (every 30s) to monitor heap stability
  const memTimer = setInterval(() => {
    const m = process.memoryUsage();
    const toMB = (bytes: number) => Number((bytes / (1024 * 1024)).toFixed(2));
    logger.info(
      {
        heapUsedMB: toMB(m.heapUsed),
        heapTotalMB: toMB(m.heapTotal),
        rssMB: toMB(m.rss),
        externalMB: toMB(m.external),
        wsClients: wsHub.getConnectionCount(),
      },
      'Memory usage'
    );
  }, 30_000);
  memTimer.unref();

  const egressTimer = setInterval(() => {
    logger.debug({ dbEgress: dbEgressTracker.getSummary(10) }, 'DB egress summary');
  }, 5 * 60_000);
  egressTimer.unref();

  const shutdown = async (signal: string): Promise<void> => {
    logger.info({ signal }, 'Shutting down');
    clearInterval(memTimer);
    clearInterval(egressTimer);
    clearInterval(sweepTimer);
    retentionScheduler.close();
    demoSimulator.stopWatchdog();
    demoSimulator.pause();
    await wsHub.close();
    server.close(async () => {
      await pool.end();
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 5000).unref();
  };

  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

main().catch((err) => {
  logger.fatal({ err }, 'Failed to start server');
  process.exit(1);
});
