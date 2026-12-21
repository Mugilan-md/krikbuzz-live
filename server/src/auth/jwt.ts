import jwt from 'jsonwebtoken';
import type { UserRole } from '../domain/types.js';

export interface AuthTokenPayload {
  sub: string;
  role: UserRole;
}

export function signToken(payload: AuthTokenPayload, secret: string): string {
  return jwt.sign({ sub: payload.sub, role: payload.role }, secret, {
    algorithm: 'HS256',
    expiresIn: '7d',
  });
}

export function verifyToken(token: string, secret: string): AuthTokenPayload {
  const decoded = jwt.verify(token, secret, { algorithms: ['HS256'] });
  if (
    typeof decoded !== 'object' ||
    decoded === null ||
    typeof (decoded as { sub?: unknown }).sub !== 'string' ||
    ((decoded as { role?: unknown }).role !== 'fan' &&
      (decoded as { role?: unknown }).role !== 'admin')
  ) {
    throw new Error('Invalid token payload');
  }
  return {
    sub: (decoded as { sub: string }).sub,
    role: (decoded as { role: UserRole }).role,
  };
}
