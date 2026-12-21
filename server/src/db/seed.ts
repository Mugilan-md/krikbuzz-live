import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import type { DbPool } from './pool.js';
import type { AppConfig } from '../config.js';
import { DEMO_MATCH } from '../domain/teams.js';
import { logger } from '../logger.js';

export async function seedDatabase(pool: DbPool, config: AppConfig): Promise<void> {
  // Always ensure demo match exists
  await pool.query(
    `INSERT INTO matches (id, title, team_a, team_b, status, last_seq)
     VALUES ($1, $2, $3, $4, $5, 0)
     ON CONFLICT (id) DO NOTHING`,
    [DEMO_MATCH.id, DEMO_MATCH.title, DEMO_MATCH.teamA, DEMO_MATCH.teamB, DEMO_MATCH.status]
  );

  // Seed admin user from env
  const adminEmail = config.ADMIN_EMAIL.trim().toLowerCase();
  const { rows: existing } = await pool.query<{ id: string }>(
    'SELECT id FROM users WHERE LOWER(email) = $1',
    [adminEmail]
  );

  if (existing.length === 0) {
    const hash = await bcrypt.hash(config.ADMIN_PASSWORD, 10);
    await pool.query(
      `INSERT INTO users (id, email, name, password_hash, role)
       VALUES ($1, $2, $3, $4, 'admin')
       ON CONFLICT (email) DO NOTHING`,
      [crypto.randomUUID(), adminEmail, 'Admin', hash]
    );
    logger.info({ email: adminEmail }, 'Seeded admin user');
  }
}
