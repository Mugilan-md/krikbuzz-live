import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import { Router, type Request, type Response, type NextFunction } from 'express';
import { z } from 'zod';
import type { DbPool } from '../db/pool.js';
import type { AppConfig } from '../config.js';
import { AppError, isPgErrorCode } from '../errors.js';
import { signToken } from '../auth/jwt.js';
import { createRequireAuth, type AuthenticatedRequest } from '../auth/middleware.js';
import { SlidingWindowRateLimiter } from '../auth/rateLimit.js';
import type { PublicUser, UserRole } from '../domain/types.js';

export const signupSchema = z.object({
  email: z.string().trim().email().max(254).transform((s) => s.toLowerCase()),
  password: z.string().min(8, 'Password must be at least 8 characters').max(128),
  name: z.string().trim().min(1, 'Name is required').max(80),
});

export const loginSchema = z.object({
  email: z.string().trim().email().max(254).transform((s) => s.toLowerCase()),
  password: z.string().min(1, 'Password is required').max(128),
});

interface UserRow {
  id: string;
  email: string;
  name: string;
  password_hash: string;
  role: UserRole;
}

function toPublicUser(row: Omit<UserRow, 'password_hash'>): PublicUser {
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    role: row.role,
  };
}

export function createAuthRouter(pool: DbPool, config: AppConfig): Router {
  const router = Router();
  const requireAuth = createRequireAuth(config.JWT_SECRET);
  const loginLimiter = new SlidingWindowRateLimiter(15, 60_000);

  router.post('/auth/signup', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = signupSchema.safeParse(req.body);
      if (!parsed.success) {
        const msg = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
        throw new AppError(400, 'validation_error', msg);
      }

      const { email, password, name } = parsed.data;
      const passwordHash = await bcrypt.hash(password, 10);
      const id = crypto.randomUUID();

      try {
        const { rows } = await pool.query<Omit<UserRow, 'password_hash'>>(
          `INSERT INTO users (id, email, name, password_hash, role)
           VALUES ($1, $2, $3, $4, 'fan')
           RETURNING id, email, name, role`,
          [id, email, name, passwordHash]
        );
        const user = toPublicUser(rows[0]!);
        const token = signToken({ sub: user.id, role: user.role }, config.JWT_SECRET);
        res.status(201).json({ token, user });
      } catch (err) {
        if (isPgErrorCode(err, '23505')) {
          throw new AppError(409, 'email_exists', 'An account with this email already exists');
        }
        throw err;
      }
    } catch (err) {
      next(err);
    }
  });

  router.post('/auth/login', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const key = `${req.ip ?? 'unknown'}:${typeof req.body?.email === 'string' ? req.body.email.toLowerCase() : ''}`;
      const limit = loginLimiter.check(key);
      if (!limit.allowed) {
        throw new AppError(
          429,
          'rate_limited',
          'Too many login attempts. Please wait and try again.',
          { 'Retry-After': String(limit.retryAfterSeconds) }
        );
      }

      const parsed = loginSchema.safeParse(req.body);
      if (!parsed.success) {
        const msg = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
        throw new AppError(400, 'validation_error', msg);
      }

      const { email, password } = parsed.data;
      const { rows } = await pool.query<UserRow>(
        'SELECT id, email, name, password_hash, role FROM users WHERE LOWER(email) = $1',
        [email]
      );
      const userRow = rows[0];
      if (!userRow) {
        throw new AppError(401, 'invalid_credentials', 'Invalid email or password');
      }

      const match = await bcrypt.compare(password, userRow.password_hash);
      if (!match) {
        throw new AppError(401, 'invalid_credentials', 'Invalid email or password');
      }

      const user = toPublicUser(userRow);
      const token = signToken({ sub: user.id, role: user.role }, config.JWT_SECRET);
      res.json({ token, user });
    } catch (err) {
      next(err);
    }
  });

  router.get('/me', requireAuth, async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const { rows } = await pool.query<Omit<UserRow, 'password_hash'>>(
        'SELECT id, email, name, role FROM users WHERE id = $1',
        [req.auth!.userId]
      );
      const userRow = rows[0];
      if (!userRow) {
        throw new AppError(401, 'unauthorized', 'Account not found');
      }
      res.json({ user: toPublicUser(userRow) });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
