import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import cors from 'cors';
import express, { type Express, type Request, type Response, type NextFunction } from 'express';
import helmet from 'helmet';
import { pinoHttp } from 'pino-http';
import type { AppConfig } from './config.js';
import type { DbPool } from './db/pool.js';
import { AppError } from './errors.js';
import { getErrorCode, isTransientDbError, sanitizeDbErrorMessage } from './db/pool.js';
import { logger } from './logger.js';
import { createAuthRouter } from './routes/auth.js';
import { createMatchesRouter } from './routes/matches.js';
import { createPredictionsRouter } from './routes/predictions.js';
import { createChatRouter } from './routes/chat.js';
import { createModerationServiceFromConfig } from './services/chat.js';
import type { ModerationService } from './moderation/llm.js';
import type { RateLimiterStore } from './services/rateLimitStore.js';
import type { MatchSimulator } from './services/simulator.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const defaultClientDist = path.resolve(__dirname, '../../client/dist');

export interface AppDependencies {
  pool: DbPool;
  config: AppConfig;
  simulators: Map<string, MatchSimulator>;
  clientDistPath?: string;
  moderation?: ModerationService;
  chatRateLimiter?: RateLimiterStore;
  broadcastEvent?: (matchId: string, payload: Record<string, unknown>) => void;
}

export function createApp(deps: AppDependencies): Express {
  const {
    pool,
    config,
    simulators,
    clientDistPath = defaultClientDist,
    moderation = createModerationServiceFromConfig(config),
    chatRateLimiter,
    broadcastEvent,
  } = deps;
  const app = express();

  app.set('trust proxy', 1);
  app.disable('x-powered-by');
  app.use(
    helmet({
      contentSecurityPolicy: false,
    })
  );
  app.use(
    cors({
      origin: false, // same-origin default
    })
  );
  app.use(express.json({ limit: '64kb' }));
  app.use(
    pinoHttp({
      logger,
      autoLogging: {
        ignore: (req) => req.url === '/api/health',
      },
    })
  );

  app.get('/api/health', (_req: Request, res: Response) => {
    res.json({ status: 'ok' });
  });

  app.use('/api', createAuthRouter(pool, config));
  app.use('/api', createMatchesRouter(pool, config, simulators));
  app.use('/api', createPredictionsRouter(pool, config));
  app.use(
    '/api',
    createChatRouter(pool, config, {
      moderation,
      rateLimiter: chatRateLimiter,
      broadcastChat: broadcastEvent,
    })
  );

  // Unknown API routes return structured JSON 404
  app.use('/api', (_req: Request, _res: Response, next: NextFunction) => {
    next(new AppError(404, 'not_found', 'API endpoint not found'));
  });

  // Serve built client assets when present
  if (fs.existsSync(clientDistPath)) {
    app.use(express.static(clientDistPath));
    app.get('*', (req: Request, res: Response, next: NextFunction) => {
      if (req.path.startsWith('/api') || req.path.startsWith('/ws')) {
        next();
        return;
      }
      res.sendFile(path.join(clientDistPath, 'index.html'));
    });
  }

  // Centralized JSON error handler
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof AppError) {
      if (err.headers) {
        for (const [k, v] of Object.entries(err.headers)) {
          res.setHeader(k, v);
        }
      }
      res.status(err.status).json({ error: err.code, message: err.message });
      return;
    }

    if (
      typeof err === 'object' &&
      err !== null &&
      'type' in err &&
      (err as { type?: unknown }).type === 'entity.parse.failed'
    ) {
      res.status(400).json({ error: 'invalid_json', message: 'Malformed JSON request body' });
      return;
    }

    if (isTransientDbError(err)) {
      logger.warn(
        { code: getErrorCode(err), error: sanitizeDbErrorMessage(err) },
        'Transient DB error on API request; returning 503'
      );
      res.status(503).json({
        error: 'service_unavailable',
        message: 'Database temporarily unavailable. Please retry in a moment.',
      });
      return;
    }

    logger.error({ err }, 'Unhandled server error');
    res.status(500).json({ error: 'internal_error', message: 'An unexpected error occurred' });
  });

  return app;
}
