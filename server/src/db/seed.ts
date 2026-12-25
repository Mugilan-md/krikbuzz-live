import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import type { DbPool } from './pool.js';
import type { AppConfig } from '../config.js';
import { DEMO_MATCH } from '../domain/teams.js';
import { logger } from '../logger.js';

/**
 * Upserts a user by lower-cased email so name, password, and role changes in env
 * take effect on every redeploy. Never logs passwords or hashes.
 */
export async function upsertSeedUser(
  pool: DbPool,
  emailRaw: string,
  password: string,
  name: string,
  role: 'admin' | 'fan'
): Promise<'inserted' | 'updated'> {
  const email = emailRaw.trim().toLowerCase();
  const hash = await bcrypt.hash(password, 10);
  const { rows: existing } = await pool.query<{ id: string }>(
    'SELECT id FROM users WHERE LOWER(email) = $1',
    [email]
  );

  if (existing.length === 0) {
    await pool.query(
      `INSERT INTO users (id, email, name, password_hash, role)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (email) DO UPDATE
       SET name = EXCLUDED.name,
           password_hash = EXCLUDED.password_hash,
           role = EXCLUDED.role`,
      [crypto.randomUUID(), email, name, hash, role]
    );
    return 'inserted';
  }

  await pool.query(
    `UPDATE users
     SET name = $1,
         password_hash = $2,
         role = $3
     WHERE id = $4`,
    [name, hash, role, existing[0]!.id]
  );
  return 'updated';
}

/**
 * Enforces that ONLY `adminEmail` (case-insensitive) may hold the 'admin' role.
 * Demotes every other admin account to 'fan' and logs ONLY the count (never emails/passwords).
 */
export async function enforceExclusiveAdmin(
  pool: DbPool,
  adminEmailRaw: string
): Promise<number> {
  const adminEmail = adminEmailRaw.trim().toLowerCase();
  const res = await pool.query(
    `UPDATE users
     SET role = 'fan'
     WHERE role = 'admin' AND LOWER(email) <> $1`,
    [adminEmail]
  );
  const demotedCount = res.rowCount ?? 0;
  logger.info({ demotedCount }, 'Enforced exclusive admin role');
  return demotedCount;
}

export async function seedDatabase(pool: DbPool, config: AppConfig): Promise<void> {
  // Always ensure demo match exists
  await pool.query(
    `INSERT INTO matches (id, title, team_a, team_b, status, last_seq)
     VALUES ($1, $2, $3, $4, $5, 0)
     ON CONFLICT (id) DO NOTHING`,
    [DEMO_MATCH.id, DEMO_MATCH.title, DEMO_MATCH.teamA, DEMO_MATCH.teamB, DEMO_MATCH.status]
  );

  // Upsert admin user from env with display name "Judge Admin" (never logs password)
  const adminAction = await upsertSeedUser(
    pool,
    config.ADMIN_EMAIL,
    config.ADMIN_PASSWORD,
    'Judge Admin',
    'admin'
  );
  logger.info({ role: 'admin', action: adminAction }, 'Seeded admin user');

  // Optional demo fan account with display name "Demo Fan" (idempotent upsert, role always fan)
  const fanEmail = config.DEMO_FAN_EMAIL.trim().toLowerCase();
  const fanPassword = config.DEMO_FAN_PASSWORD;
  if (fanEmail && fanPassword && fanPassword.length >= 8) {
    const fanAction = await upsertSeedUser(pool, fanEmail, fanPassword, 'Demo Fan', 'fan');
    logger.info({ role: 'fan', action: fanAction }, 'Seeded demo fan user');
  }

  // Demote any other user holding role 'admin' to 'fan'
  await enforceExclusiveAdmin(pool, config.ADMIN_EMAIL);
}
