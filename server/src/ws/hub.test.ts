import http from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import type { BallEventPayload } from '../domain/types.js';
import { WsHub } from './hub.js';
import { mergeReplayAndBuffer } from './replay.js';

function makeBallEvent(seq: number, matchId = 'demo'): BallEventPayload {
  return {
    type: 'ball',
    seq,
    matchId,
    innings: 1,
    over: 1,
    ball: ((seq - 1) % 6) + 1,
    deliveryInOver: ((seq - 1) % 6) + 1,
    legal: true,
    runs: 1,
    extras: 0,
    extraType: null,
    wicket: false,
    wicketType: null,
    batter: 'Aarav Rao',
    nonStriker: 'Dev Malhotra',
    bowler: 'Mohit Kapoor',
    commentary: null,
    score: {
      runs: seq,
      wickets: 0,
      overs: `0.${seq % 6}`,
      legalBalls: seq,
      runRate: '6.00',
      innings: 1,
    },
    ts: new Date().toISOString(),
  };
}

function collectBalls(ws: WebSocket, targetCount: number): Promise<number[]> {
  return new Promise((resolve, reject) => {
    const seqs: number[] = [];
    const timer = setTimeout(
      () => reject(new Error(`Timed out waiting for ${targetCount} balls (got ${seqs.length}: ${seqs.join(',')})`)),
      5000
    );
    ws.on('message', (data) => {
      const msg = JSON.parse(data.toString()) as { type: string; seq?: number };
      if (msg.type === 'ball' && typeof msg.seq === 'number') {
        seqs.push(msg.seq);
        if (seqs.length === targetCount) {
          clearTimeout(timer);
          resolve(seqs);
        }
      }
    });
    ws.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

function waitForOpen(ws: WebSocket): Promise<void> {
  return new Promise((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });
}

describe('mergeReplayAndBuffer (pure)', () => {
  it('dedupes overlapping seqs and preserves strict ascending order', () => {
    const replayed = [
      { seq: 1, raw: '1' },
      { seq: 2, raw: '2' },
      { seq: 3, raw: '3' },
    ];
    const buffered = [
      { seq: 3, raw: '3-dup' },
      { seq: 2, raw: '2-dup' },
      { seq: 5, raw: '5' },
      { seq: 4, raw: '4' },
    ];
    const { toSend, lastSent } = mergeReplayAndBuffer(replayed, buffered, 0);
    expect(toSend.map((f) => f.seq)).toEqual([1, 2, 3, 4, 5]);
    expect(toSend.map((f) => f.raw)).toEqual(['1', '2', '3', '4', '5']);
    expect(lastSent).toBe(5);
  });

  it('skips frames at or below initialLastSent', () => {
    const { toSend, lastSent } = mergeReplayAndBuffer(
      [{ seq: 1, raw: '1' }, { seq: 2, raw: '2' }, { seq: 3, raw: '3' }],
      [{ seq: 3, raw: '3' }, { seq: 4, raw: '4' }],
      2
    );
    expect(toSend.map((f) => f.seq)).toEqual([3, 4]);
    expect(lastSent).toBe(4);
  });
});

describe('WsHub replay-then-live & broadcast', () => {
  let server: http.Server | null = null;
  let hub: WsHub | null = null;
  const openClients: WebSocket[] = [];

  afterEach(async () => {
    for (const c of openClients) {
      if (c.readyState === WebSocket.OPEN || c.readyState === WebSocket.CONNECTING) {
        c.close();
      }
    }
    openClients.length = 0;
    if (hub) {
      await hub.close();
      hub = null;
    }
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = null;
    }
  });

  it('buffers live balls arriving mid-replay, skips duplicates, and delivers strictly ascending seqs', async () => {
    let releaseReplay!: () => void;
    const replayGate = new Promise<void>((resolve) => {
      releaseReplay = resolve;
    });
    let replayStarted!: () => void;
    const replayStartedPromise = new Promise<void>((resolve) => {
      replayStarted = resolve;
    });

    server = http.createServer();
    hub = new WsHub(server, null, {
      matchInfoFetcher: async () => ({ lastSeq: 4 }),
      replayFetcher: async (_matchId, _since, onBatch) => {
        replayStarted();
        await replayGate;
        // DB replay returns balls 1..4 (overlapping with live balls 3, 4)
        onBatch([1, 2, 3, 4].map((seq) => ({ seq, raw: JSON.stringify(makeBallEvent(seq)) })));
      },
    });

    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address() as { port: number };

    const ws = new WebSocket(`ws://127.0.0.1:${addr.port}/ws?matchId=demo&since=0`);
    openClients.push(ws);
    const firstBallPromise = new Promise<{ batter: string; nonStriker?: string }>((resolve) => {
      ws.on('message', (data) => {
        const msg = JSON.parse(data.toString()) as { type: string; batter?: string; nonStriker?: string };
        if (msg.type === 'ball' && msg.batter) {
          resolve({ batter: msg.batter, nonStriker: msg.nonStriker });
        }
      });
    });
    const receivedPromise = collectBalls(ws, 5);

    // Wait until socket is registered in buffering mode and DB replay is in-flight
    await replayStartedPromise;

    // Broadcast overlapping live balls 3, 4, and new ball 5 during replay
    hub.broadcastBall('demo', makeBallEvent(3));
    hub.broadcastBall('demo', makeBallEvent(4));
    hub.broadcastBall('demo', makeBallEvent(5));

    // Now finish replay; hub must flush buffer skipping seq <= 4, emit 5, then go live
    releaseReplay();

    const seqs = await receivedPromise;
    expect(seqs).toEqual([1, 2, 3, 4, 5]);
    const firstBall = await firstBallPromise;
    expect(firstBall.nonStriker).toBe('Dev Malhotra');
    expect(firstBall.batter).not.toBe(firstBall.nonStriker);
  });

  it('serializes each broadcast ball once across all connected clients without duplicates or skips', async () => {
    server = http.createServer();
    hub = new WsHub(server, null, {
      matchInfoFetcher: async () => ({ lastSeq: 0 }),
      replayFetcher: async () => {},
    });

    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address() as { port: number };

    const clientCount = 20;
    const ballPromises: Promise<number[]>[] = [];

    for (let i = 0; i < clientCount; i += 1) {
      const ws = new WebSocket(`ws://127.0.0.1:${addr.port}/ws?matchId=demo`);
      openClients.push(ws);
      await waitForOpen(ws);
      ballPromises.push(collectBalls(ws, 5));
    }

    // Wait a tick for all sockets to finish empty replay and enter live mode
    await new Promise((r) => setTimeout(r, 50));

    const stringifySpy = vi.spyOn(JSON, 'stringify');
    for (let seq = 1; seq <= 5; seq += 1) {
      hub.broadcastBall('demo', makeBallEvent(seq));
    }
    // Exactly 1 JSON.stringify call per ball regardless of 20 connected clients
    expect(stringifySpy).toHaveBeenCalledTimes(5);
    stringifySpy.mockRestore();

    const allResults = await Promise.all(ballPromises);
    for (const seqs of allResults) {
      expect(seqs).toEqual([1, 2, 3, 4, 5]);
    }
  });

  it('rejects negative or non-integer since parameter with error message', async () => {
    server = http.createServer();
    hub = new WsHub(server, null, {
      matchInfoFetcher: async () => ({ lastSeq: 0 }),
      replayFetcher: async () => {},
    });

    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address() as { port: number };

    const ws = new WebSocket(`ws://127.0.0.1:${addr.port}/ws?matchId=demo&since=-5`);
    openClients.push(ws);

    const firstMsg = await new Promise<{ type: string; error?: string }>((resolve) => {
      ws.once('message', (data) => resolve(JSON.parse(data.toString())));
    });
    expect(firstMsg.type).toBe('error');
    expect(firstMsg.error).toBe('invalid_since');
  });
});
