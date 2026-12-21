import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DbPool } from '../db/pool.js';
import { MatchSimulator } from './simulator.js';

describe('MatchSimulator fixed-rate cadence', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('maintains average gap ~SIM_INTERVAL_MS with 500ms tick duration and never overlaps', async () => {
    vi.useFakeTimers();

    const intervalMs = 1800;
    const tickDurationMs = 500;
    const tickStarts: number[] = [];
    let active = 0;
    let maxActive = 0;
    let nextSeq = 0;

    const fakePool = {
      query: async (sql: string, values?: unknown[]) => {
        if (sql.includes('SELECT innings FROM balls')) {
          return { rows: [] };
        }
        if (sql.includes('WITH next_seq AS')) {
          tickStarts.push(Date.now());
          active += 1;
          if (active > maxActive) maxActive = active;

          await new Promise<void>((resolve) => setTimeout(resolve, tickDurationMs));

          active -= 1;
          nextSeq += 1;
          const v = values ?? [];
          return {
            rows: [
              {
                id: String(nextSeq),
                match_id: v[0],
                seq: nextSeq,
                innings: v[1],
                over: v[2],
                ball_in_over: v[3],
                delivery_in_over: v[4],
                legal: v[5],
                runs_bat: v[6],
                extras: v[7],
                extra_type: v[8],
                wicket: v[9],
                wicket_type: v[10],
                batter: v[11],
                bowler: v[12],
                commentary: null,
                created_at: new Date(Date.now()).toISOString(),
              },
            ],
          };
        }
        return { rows: [] };
      },
    } as unknown as DbPool;

    const sim = new MatchSimulator(fakePool, {
      matchId: 'demo',
      intervalMs,
      oversPerInnings: 5,
      now: () => Date.now(),
    });

    await sim.initFromDb();
    sim.start();

    // Advance fake clock for 10 ticks
    await vi.advanceTimersByTimeAsync(intervalMs * 10 + 100);
    sim.pause();

    expect(maxActive).toBe(1);
    expect(tickStarts.length).toBeGreaterThanOrEqual(10);

    const gaps: number[] = [];
    for (let i = 1; i < tickStarts.length; i += 1) {
      gaps.push(tickStarts[i]! - tickStarts[i - 1]!);
    }
    const avgGap = gaps.reduce((a, b) => a + b, 0) / gaps.length;
    const maxGap = Math.max(...gaps);

    // Drift-compensated schedule keeps avg gap right at intervalMs (1800ms), NOT 2300ms
    expect(Math.abs(avgGap - intervalMs)).toBeLessThanOrEqual(50);
    expect(maxGap).toBeLessThanOrEqual(intervalMs + tickDurationMs);
  });
});
