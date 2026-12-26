/**
 * Lightweight PostgreSQL egress tracker.
 * Estimates bytes returned per query label (row JSON length approximation)
 * WITHOUT ever storing or logging SQL parameters or row data.
 */

export interface EgressLabelStats {
  label: string;
  calls: number;
  rows: number;
  bytes: number;
  bytesPerHour: number;
  mbPerDay: number;
}

export interface EgressSummary {
  windowMinutes: number;
  totalCalls: number;
  totalRows: number;
  totalBytes: number;
  totalMbPerDay: number;
  top: EgressLabelStats[];
}

interface Counter {
  calls: number;
  rows: number;
  bytes: number;
}

const MAX_LABELS = 64;

/**
 * Classifies a SQL statement into a short, parameter-free label.
 */
export function classifySqlLabel(sql: string): string {
  const s = sql.replace(/\s+/g, ' ').trim();
  if (/^SELECT 1$/i.test(s)) return 'keepwarm_ping';
  if (/WITH next_seq AS/i.test(s) && /INSERT INTO balls/i.test(s)) return 'ball_insert_cte';
  if (/WITH cutoff AS/i.test(s) && /DELETE FROM balls/i.test(s)) return 'retention_balls';
  if (/WITH cutoff AS/i.test(s) && /DELETE FROM chat_messages/i.test(s)) return 'retention_chat';
  if (/WITH cutoff AS/i.test(s) && /DELETE FROM innings_summaries/i.test(s)) return 'retention_summaries';
  if (/DELETE FROM push_subscriptions/i.test(s)) return 'retention_push';
  if (/FROM balls\b/i.test(s)) {
    if (/GROUP BY innings/i.test(s) && /SUM\(/i.test(s)) return 'balls_agg_innings';
    if (/GROUP BY batter/i.test(s)) return 'balls_ask_batters';
    if (/GROUP BY bowler/i.test(s)) return 'balls_ask_bowlers';
    if (/GROUP BY.*over/i.test(s)) return 'balls_agg_overs';
    if (/WHERE match_id = \$1 AND seq > \$2/i.test(s)) return 'balls_since';
    if (/WHERE match_id = \$1 AND innings = \$2 AND over = \$3/i.test(s)) return 'balls_over';
    if (/WHERE match_id = \$1 AND innings = \$2/i.test(s)) return 'balls_innings';
    if (/SELECT MIN\(seq\)/i.test(s)) return 'balls_oldest_seq';
    if (/SELECT COUNT\(\*\)/i.test(s)) return 'balls_count';
    return 'balls_other';
  }
  if (/FROM predictions\b/i.test(s)) {
    if (/EXISTS/i.test(s)) return 'predictions_exists';
    if (/scored = FALSE/i.test(s)) return 'predictions_unscored';
    if (/GROUP BY/i.test(s)) return 'leaderboard_query';
    return 'predictions_other';
  }
  if (/FROM chat_messages\b/i.test(s)) return 'chat_query';
  if (/FROM innings_summaries\b/i.test(s)) return 'summary_query';
  if (/FROM matches\b/i.test(s)) return 'matches_query';
  if (/FROM users\b/i.test(s)) return 'users_query';
  if (/FROM push_subscriptions\b/i.test(s)) return 'push_query';
  return 'other';
}

export function estimateRowsBytes(rows: unknown[] | undefined): number {
  if (!rows || rows.length === 0) return 0;
  // Fast estimate: sample up to first 10 rows and extrapolate for large result sets
  const sampleCount = Math.min(rows.length, 10);
  let sampleBytes = 0;
  for (let i = 0; i < sampleCount; i += 1) {
    try {
      sampleBytes += JSON.stringify(rows[i]).length;
    } catch {
      sampleBytes += 64;
    }
  }
  return Math.round((sampleBytes / sampleCount) * rows.length);
}

export class DbEgressTracker {
  private readonly counters = new Map<string, Counter>();
  private readonly startedAt: number;
  private readonly now: () => number;

  constructor(now: () => number = () => Date.now()) {
    this.now = now;
    this.startedAt = now();
  }

  record(sql: string, rows: unknown[] | undefined): void {
    const label = classifySqlLabel(sql);
    const bytes = estimateRowsBytes(rows);
    const rowCount = rows?.length ?? 0;

    let entry = this.counters.get(label);
    if (!entry) {
      if (this.counters.size >= MAX_LABELS) {
        entry = this.counters.get('other') ?? { calls: 0, rows: 0, bytes: 0 };
        this.counters.set('other', entry);
      } else {
        entry = { calls: 0, rows: 0, bytes: 0 };
        this.counters.set(label, entry);
      }
    }
    entry.calls += 1;
    entry.rows += rowCount;
    entry.bytes += bytes;
  }

  reset(): void {
    this.counters.clear();
  }

  getSummary(limit = 10): EgressSummary {
    const elapsedMs = Math.max(1000, this.now() - this.startedAt);
    const hours = elapsedMs / 3_600_000;
    const windowMinutes = Number((elapsedMs / 60_000).toFixed(2));

    let totalCalls = 0;
    let totalRows = 0;
    let totalBytes = 0;

    const items: EgressLabelStats[] = [];
    for (const [label, c] of this.counters.entries()) {
      totalCalls += c.calls;
      totalRows += c.rows;
      totalBytes += c.bytes;
      const bytesPerHour = c.bytes / hours;
      const mbPerDay = (bytesPerHour * 24) / (1024 * 1024);
      items.push({
        label,
        calls: c.calls,
        rows: c.rows,
        bytes: c.bytes,
        bytesPerHour: Math.round(bytesPerHour),
        mbPerDay: Number(mbPerDay.toFixed(2)),
      });
    }

    items.sort((a, b) => b.bytes - a.bytes);
    const totalMbPerDay = Number((((totalBytes / hours) * 24) / (1024 * 1024)).toFixed(2));

    return {
      windowMinutes,
      totalCalls,
      totalRows,
      totalBytes,
      totalMbPerDay,
      top: items.slice(0, limit),
    };
  }
}

export const dbEgressTracker = new DbEgressTracker();
