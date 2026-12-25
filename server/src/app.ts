import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import cors from 'cors';
import express, { type Express, type Request, type Response, type NextFunction } from 'express';
import helmet from 'helmet';
import { pinoHttp } from 'pino-http';
import type { Logger } from 'pino';
import type { AppConfig } from './config.js';
import type { DbPool } from './db/pool.js';
import { AppError } from './errors.js';
import { getErrorCode, isTransientDbError, sanitizeDbErrorMessage } from './db/pool.js';
import { logger as defaultLogger } from './logger.js';
import { gzipMiddleware } from './middleware/gzip.js';
import { createAuthRouter } from './routes/auth.js';
import { createMatchesRouter } from './routes/matches.js';
import { createPredictionsRouter } from './routes/predictions.js';
import { createChatRouter } from './routes/chat.js';
import { createAiRouter } from './routes/ai.js';
import { createAdminRouter } from './routes/admin.js';
import { createPushRouter } from './routes/push.js';
import { createWicketPushServiceFromConfig, type WicketPushService } from './services/push.js';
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
  getWsClientCount?: () => number;
  pushService?: WicketPushService;
  httpLogger?: Logger;
}

const STATIC_EXT_RE = /\.(?:js|css|png|jpg|jpeg|svg|webp|ico|woff2?|ttf|map|json|txt|webmanifest)$/i;
const SENSITIVE_QUERY_KEYS = new Set(['token', 'auth', 'authorization', 'key', 'api_key', 'apikey', 'password', 'secret', 'jwt']);

function sanitizeUrlPath(rawUrl: string | undefined): string {
  if (!rawUrl) return '/';
  const qIdx = rawUrl.indexOf('?');
  if (qIdx === -1) return rawUrl;
  const pathname = rawUrl.slice(0, qIdx);
  const params = new URLSearchParams(rawUrl.slice(qIdx + 1));
  const kept: string[] = [];
  for (const [k, v] of params.entries()) {
    if (SENSITIVE_QUERY_KEYS.has(k.toLowerCase())) {
      kept.push(`${k}=[redacted]`);
    } else {
      kept.push(`${k}=${v}`);
    }
  }
  return kept.length > 0 ? `${pathname}?${kept.join('&')}` : pathname;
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
    getWsClientCount = () => 0,
    pushService = createWicketPushServiceFromConfig(config),
    httpLogger = defaultLogger,
  } = deps;
  const logger = httpLogger;

  if (!deps.aiBudget) {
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
  }

  const askService =
    deps.askService ??
    new AskMatchService({
      preferredPlanner: config.GEMINI_API_KEY
        ? {
            id: `gemini:${config.ASK_PLANNER_MODEL}`,
            provider: 'gemini',
            model: config.ASK_PLANNER_MODEL,
            apiKey: config.GEMINI_API_KEY,
          }
        : null,
      groqPlanner: config.GROQ_API_KEY
        ? {
            id: `groq:${config.ASK_PLANNER_GROQ_MODEL}`,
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
  app.use(gzipMiddleware);
  app.use(express.json({ limit: '20kb' }));
  app.use(
    pinoHttp({
      logger,
      genReqId: () => crypto.randomUUID(),
      // Slim request logs: NEVER log headers, cookies, Authorization, bodies, or client IPs
      serializers: {
        req: (req) => ({
          id: req.id,
          method: req.method,
          path: sanitizeUrlPath(req.url),
        }),
        res: (res) => ({
          statusCode: res.statusCode,
        }),
      },
      customProps: (req, res) => ({
        reqId: req.id,
        method: req.method,
        path: sanitizeUrlPath(req.url),
        statusCode: res.statusCode,
      }),
      autoLogging: {
        ignore: (req) => {
          const url = req.url ?? '';
          const pathname = url.split('?')[0] ?? '';
          if (pathname === '/api/health') return true;
          if (pathname.startsWith('/assets/')) return true;
          return STATIC_EXT_RE.test(pathname);
        },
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
  const aiLadder = {
    commentary: [
      config.COMMENTARY_PREFERRED_MODEL,
      config.COMMENTARY_FALLBACK_MODEL,
      `groq:${config.COMMENTARY_GROQ_MODEL}`,
      ...(config.ENABLE_GEMMA_COMMENTARY ? ['gemma-4-31b-it'] : []),
      'template',
    ],
    planner: [
      'rule-router',
      config.ASK_PLANNER_MODEL,
      `groq:${config.ASK_PLANNER_GROQ_MODEL}`,
      'refusal',
    ],
    moderation: [
      'local-rules',
      `${config.MODERATION_PRIMARY_PROVIDER}:${config.MODERATION_PRIMARY_MODEL}`,
      `${config.MODERATION_FALLBACK_PROVIDER}:${config.MODERATION_FALLBACK_MODEL}`,
      'local-fallback',
    ],
  };

  app.use(
    '/api',
    createAiRouter(pool, config, {
      askService,
      budget: aiBudget,
      askRateLimiter,
      ladder: aiLadder,
    })
  );
  app.use(
    '/api',
    createAdminRouter(pool, config, {
      budget: aiBudget,
      getWsClientCount,
      ladder: aiLadder,
    })
  );
  app.use('/api', createPushRouter(pool, pushService));

  // Unknown API routes return structured JSON 404
  app.use('/api', (_req: Request, _res: Response, next: NextFunction) => {
    next(new AppError(404, 'not_found', 'API endpoint not found'));
  });

  // Serve built client assets when present
  if (fs.existsSync(clientDistPath)) {
    // Explicit PWA routes (must never fall through to index.html)
    app.get('/sw.js', (_req: Request, res: Response, next: NextFunction) => {
      const swPath = path.join(clientDistPath, 'sw.js');
      if (!fs.existsSync(swPath)) {
        next();
        return;
      }
      res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Service-Worker-Allowed', '/');
      res.sendFile(swPath);
    });
    app.get('/manifest.webmanifest', (_req: Request, res: Response, next: NextFunction) => {
      const mPath = path.join(clientDistPath, 'manifest.webmanifest');
      if (!fs.existsSync(mPath)) {
        next();
        return;
      }
      res.setHeader('Content-Type', 'application/manifest+json; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache');
      res.sendFile(mPath);
    });

    app.use(express.static(clientDistPath));
    app.get('*', (req: Request, res: Response, next: NextFunction) => {
      if (req.path.startsWith('/api') || req.path.startsWith('/ws') || req.path === '/sw.js' || req.path === '/manifest.webmanifest') {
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

    if (
      typeof err === 'object' &&
      err !== null &&
      'type' in err &&
      (err as { type?: unknown }).type === 'entity.too.large'
    ) {
      res.status(413).json({ error: 'payload_too_large', message: 'Request body exceeds 20 KB limit' });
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

    logger.error({ error: sanitizeDbErrorMessage(err) }, 'Unhandled server error');
    res.status(500).json({ error: 'internal_error', message: 'An unexpected error occurred' });
  });

  return app;
}
