/**
 * 50-client WebSocket realtime load & reconnect replay verifier.
 *
 * Usage:
 *   npx tsx scripts/loadtest.ts [ws-url] [--clients=50] [--duration-ms=20000] [--drop-count=10] [--drop-ms=10000]
 *
 * Example:
 *   npx tsx scripts/loadtest.ts ws://localhost:3000/ws?matchId=demo
 */
import { WebSocket } from 'ws';

interface ClientTracker {
  id: number;
  ws: WebSocket | null;
  lastSeq: number;
  received: number[];
  duplicates: number;
  gaps: number;
  outOfOrder: number;
  reconnected: boolean;
}

function parseArg(name: string, fallback: number): number {
  const prefix = `--${name}=`;
  const hit = process.argv.find((a) => a.startsWith(prefix));
  if (!hit) return fallback;
  const n = Number(hit.slice(prefix.length));
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, idx)] ?? 0;
}

function toMB(bytes: number): string {
  return (bytes / (1024 * 1024)).toFixed(2);
}

const rawUrl = process.argv.find((a) => a.startsWith('ws://') || a.startsWith('wss://')) ??
  process.env.LOADTEST_URL ??
  'ws://localhost:3000/ws?matchId=demo';

const clientCount = parseArg('clients', 50);
const steadyMs = parseArg('duration-ms', 15_000);
const dropCount = Math.min(clientCount, parseArg('drop-count', 10));
const dropMs = parseArg('drop-ms', 20_000);
const postReconnectMs = parseArg('post-ms', 8_000);

const latenciesMs: number[] = [];
const clients: ClientTracker[] = [];
let firstLiveSeqSeen: number | null = null;

function buildUrl(base: string, since?: number): string {
  const u = new URL(base);
  if (since !== undefined) {
    u.searchParams.set('since', String(since));
  }
  return u.toString();
}

function attachClient(tracker: ClientTracker, since?: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const url = buildUrl(rawUrl, since);
    const ws = new WebSocket(url);
    tracker.ws = ws;

    const openTimer = setTimeout(() => reject(new Error(`Client ${tracker.id} open timeout`)), 10_000);

    ws.once('open', () => {
      clearTimeout(openTimer);
      resolve();
    });

    ws.once('error', (err) => {
      clearTimeout(openTimer);
      reject(err);
    });

    ws.on('message', (data) => {
      let msg: { type?: string; seq?: number; ts?: string };
      try {
        msg = JSON.parse(data.toString()) as { type?: string; seq?: number; ts?: string };
      } catch {
        return;
      }

      if (msg.type === 'ball' && typeof msg.seq === 'number') {
        const seq = msg.seq;

        if (tracker.received.length === 0) {
          if (firstLiveSeqSeen === null && !tracker.reconnected) {
            firstLiveSeqSeen = seq;
          }
          tracker.lastSeq = seq;
          tracker.received.push(seq);
        } else if (seq === tracker.lastSeq) {
          tracker.duplicates += 1;
          return;
        } else if (seq < tracker.lastSeq) {
          tracker.outOfOrder += 1;
          return;
        } else if (seq > tracker.lastSeq + 1) {
          tracker.gaps += seq - tracker.lastSeq - 1;
          tracker.lastSeq = seq;
          tracker.received.push(seq);
        } else {
          tracker.lastSeq = seq;
          tracker.received.push(seq);
        }

        // Only measure delivery latency for live balls (skip replayed history after reconnect)
        if (!tracker.reconnected && typeof msg.ts === 'string') {
          const serverTs = Date.parse(msg.ts);
          if (Number.isFinite(serverTs)) {
            const latency = Date.now() - serverTs;
            if (latency >= 0) {
              latenciesMs.push(latency);
            }
          }
        }
      }
    });
  });
}

async function main(): Promise<void> {
  const heapBefore = process.memoryUsage().heapUsed;
  console.log(`[loadtest] Target: ${rawUrl}`);
  console.log(
    `[loadtest] Clients: ${clientCount} | Steady: ${steadyMs}ms | Drop: ${dropCount} clients for ${dropMs}ms | Post-reconnect: ${postReconnectMs}ms`
  );
  console.log(`[loadtest] Client heapUsed before: ${toMB(heapBefore)} MB`);

  for (let i = 0; i < clientCount; i += 1) {
    const tracker: ClientTracker = {
      id: i + 1,
      ws: null,
      lastSeq: 0,
      received: [],
      duplicates: 0,
      gaps: 0,
      outOfOrder: 0,
      reconnected: false,
    };
    clients.push(tracker);
  }

  // Open all 50 clients in parallel
  await Promise.all(clients.map((c) => attachClient(c)));
  console.log(`[loadtest] All ${clientCount} clients connected. Observing live feed...`);

  await new Promise((r) => setTimeout(r, steadyMs));

  // Reconnect scenario: drop `dropCount` clients for `dropMs`, then reconnect with `since`
  const dropped = clients.slice(0, dropCount);
  const dropSnapshot = new Map<number, number>();
  for (const c of dropped) {
    dropSnapshot.set(c.id, c.lastSeq);
    c.reconnected = true;
    c.ws?.close();
    c.ws = null;
  }
  console.log(`[loadtest] Dropped ${dropped.length} clients for ${dropMs}ms...`);

  await new Promise((r) => setTimeout(r, dropMs));

  console.log(`[loadtest] Reconnecting ${dropped.length} clients with ?since=<lastSeq>...`);
  await Promise.all(dropped.map((c) => attachClient(c, dropSnapshot.get(c.id))));

  await new Promise((r) => setTimeout(r, postReconnectMs));

  // Close all sockets cleanly
  for (const c of clients) {
    c.ws?.close();
  }
  await new Promise((r) => setTimeout(r, 300));

  const heapAfter = process.memoryUsage().heapUsed;
  const sortedLat = [...latenciesMs].sort((a, b) => a - b);
  const p50 = percentile(sortedLat, 50);
  const p95 = percentile(sortedLat, 95);
  const max = sortedLat.length > 0 ? sortedLat[sortedLat.length - 1]! : 0;

  let totalDupes = 0;
  let totalGaps = 0;
  let totalOutOfOrder = 0;
  let minBalls = Infinity;
  let maxBalls = 0;

  for (const c of clients) {
    totalDupes += c.duplicates;
    totalGaps += c.gaps;
    totalOutOfOrder += c.outOfOrder;
    if (c.received.length < minBalls) minBalls = c.received.length;
    if (c.received.length > maxBalls) maxBalls = c.received.length;
  }

  console.log('\n=== LOAD TEST REPORT ===');
  console.log(`Clients:             ${clientCount}`);
  console.log(`Balls per client:    min=${minBalls}, max=${maxBalls}`);
  console.log(`Latency samples:     ${sortedLat.length}`);
  console.log(`Latency p50/p95/max: ${p50} ms / ${p95} ms / ${max} ms`);
  console.log(`Duplicates total:    ${totalDupes}`);
  console.log(`Skipped seqs (gaps): ${totalGaps}`);
  console.log(`Out-of-order total:  ${totalOutOfOrder}`);
  console.log(`Client heapUsed:     before=${toMB(heapBefore)} MB -> after=${toMB(heapAfter)} MB`);

  // Check reconnected clients caught up to steady clients' max seq
  const steadyMaxSeq = Math.max(...clients.slice(dropCount).map((c) => c.lastSeq));
  const laggedReconnects = dropped.filter((c) => c.lastSeq < steadyMaxSeq);

  if (totalDupes > 0 || totalGaps > 0 || totalOutOfOrder > 0) {
    console.error('FAIL: Detected duplicate, skipped, or out-of-order seq!');
    process.exit(1);
  }
  if (minBalls === 0) {
    console.error('FAIL: At least one client received 0 balls!');
    process.exit(1);
  }
  if (laggedReconnects.length > 0) {
    console.error(
      `FAIL: ${laggedReconnects.length} reconnected client(s) lagged behind steadyMaxSeq=${steadyMaxSeq}`
    );
    process.exit(1);
  }
  console.log('PASS: Every client received every ball in strict ascending order with 0 duplicates and 0 gaps.');
}

main().catch((err) => {
  console.error('[loadtest] Fatal error:', err);
  process.exit(1);
});
