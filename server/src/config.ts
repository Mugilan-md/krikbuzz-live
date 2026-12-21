import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { z } from 'zod';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// Always load monorepo root .env regardless of cwd (/server vs root)
dotenv.config({ path: path.resolve(__dirname, '../../.env') });

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(3000),
  DATABASE_URL: z.string().min(1).default('postgres://postgres:postgres@localhost:5432/krikbuzz'),
  JWT_SECRET: z.string().min(8).default('dev-insecure-jwt-secret-change-in-production'),
  GEMINI_API_KEY: z.string().optional().default(''),
  GEMINI_MODEL: z.string().default('gemini-2.5-flash'),
  ADMIN_EMAIL: z.string().email().default('admin@krikbuzz.local'),
  ADMIN_PASSWORD: z.string().min(8).default('admin12345'),
  SIM_INTERVAL_MS: z.coerce.number().int().min(100).max(3000).default(2000),
  SIM_OVERS_PER_INNINGS: z.coerce.number().int().min(1).max(50).default(5),
  REDIS_URL: z.string().optional().default(''),
  VAPID_PUBLIC_KEY: z.string().optional().default(''),
  VAPID_PRIVATE_KEY: z.string().optional().default(''),
});

export type AppConfig = z.infer<typeof envSchema>;

export function loadConfig(overrides?: Partial<NodeJS.ProcessEnv>): AppConfig {
  const parsed = envSchema.safeParse({ ...process.env, ...overrides });
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid environment configuration: ${details}`);
  }
  return parsed.data;
}

export const config = loadConfig();
