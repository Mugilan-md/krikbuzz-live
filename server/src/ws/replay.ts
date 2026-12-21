export interface SequencedFrame {
  seq: number;
  raw: string;
}

/**
 * Pure merge helper for the reconnect replay-then-live algorithm (spec §5):
 * 1. Replayed frames are emitted in strictly ascending seq order.
 * 2. Buffered live frames with seq <= lastSent are skipped (no duplicates).
 * 3. Remaining buffered frames are emitted in strictly ascending seq order.
 */
export function mergeReplayAndBuffer(
  replayed: readonly SequencedFrame[],
  buffered: readonly SequencedFrame[],
  initialLastSent = 0
): { toSend: SequencedFrame[]; lastSent: number } {
  const toSend: SequencedFrame[] = [];
  let lastSent = initialLastSent;

  const sortedReplay = [...replayed].sort((a, b) => a.seq - b.seq);
  for (const frame of sortedReplay) {
    if (frame.seq <= lastSent) continue;
    toSend.push(frame);
    lastSent = frame.seq;
  }

  const sortedBuffer = [...buffered].sort((a, b) => a.seq - b.seq);
  for (const frame of sortedBuffer) {
    if (frame.seq <= lastSent) continue;
    toSend.push(frame);
    lastSent = frame.seq;
  }

  return { toSend, lastSent };
}
