import { describe, expect, it } from 'vitest';
import { loadConfig } from './config.js';

describe('loadConfig production guards', () => {
  const validProd = {
    NODE_ENV: 'production',
    DATABASE_URL: 'postgres://user:pass@db.example.com:5432/krikbuzz',
    JWT_SECRET: 'a-very-strong-production-secret-key',
    ADMIN_EMAIL: 'owner@mycompany.com',
    ADMIN_PASSWORD: 'StrongProdPassword!2026',
    GEMINI_API_KEY: '',
    GROQ_API_KEY: '',
  };

  it('allows missing GEMINI_API_KEY and GROQ_API_KEY in production', () => {
    const cfg = loadConfig(validProd);
    expect(cfg.NODE_ENV).toBe('production');
    expect(cfg.GEMINI_API_KEY).toBe('');
    expect(cfg.GROQ_API_KEY).toBe('');
    expect(cfg.SIM_INTERVAL_MS).toBe(1800);
  });

  it('refuses to start in production when DATABASE_URL is missing', () => {
    expect(() => loadConfig({ ...validProd, DATABASE_URL: '' })).toThrow(/DATABASE_URL/);
  });

  it('refuses to start in production when JWT_SECRET is missing or dev default', () => {
    expect(() => loadConfig({ ...validProd, JWT_SECRET: '' })).toThrow(/JWT_SECRET/);
    expect(() =>
      loadConfig({ ...validProd, JWT_SECRET: 'dev-insecure-jwt-secret-change-in-production' })
    ).toThrow(/JWT_SECRET/);
  });

  it('refuses default admin email or password in production', () => {
    expect(() => loadConfig({ ...validProd, ADMIN_EMAIL: 'admin@krikbuzz.local' })).toThrow(
      /admin@krikbuzz\.local/
    );
    expect(() => loadConfig({ ...validProd, ADMIN_PASSWORD: 'admin12345' })).toThrow(
      /ADMIN_PASSWORD/
    );
    expect(() => loadConfig({ ...validProd, ADMIN_PASSWORD: 'change-me-admin-password' })).toThrow(
      /ADMIN_PASSWORD/
    );
  });
});
