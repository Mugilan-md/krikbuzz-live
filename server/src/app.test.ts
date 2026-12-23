import { describe, expect, it } from 'vitest';
import request from 'supertest';
import type { DbPool } from './db/pool.js';
import { loadConfig } from './config.js';
import { createApp } from './app.js';

describe('HTTP 503 mapping for transient DB errors', () => {
  const config = loadConfig({
    NODE_ENV: 'test',
    JWT_SECRET: 'unit-test-secret-123456',
  });

  it.each(['ECONNRESET', 'ETIMEDOUT', 'ECONNREFUSED', '57P01', '08006', '53300'])(
    'returns 503 service_unavailable without leaking details on %s',
    async (code) => {
      const err = new Error('connect postgres://secretuser:secretpass@db.internal:5432/prod failed') as Error & {
        code: string;
      };
      err.code = code;

      const failingPool = {
        query: async () => {
          throw err;
        },
      } as unknown as DbPool;

      const app = createApp({ pool: failingPool, config, simulators: new Map() });
      const res = await request(app).get('/api/matches');

      expect(res.status).toBe(503);
      expect(res.body.error).toBe('service_unavailable');
      expect(res.body.message).toBe('Database temporarily unavailable. Please retry in a moment.');
      // Must never leak credentials, hostnames, or raw DB errors
      const bodyStr = JSON.stringify(res.body);
      expect(bodyStr).not.toContain('secretpass');
      expect(bodyStr).not.toContain('db.internal');
      expect(bodyStr).not.toContain(code);
    }
  );
});
