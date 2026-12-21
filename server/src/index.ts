import http from 'node:http';
import { config } from './config.js';
import { createPool } from './db/pool.js';
import { runMigrations } from './db/migrate.js';
import { seedDatabase } from './db/seed.js';
import { DEMO_MATCH } from './domain/teams.js';
import { MatchSimulator } from './services/simulator.js';
import { createApp } from './app.js';
import { logger } from './logger.js';

async function main(): Promise<void> {
  const pool = createPool(config.DATABASE_URL);

  await runMigrations(pool);
  await seedDatabase(pool, config);

  const demoSimulator = new MatchSimulator(pool, {
    matchId: DEMO_MATCH.id,
    intervalMs: config.SIM_INTERVAL_MS,
    oversPerInnings: config.SIM_OVERS_PER_INNINGS,
  });
  await demoSimulator.initFromDb();
  demoSimulator.start();

  const simulators = new Map<string, MatchSimulator>([[DEMO_MATCH.id, demoSimulator]]);
  const app = createApp({ pool, config, simulators });
  const server = http.createServer(app);

  server.listen(config.PORT, () => {
    logger.info(
      { port: config.PORT, env: config.NODE_ENV, simIntervalMs: config.SIM_INTERVAL_MS },
      'Krikbuzz Live server listening'
    );
  });

  const shutdown = async (signal: string): Promise<void> => {
    logger.info({ signal }, 'Shutting down');
    demoSimulator.pause();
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
