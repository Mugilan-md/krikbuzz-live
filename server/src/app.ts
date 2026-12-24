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
import { createAiRouter } from './routes/ai.js';
import { createModerationServiceFromConfig } from './services/chat.js';
import { AiBudgetRegistry } from './ai/budget.js';
import { AskMatchService } from './ai/askService.js';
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
  askRateLimiter?: RateLimiterStore;
  askService?: AskMatchService;
  aiBudget?: AiBudgetRegistry;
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
    askRateLimiter,
    aiBudget = new AiBudgetRegistry(),
    broadcastEvent,
  } = deps;

  if (!deps.aiBudget) {
    aiBudget.register({
      id: `commentary:preferred:${config.COMMENTARY_PREFERRED_MODEL}`,
      provider: 'gemini',
      model: config.COMMENTARY_PREFERRED_MODEL,
      rpmLimit: config.GEMMA_RPM_LIMIT,
      rpdLimit: config.GEMMA_RPD_LIMIT,
    });
    aiBudget.register({
      id: `commentary:fallback:${config.COMMENTARY_FALLBACK_MODEL}`,
      provider: 'gemini',
      model: config.COMMENTARY_FALLBACK_MODEL,
      rpmLimit: config.GEMINI_RPM_LIMIT,
      rpdLimit: config.GEMINI_RPD_LIMIT,
    });
    aiBudget.register({
      id: `planner:preferred:${config.ASK_PLANNER_MODEL}`,
      provider: 'gemini',
      model: config.ASK_PLANNER_MODEL,
      rpmLimit: config.GEMINI_RPM_LIMIT,
      rpdLimit: config.GEMINI_RPD_LIMIT,
    });
    aiBudget.register({
      id: `planner:fallback:${config.ASK_PLANNER_FALLBACK_MODEL}`,
      provider: 'gemini',
      model: config.ASK_PLANNER_FALLBACK_MODEL,
      rpmLimit: config.GEMINI_RPM_LIMIT,
      rpdLimit: config.GEMINI_RPD_LIMIT,
    });
    aiBudget.register({
      id: `commentary:groq:${config.COMMENTARY_GROQ_MODEL}`,
      provider: 'groq',
      model: config.COMMENTARY_GROQ_MODEL,
      rpmLimit: config.GROQ_RPM_LIMIT,
      rpdLimit: config.GROQ_RPD_LIMIT,
    });
    aiBudget.register({
      id: `planner:groq:${config.ASK_PLANNER_GROQ_MODEL}`,
      provider: 'groq',
      model: config.ASK_PLANNER_GROQ_MODEL,
      rpmLimit: config.GROQ_RPM_LIMIT,
      rpdLimit: config.GROQ_RPD_LIMIT,
    });
  }

  const askService =
    deps.askService ??
    new AskMatchService({
      preferredPlanner: config.GEMINI_API_KEY
        ? {
            id: `planner:preferred:${config.ASK_PLANNER_MODEL}`,
            provider: 'gemini',
            model: config.ASK_PLANNER_MODEL,
            apiKey: config.GEMINI_API_KEY,
          }
        : null,
      fallbackPlanner: config.GEMINI_API_KEY
        ? {
            id: `planner:fallback:${config.ASK_PLANNER_FALLBACK_MODEL}`,
            provider: 'gemini',
            model: config.ASK_PLANNER_FALLBACK_MODEL,
            apiKey: config.GEMINI_API_KEY,
          }
        : null,
      groqPlanner: config.GROQ_API_KEY
        ? {
            id: `planner:groq:${config.ASK_PLANNER_GROQ_MODEL}`,
            provider: 'groq',
            model: config.ASK_PLANNER_GROQ_MODEL,
            apiKey: config.GROQ_API_KEY,
          }
        : null,
      budget: aiBudget,
    });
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
  app.use(
    '/api',
    createAiRouter(pool, config, {
      askService,
      budget: aiBudget,
      askRateLimiter,
      ladder: {
        commentary: [
          config.COMMENTARY_PREFERRED_MODEL,
          config.COMMENTARY_FALLBACK_MODEL,
          `groq:${config.COMMENTARY_GROQ_MODEL}`,
          'template',
        ],
        planner: [
          'rule-router',
          config.ASK_PLANNER_MODEL,
          config.ASK_PLANNER_FALLBACK_MODEL,
          `groq:${config.ASK_PLANNER_GROQ_MODEL}`,
          'refusal',
        ],
        moderation: [
          'local-rules',
          `${config.MODERATION_PRIMARY_PROVIDER}:${config.MODERATION_PRIMARY_MODEL}`,
          `${config.MODERATION_FALLBACK_PROVIDER}:${config.MODERATION_FALLBACK_MODEL}`,
          'local-fallback',
        ],
      },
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
