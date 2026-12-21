import pino from 'pino';

export const logger = pino({
  level: process.env.LOG_LEVEL ?? (process.env.NODE_ENV === 'test' ? 'silent' : 'info'),
  base: { service: 'krikbuzz-live' },
  redact: {
    paths: ['req.headers.authorization', 'password', 'password_hash', 'JWT_SECRET'],
    censor: '[REDACTED]',
  },
});
