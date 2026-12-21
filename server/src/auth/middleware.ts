import type { Request, Response, NextFunction } from 'express';
import { AppError } from '../errors.js';
import type { DbPool } from '../db/pool.js';
import type { UserRole } from '../domain/types.js';
import { verifyToken } from './jwt.js';

export interface AuthenticatedRequest extends Request {
  auth?: {
    userId: string;
    role: UserRole;
  };
}

export function createRequireAuth(jwtSecret: string) {
  return function requireAuth(req: AuthenticatedRequest, _res: Response, next: NextFunction): void {
    const header = req.headers.authorization;
    if (!header || !header.startsWith('Bearer ')) {
      next(new AppError(401, 'unauthorized', 'Missing or invalid Authorization header'));
      return;
    }

    const token = header.slice('Bearer '.length).trim();
    if (!token) {
      next(new AppError(401, 'unauthorized', 'Missing bearer token'));
      return;
    }

    try {
      const payload = verifyToken(token, jwtSecret);
      req.auth = { userId: payload.sub, role: payload.role };
      next();
    } catch {
      next(new AppError(401, 'invalid_token', 'Invalid or expired token'));
    }
  };
}

/**
 * Re-checks the user's role against the DB for privileged routes (spec §9).
 */
export function createRequireRole(pool: DbPool, requiredRole: UserRole) {
  return async function requireRole(
    req: AuthenticatedRequest,
    _res: Response,
    next: NextFunction
  ): Promise<void> {
    if (!req.auth) {
      next(new AppError(401, 'unauthorized', 'Authentication required'));
      return;
    }

    try {
      const { rows } = await pool.query<{ role: UserRole }>(
        'SELECT role FROM users WHERE id = $1',
        [req.auth.userId]
      );
      const user = rows[0];
      if (!user) {
        next(new AppError(401, 'unauthorized', 'Account no longer exists'));
        return;
      }
      if (user.role !== requiredRole) {
        next(new AppError(403, 'forbidden', `Requires ${requiredRole} role`));
        return;
      }
      req.auth.role = user.role;
      next();
    } catch (err) {
      next(err);
    }
  };
}
