import { render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from './App';
import { getStoredToken, setStoredToken } from './lib/auth';

describe('Role refresh and 401 handling on app boot', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    window.localStorage.clear();
  });

  it('clears token and shows sign-in page when GET /api/me returns 401', async () => {
    setStoredToken('expired-jwt-token');

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/api/me')) {
        return new Response(JSON.stringify({ error: 'unauthorized', message: 'Invalid token' }), {
          status: 401,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ matches: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    render(<App />);

    await waitFor(() => {
      expect(getStoredToken()).toBeNull();
    });
    expect(await screen.findByText(/Your session expired/i)).toBeTruthy();
    expect(screen.getByRole('button', { name: /sign in/i })).toBeTruthy();
  });

  it('updates user role and name from GET /api/me on boot (demoted user loses admin role)', async () => {
    setStoredToken('valid-demoted-token');

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/api/me')) {
        return new Response(
          JSON.stringify({
            user: { id: 'u1', email: 'fan@example.com', name: 'Demo Fan', role: 'fan' },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify({ matches: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    render(<App />);

    await waitFor(() => {
      expect(screen.getByText(/Demo Fan/i)).toBeTruthy();
    });
    expect(screen.queryByText(/admin/i)).toBeNull();
    expect(getStoredToken()).toBe('valid-demoted-token');
  });
});
