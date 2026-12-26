import pg from 'pg';
import { logger } from '../logger.js';
import { dbEgressTracker } from './egress.js';

const { Pool } = pg;

export type DbPool = pg.Pool;
export type DbClient = pg.PoolClient;

export const TRANSIENT_DB_ERROR_CODES = new Set([
  'ECONNRESET',
  'ETIMEDOUT',
  'ECONNREFUSED',
  '57P01', // admin_shutdown
  '08006', // connection_failure
  '53300', // too_many_connections
]);

export function sanitizeDbErrorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return raw.replace(/postgres(?:ql)?:\/\/\S+/gi, '[redacted-url]');
}

export function getErrorCode(err: unknown): string | undefined {
  if (typeof err !== 'object' || err === null) return undefined;
  const code = (err as { code?: unknown }).code;
  if (typeof code === 'string') return code;
  const cause = (err as { cause?: unknown }).cause;
  if (cause && cause !== err) return getErrorCode(cause);
  return undefined;
}

export function isTransientDbError(err: unknown): boolean {
  const code = getErrorCode(err);
  if (code && TRANSIENT_DB_ERROR_CODES.has(code)) {
    return true;
  }
  const msg = err instanceof Error ? err.message : String(err);
  return (
    msg.includes('ECONNRESET') ||
    msg.includes('ETIMEDOUT') ||
    msg.includes('ECONNREFUSED') ||
    msg.includes('Connection terminated unexpectedly') ||
    msg.includes('Connection terminated due to connection timeout')
  );
}

export interface RetryOptions {
  maxRetries?: number;
  baseDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Retries a DB operation up to `maxRetries` times on transient DB errors only.
 */
export async function withDbRetry<T>(
  operation: () => Promise<T>,
  options: RetryOptions = {}
): Promise<T> {
  const maxRetries = options.maxRetries ?? 3;
  const baseDelayMs = options.baseDelayMs ?? 150;
  const sleep = options.sleep ?? defaultSleep;

  let attempt = 0;
  while (true) {
    try {
      return await operation();
    } catch (err) {
      if (!isTransientDbError(err) || attempt >= maxRetries) {
        throw err;
      }
      attempt += 1;
      const delayMs = baseDelayMs * Math.pow(2, attempt - 1);
      logger.warn(
        { attempt, maxRetries, code: getErrorCode(err), error: sanitizeDbErrorMessage(err), delayMs },
        'Transient DB error; retrying operation'
      );
      await sleep(delayMs);
    }
  }
}

export function attachPoolErrorHandler(pool: DbPool): void {
  pool.on('error', (err) => {
    logger.warn(
      { code: getErrorCode(err), error: sanitizeDbErrorMessage(err) },
      'Unexpected idle PostgreSQL client error (kept alive)'
    );
  });
}

function wrapQueryFn(
  target: { query: (...args: unknown[]) => unknown },
  origQuery: (...args: unknown[]) => unknown
): void {
  target.query = (...args: unknown[]) => {
    const sql =
      typeof args[0] === 'string'
        ? args[0]
        : typeof (args[0] as { text?: unknown } | undefined)?.text === 'string'
          ? String((args[0] as { text: string }).text)
          : '';
    const last = args[args.length - 1];
    // Preserve callback signature used internally by pg.Pool
    if (typeof last === 'function') {
      const cb = last as (err: unknown, res: pg.QueryResult) => void;
      const wrappedArgs = [...args.slice(0, -1), (err: unknown, res: pg.QueryResult) => {
        if (!err && sql) dbEgressTracker.record(sql, res?.rows);
        cb(err, res);
      }];
      return origQuery(...wrappedArgs);
    }
    const result = origQuery(...args) as Promise<pg.QueryResult>;
    if (result && typeof result.then === 'function') {
      return result.then((res) => {
        if (sql) dbEgressTracker.record(sql, res?.rows);
        return res;
      });
    }
    return result;
  };
}

function instrumentPool(pool: DbPool): DbPool {
  const origQuery = pool.query.bind(pool) as (...args: unknown[]) => unknown;
  wrapQueryFn(pool as unknown as { query: (...args: unknown[]) => unknown }, origQuery);

  const origConnect = pool.connect.bind(pool) as (...args: unknown[]) => unknown;
  (pool as unknown as { connect: (...args: unknown[]) => unknown }).connect = (...args: unknown[]) => {
    const last = args[args.length - 1];
    if (typeof last === 'function') {
      return origConnect(...args);
    }
    const p = origConnect(...args) as Promise<DbClient>;
    if (p && typeof p.then === 'function') {
      return p.then((client) => {
        if (client && !(client as unknown as { __egressWrapped?: boolean }).__egressWrapped) {
          (client as unknown as { __egressWrapped?: boolean }).__egressWrapped = true;
          const origClientQuery = client.query.bind(client) as (...qArgs: unknown[]) => unknown;
          wrapQueryFn(
            client as unknown as { query: (...qArgs: unknown[]) => unknown },
            origClientQuery
          );
        }
        return client;
      });
    }
    return p;
  };

  return pool;
}

export function createPool(databaseUrl: string): DbPool {
  const pool = new Pool({
    connectionString: databaseUrl,
    max: 10,
    keepAlive: true,
    idleTimeoutMillis: 60_000,
    connectionTimeoutMillis: 15_000,
  });
  attachPoolErrorHandler(pool);
  return instrumentPool(pool);
}

export async function queryWithRetry<R extends pg.QueryResultRow = pg.QueryResultRow>(
  pool: DbPool,
  text: string,
  values?: unknown[],
  retryOptions?: RetryOptions
): Promise<pg.QueryResult<R>> {
  return withDbRetry(() => pool.query<R>(text, values), retryOptions);
}

/**
 * Runs a function inside a DB transaction, retrying the entire atomic transaction
 * on transient DB errors so seq allocation + inserts never leave gaps or duplicates.
 */
export async function withTransaction<T>(
  pool: DbPool,
  fn: (client: DbClient) => Promise<T>,
  retryOptions?: RetryOptions
): Promise<T> {
  return withDbRetry(async () => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch (rollbackErr) {
        logger.warn(
          { code: getErrorCode(rollbackErr), error: sanitizeDbErrorMessage(rollbackErr) },
          'Rollback failed after error'
        );
      }
      throw err;
    } finally {
      client.release();
    }
  }, retryOptions);
}
