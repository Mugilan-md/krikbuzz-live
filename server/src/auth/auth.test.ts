import { describe, expect, it } from 'vitest';
import { signToken, verifyToken } from './jwt.js';
import { SlidingWindowRateLimiter } from './rateLimit.js';
import { loginSchema, signupSchema } from '../routes/auth.js';

describe('JWT helpers', () => {
  const secret = 'test-secret-key-for-unit-tests-12345';

  it('signs and verifies HS256 tokens with sub and role', () => {
    const token = signToken({ sub: 'user-1', role: 'fan' }, secret);
    const payload = verifyToken(token, secret);
    expect(payload).toEqual({ sub: 'user-1', role: 'fan' });
  });

  it('rejects tokens signed with a different secret', () => {
    const token = signToken({ sub: 'user-1', role: 'admin' }, secret);
    expect(() => verifyToken(token, 'wrong-secret-key-123456')).toThrow();
  });
});

describe('auth validation schemas', () => {
  it('lowercases email on signup and requires >= 8 char password', () => {
    const ok = signupSchema.safeParse({
      email: 'FAN@Example.COM',
      password: 'password123',
      name: 'Ravi',
    });
    expect(ok.success).toBe(true);
    if (ok.success) {
      expect(ok.data.email).toBe('fan@example.com');
    }

    const weak = signupSchema.safeParse({
      email: 'fan@example.com',
      password: 'short',
      name: 'Ravi',
    });
    expect(weak.success).toBe(false);
  });

  it('validates login email and password', () => {
    expect(loginSchema.safeParse({ email: 'not-an-email', password: 'x' }).success).toBe(false);
    expect(loginSchema.safeParse({ email: 'a@b.com', password: 'x' }).success).toBe(true);
  });
});

describe('SlidingWindowRateLimiter', () => {
  it('enforces max requests per window and resets after expiry', () => {
    let now = 1_000;
    const limiter = new SlidingWindowRateLimiter(2, 10_000, () => now);

    expect(limiter.check('u1').allowed).toBe(true);
    now += 1_000;
    expect(limiter.check('u1').allowed).toBe(true);
    const blocked = limiter.check('u1');
    expect(blocked.allowed).toBe(false);
    expect(blocked.retryAfterSeconds).toBeGreaterThan(0);

    // Advance past the first hit's window
    now += 9_500;
    expect(limiter.check('u1').allowed).toBe(true);
  });
});
