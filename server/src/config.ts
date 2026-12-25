import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { z } from 'zod';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// Always load monorepo root .env regardless of cwd (/server vs root)
dotenv.config({ path: path.resolve(__dirname, '../../.env') });

const DEV_JWT_DEFAULT = 'dev-insecure-jwt-secret-change-in-production';
const DEV_DB_DEFAULT = 'postgres://postgres:postgres@localhost:5432/krikbuzz';
const DEV_ADMIN_EMAIL = 'admin@krikbuzz.local';
const DEV_ADMIN_PASSWORDS = new Set(['admin12345', 'change-me-admin-password']);

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(3000),
  DATABASE_URL: z.string().optional().default(''),
  JWT_SECRET: z.string().optional().default(''),
  GEMINI_API_KEY: z.string().optional().default(''),
  GEMINI_MODEL: z.string().default('gemini-2.5-flash'),
  GROQ_API_KEY: z.string().optional().default(''),
  MODERATION_PRIMARY_PROVIDER: z.enum(['groq', 'gemini']).default('groq'),
  MODERATION_PRIMARY_MODEL: z.string().default('qwen/qwen3.8-27b'),
  MODERATION_FALLBACK_PROVIDER: z.enum(['groq', 'gemini']).default('gemini'),
  MODERATION_FALLBACK_MODEL: z.string().default('gemini-3.1-flash-lite'),
  GEMINI_RPM_LIMIT: z.coerce.number().int().positive().default(15),
  GEMINI_RPD_LIMIT: z.coerce.number().int().positive().default(500),
  GROQ_RPM_LIMIT: z.coerce.number().int().positive().default(30),
  GROQ_RPD_LIMIT: z.coerce.number().int().positive().default(100),
  COMMENTARY_PREFERRED_MODEL: z.string().default('gemini-3.1-flash-lite'),
  COMMENTARY_FALLBACK_MODEL: z.string().default('gemini-3.5-flash-lite'),
  COMMENTARY_GROQ_MODEL: z.string().default('qwen/qwen3.8-27b'),
  ENABLE_GEMMA_COMMENTARY: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  COMMENTARY_RPD_SHARE: z.coerce.number().min(0.1).max(0.9).default(0.6),
  ASK_PLANNER_MODEL: z.string().default('gemini-3.1-flash-lite'),
  ASK_PLANNER_GROQ_MODEL: z.string().default('qwen/qwen3.8-27b'),
  GEMMA_RPM_LIMIT: z.coerce.number().int().positive().default(30),
  GEMMA_RPD_LIMIT: z.coerce.number().int().positive().default(14400),
  ADMIN_EMAIL: z.string().optional().default(''),
  ADMIN_PASSWORD: z.string().optional().default(''),
  SIM_INTERVAL_MS: z.coerce.number().int().min(100).max(3000).default(1800),
  SIM_OVERS_PER_INNINGS: z.coerce.number().int().min(1).max(50).default(5),
  DEMO_BALL_RETENTION: z.coerce.number().int().min(50).max(100000).default(4000),
  CHAT_RETENTION: z.coerce.number().int().min(50).max(100000).default(2000),
  SUMMARY_RETENTION: z.coerce.number().int().min(10).max(10000).default(200),
  RETENTION_BATCH_SIZE: z.coerce.number().int().min(10).max(500).default(200),
  DEMO_FAN_EMAIL: z.string().optional().default(''),
  DEMO_FAN_PASSWORD: z.string().optional().default(''),
  REDIS_URL: z.string().optional().default(''),
  VAPID_PUBLIC_KEY: z.string().optional().default(''),
  VAPID_PRIVATE_KEY: z.string().optional().default(''),
  VAPID_SUBJECT: z.string().optional().default('mailto:demo@krikbuzz.local'),
});

export interface AppConfig {
  NODE_ENV: 'development' | 'test' | 'production';
  PORT: number;
  DATABASE_URL: string;
  JWT_SECRET: string;
  GEMINI_API_KEY: string;
  GEMINI_MODEL: string;
  GROQ_API_KEY: string;
  MODERATION_PRIMARY_PROVIDER: 'groq' | 'gemini';
  MODERATION_PRIMARY_MODEL: string;
  MODERATION_FALLBACK_PROVIDER: 'groq' | 'gemini';
  MODERATION_FALLBACK_MODEL: string;
  GEMINI_RPM_LIMIT: number;
  GEMINI_RPD_LIMIT: number;
  GROQ_RPM_LIMIT: number;
  GROQ_RPD_LIMIT: number;
  COMMENTARY_PREFERRED_MODEL: string;
  COMMENTARY_FALLBACK_MODEL: string;
  COMMENTARY_GROQ_MODEL: string;
  ENABLE_GEMMA_COMMENTARY: boolean;
  COMMENTARY_RPD_SHARE: number;
  ASK_PLANNER_MODEL: string;
  ASK_PLANNER_GROQ_MODEL: string;
  GEMMA_RPM_LIMIT: number;
  GEMMA_RPD_LIMIT: number;
  ADMIN_EMAIL: string;
  ADMIN_PASSWORD: string;
  SIM_INTERVAL_MS: number;
  SIM_OVERS_PER_INNINGS: number;
  DEMO_BALL_RETENTION: number;
  CHAT_RETENTION: number;
  SUMMARY_RETENTION: number;
  RETENTION_BATCH_SIZE: number;
  DEMO_FAN_EMAIL: string;
  DEMO_FAN_PASSWORD: string;
  REDIS_URL: string;
  VAPID_PUBLIC_KEY: string;
  VAPID_PRIVATE_KEY: string;
  VAPID_SUBJECT: string;
}

export function loadConfig(overrides?: Partial<NodeJS.ProcessEnv>): AppConfig {
  const source = overrides ? { ...process.env, ...overrides } : process.env;
  const parsed = envSchema.safeParse(source);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid environment configuration: ${details}`);
  }

  const raw = parsed.data;
  const isProd = raw.NODE_ENV === 'production';

  const databaseUrl = raw.DATABASE_URL.trim() || (isProd ? '' : DEV_DB_DEFAULT);
  const jwtSecret = raw.JWT_SECRET.trim() || (isProd ? '' : DEV_JWT_DEFAULT);
  const adminEmail = raw.ADMIN_EMAIL.trim() || (isProd ? '' : DEV_ADMIN_EMAIL);
  const adminPassword = raw.ADMIN_PASSWORD.trim() || (isProd ? '' : 'admin12345');

  const errors: string[] = [];

  if (!databaseUrl) {
    errors.push('DATABASE_URL is required in production');
  }
  if (!jwtSecret || jwtSecret.length < 8) {
    errors.push('JWT_SECRET must be set (at least 8 characters)');
  }
  if (isProd && jwtSecret === DEV_JWT_DEFAULT) {
    errors.push('JWT_SECRET cannot use the default development value in production');
  }

  const emailCheck = z.string().email().safeParse(adminEmail);
  if (!adminEmail || !emailCheck.success) {
    errors.push('ADMIN_EMAIL must be a valid email address');
  } else if (isProd && adminEmail.toLowerCase() === DEV_ADMIN_EMAIL) {
    errors.push('ADMIN_EMAIL cannot use the default admin@krikbuzz.local in production');
  }

  if (!adminPassword || adminPassword.length < 8) {
    errors.push('ADMIN_PASSWORD must be set (at least 8 characters)');
  } else if (isProd && DEV_ADMIN_PASSWORDS.has(adminPassword)) {
    errors.push('ADMIN_PASSWORD cannot use a default password in production');
  }

  if (errors.length > 0) {
    throw new Error(`Invalid environment configuration: ${errors.join('; ')}`);
  }

  return {
    ...raw,
    DATABASE_URL: databaseUrl,
    JWT_SECRET: jwtSecret,
    ADMIN_EMAIL: adminEmail,
    ADMIN_PASSWORD: adminPassword,
  };
}

export const config = loadConfig();
