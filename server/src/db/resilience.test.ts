import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import {
  attachPoolErrorHandler,
  isTransientDbError,
  withDbRetry,
  type DbPool,
} from './pool.js';
import { MatchSimulator } from '../services/simulator.js';

function makeErrorWithCode(code: string, message: string): Error & { code: string } {
  const err = new Error(message) as Error & { code: string };
  err.code = code;
  return err;
}

describe('DB pool & simulator resilience', () => {
  it('recognizes all required transient DB error codes and rejects non-transient errors', () => {
    for (const code of ['ECONNRESET', 'ETIMEDOUT', 'ECONNREFUSED', '57P01', '08006', '53300']) {
      expect(isTransientDbError(makeErrorWithCode(code, `boom ${code}`))).toBe(true);
    }
    expect(isTransientDbError(makeErrorWithCode('23505', 'duplicate key value'))).toBe(false);
    expect(isTransientDbError(new Error('syntax error'))).toBe(false);
  });

  it('does not crash when the pool emits an error event', () => {
    const fakePool = new EventEmitter() as unknown as DbPool;
    attachPoolErrorHandler(fakePool);

    expect(() => {
      fakePool.emit('error', makeErrorWithCode('ECONNRESET', 'read ECONNRESET'));
    }).not.toThrow();
  });

  it('retries transient DB errors up to 3 times and succeeds', async () => {
    let attempts = 0;
    const result = await withDbRetry(
      async () => {
        attempts += 1;
        if (attempts < 3) {
          throw makeErrorWithCode('ECONNRESET', 'read ECONNRESET');
        }
        return 'ok';
      },
      { maxRetries: 3, baseDelayMs: 1, sleep: async () => {} }
    );

    expect(result).toBe('ok');
    expect(attempts).toBe(3);
  });

  it('does not retry non-transient DB errors', async () => {
    let attempts = 0;
    await expect(
      withDbRetry(
        async () => {
          attempts += 1;
          throw makeErrorWithCode('23505', 'unique violation');
        },
        { maxRetries: 3, baseDelayMs: 1, sleep: async () => {} }
      )
    ).rejects.toThrow('unique violation');

    expect(attempts).toBe(1);
  });

  it('survives a failed simulator tick and succeeds on the next tick without skipping seq', async () => {
    const econnreset = makeErrorWithCode('ECONNRESET', 'read ECONNRESET');
    let nextSeq = 0;
    let shouldFail = true;

    const fakePool = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes('SELECT innings FROM balls')) {
          return { rows: [] };
        }
        return { rows: [] };
      }),
      connect: vi.fn(async () => {
        // Fail all retry attempts during the first tick so tick() itself catches it
        if (shouldFail) {
          throw econnreset;
        }
        let committedSeq = 0;
        return {
          query: vi.fn(async (sql: string) => {
            if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') {
              return { rows: [] };
            }
            if (sql.includes('UPDATE matches SET last_seq = last_seq + 1')) {
              nextSeq += 1;
              committedSeq = nextSeq;
              return { rows: [{ last_seq: committedSeq }] };
            }
            if (sql.includes('INSERT INTO balls')) {
              return {
                rows: [
                  {
                    id: '1',
                    match_id: 'demo',
                    seq: committedSeq,
                    innings: 1,
                    over: 1,
                    ball_in_over: 1,
                    delivery_in_over: 1,
                    legal: true,
                    runs_bat: 1,
                    extras: 0,
                    extra_type: null,
                    wicket: false,
                    wicket_type: null,
                    batter: 'Aarav Rao',
                    bowler: 'Mohit Kapoor',
                    commentary: null,
                    created_at: new Date('2026-01-01T00:00:00.000Z'),
                  },
                ],
              };
            }
            if (sql.includes('FROM balls')) {
              return {
                rows: [
                  {
                    id: '1',
                    match_id: 'demo',
                    seq: committedSeq,
                    innings: 1,
                    over: 1,
                    ball_in_over: 1,
                    delivery_in_over: 1,
                    legal: true,
                    runs_bat: 1,
                    extras: 0,
                    extra_type: null,
                    wicket: false,
                    wicket_type: null,
                    batter: 'Aarav Rao',
                    bowler: 'Mohit Kapoor',
                    commentary: null,
                    created_at: new Date('2026-01-01T00:00:00.000Z'),
                  },
                ],
              };
            }
            return { rows: [] };
          }),
          release: vi.fn(),
        };
      }),
    } as unknown as DbPool;

    const sim = new MatchSimulator(fakePool, {
      matchId: 'demo',
      intervalMs: 2000,
      oversPerInnings: 5,
    });

    await sim.initFromDb();

    // First tick encounters persistent ECONNRESET: must return null, not throw, and not advance seq
    const first = await sim.tick();
    expect(first).toBeNull();
    expect(nextSeq).toBe(0);

    // Second tick succeeds and gets seq = 1 (no gap!)
    shouldFail = false;
    const second = await sim.tick();
    expect(second).not.toBeNull();
    expect(second?.seq).toBe(1);
    expect(nextSeq).toBe(1);
  });
});
