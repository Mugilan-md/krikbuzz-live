import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DbPool } from './pool.js';
import { logger } from '../logger.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const defaultMigrationsDir = path.resolve(__dirname, '../../migrations');

const MIGRATION_ADVISORY_LOCK_ID = 728391042;

export async function runMigrations(
  pool: DbPool,
  migrationsDir: string = defaultMigrationsDir
): Promise<string[]> {
  const lockClient = await pool.connect();
  try {
    // Serialize concurrent migration runners across rolling deploys or parallel tests
    await lockClient.query('SELECT pg_advisory_lock($1)', [MIGRATION_ADVISORY_LOCK_ID]);

    await lockClient.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        filename TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);

    const files = fs
      .readdirSync(migrationsDir)
      .filter((f) => f.endsWith('.sql'))
      .sort();

    const { rows } = await lockClient.query<{ filename: string }>(
      'SELECT filename FROM schema_migrations'
    );
    const applied = new Set(rows.map((r) => r.filename));

    const newlyApplied: string[] = [];

    for (const filename of files) {
      if (applied.has(filename)) continue;

      const sql = fs.readFileSync(path.join(migrationsDir, filename), 'utf8');
      try {
        await lockClient.query('BEGIN');
        await lockClient.query(sql);
        await lockClient.query(
          'INSERT INTO schema_migrations (filename) VALUES ($1) ON CONFLICT (filename) DO NOTHING',
          [filename]
        );
        await lockClient.query('COMMIT');
        newlyApplied.push(filename);
        logger.info({ migration: filename }, 'Applied migration');
      } catch (err) {
        await lockClient.query('ROLLBACK');
        throw err;
      }
    }

    return newlyApplied;
  } finally {
    try {
      await lockClient.query('SELECT pg_advisory_unlock($1)', [MIGRATION_ADVISORY_LOCK_ID]);
    } catch {
      // Ignore unlock errors on dead connections
    }
    lockClient.release();
  }
}
