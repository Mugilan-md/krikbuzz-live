/**
 * Display-only mapping from ever-increasing simulator innings number (1, 2, 3, ...)
 * to human-readable "Match N · Innings 1|2" without changing API or DB schema.
 */
export function formatMatchInnings(innings: number): string {
  const safe = Math.max(1, Math.floor(innings));
  const match = Math.ceil(safe / 2);
  const inningsInMatch = ((safe - 1) % 2) + 1;
  return `Match ${match} · Innings ${inningsInMatch}`;
}
