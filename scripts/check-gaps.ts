/**
 * Read-only ball cadence analyzer for the live Krikbuzz Live server.
 *
 * Usage:
 *   npx --workspace=server tsx ../scripts/check-gaps.ts [base-url] [window]
 */
const BASE_URL = (process.argv[2] ?? 'https://krikbuzz-live-w5ba.onrender.com').replace(/\/+$/, '');
const WINDOW = Math.max(2, Number(process.argv[3] ?? '3000'));

interface BallItem {
  seq: number;
  ts: string;
}

interface GapEntry {
  fromSeq: number;
  toSeq: number;
  ts: string;
  gapSec: number;
  kind: 'restart/deploy/sleep' | 'slow tick';
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, idx)] ?? 0;
}

function summarize(label: string, values: number[]): void {
  if (values.length === 0) {
    console.log(`\n${label}: (no samples)`);
    return;
  }
  const sorted = [...values].sort((a, b) => a - b);
  const sum = values.reduce((a, b) => a + b, 0);
  const avg = sum / values.length;
  const above25 = values.filter((v) => v > 2.5).length;
  const above3 = values.filter((v) => v > 3).length;

  console.log(`\n=== ${label} ===`);
  console.log(`Samples (gaps): ${values.length}`);
  console.log(`min:            ${sorted[0]!.toFixed(3)} s`);
  console.log(`avg:            ${avg.toFixed(3)} s`);
  console.log(`p50:            ${percentile(sorted, 50).toFixed(3)} s`);
  console.log(`p95:            ${percentile(sorted, 95).toFixed(3)} s`);
  console.log(`p99:            ${percentile(sorted, 99).toFixed(3)} s`);
  console.log(`max:            ${sorted[sorted.length - 1]!.toFixed(3)} s`);
  console.log(`gaps > 2.5s:    ${above25} (${((above25 / values.length) * 100).toFixed(2)}%)`);
  console.log(`gaps > 3s:      ${above3} (${((above3 / values.length) * 100).toFixed(2)}%)`);
}

async function main(): Promise<void> {
  const stateRes = await fetch(`${BASE_URL}/api/matches/demo/state`);
  if (!stateRes.ok) {
    throw new Error(`GET /state failed: HTTP ${stateRes.status}`);
  }
  const state = (await stateRes.json()) as { lastSeq: number };
  const since = Math.max(0, state.lastSeq - WINDOW);

  const ballsRes = await fetch(`${BASE_URL}/api/matches/demo/balls?since=${since}`);
  if (!ballsRes.ok) {
    throw new Error(`GET /balls?since=${since} failed: HTTP ${ballsRes.status}`);
  }
  const data = (await ballsRes.json()) as {
    balls: BallItem[];
    truncated?: boolean;
    oldestSeq?: number;
  };
  const balls = data.balls.sort((a, b) => a.seq - b.seq);

  console.log(`Target:         ${BASE_URL}`);
  console.log(`State lastSeq:  ${state.lastSeq}`);
  console.log(`Requested:      since=${since} (window=${WINDOW})`);
  console.log(`oldestSeq:      ${data.oldestSeq ?? 'n/a'} | truncated: ${Boolean(data.truncated)}`);
  console.log(`Balls analysed: ${balls.length} (seq ${balls[0]?.seq ?? '-'}..${balls[balls.length - 1]?.seq ?? '-'})`);

  if (balls.length < 2) {
    console.log('Not enough balls to compute gaps.');
    return;
  }

  const allGaps: number[] = [];
  const steadyGaps: number[] = [];
  const largeGaps: GapEntry[] = [];

  for (let i = 1; i < balls.length; i += 1) {
    const prev = balls[i - 1]!;
    const curr = balls[i]!;
    const gapSec = (Date.parse(curr.ts) - Date.parse(prev.ts)) / 1000;
    allGaps.push(gapSec);

    if (gapSec > 10) {
      largeGaps.push({
        fromSeq: prev.seq,
        toSeq: curr.seq,
        ts: curr.ts,
        gapSec,
        kind: 'restart/deploy/sleep',
      });
    } else {
      steadyGaps.push(gapSec);
      if (gapSec > 3) {
        largeGaps.push({
          fromSeq: prev.seq,
          toSeq: curr.seq,
          ts: curr.ts,
          gapSec,
          kind: 'slow tick',
        });
      }
    }
  }

  summarize('ALL GAPS', allGaps);
  summarize('EXCLUDING RESTART/DEPLOY/SLEEP (>10s)', steadyGaps);

  const slowTicks = largeGaps.filter((g) => g.kind === 'slow tick');
  const restarts = largeGaps.filter((g) => g.kind === 'restart/deploy/sleep');

  console.log(`\n=== GAPS > 3 SECONDS (${largeGaps.length} total: ${restarts.length} restart/deploy/sleep, ${slowTicks.length} slow ticks) ===`);
  if (largeGaps.length === 0) {
    console.log('None!');
  } else {
    for (const g of largeGaps) {
      console.log(`  seq ${g.fromSeq} -> ${g.toSeq} | ${g.gapSec.toFixed(3)} s | ${g.kind} | ${g.ts}`);
    }
  }

  const maxSlowTick = slowTicks.length > 0 ? Math.max(...slowTicks.map((g) => g.gapSec)) : null;
  console.log(
    `\nMax slow tick (3-10s): ${maxSlowTick !== null ? `${maxSlowTick.toFixed(3)} s` : 'none (0 slow ticks)'}`
  );
}

main().catch((err) => {
  console.error('check-gaps failed:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
