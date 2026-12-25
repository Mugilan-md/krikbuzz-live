import crypto from 'node:crypto';
import * as webpushNs from 'web-push';

const webpush = ((webpushNs as unknown as { default?: typeof webpushNs }).default ??
  webpushNs) as typeof webpushNs;
import type { DbPool } from '../db/pool.js';
import type { AppConfig } from '../config.js';
import type { BallEventPayload } from '../domain/types.js';
import { logger } from '../logger.js';

export const MAX_PUSH_SUBSCRIPTIONS = 2000;
export const PUSH_EXPIRY_HOURS = 6;
export const PUSH_THROTTLE_SECONDS = 60;
export const PUSH_TTL_SECONDS = 60;
const PUSH_CONCURRENCY = 5;

export interface PushSubscriptionInput {
  endpoint: string;
  keys: {
    p256dh: string;
    auth: string;
  };
}

export interface PushSender {
  sendNotification(
    sub: PushSubscriptionInput,
    payload: string,
    options?: { TTL?: number }
  ): Promise<unknown>;
}

export interface PushServiceOptions {
  publicKey: string;
  privateKey: string;
  subject: string;
  sender?: PushSender;
  now?: () => number;
}

export function buildWicketPushBody(event: BallEventPayload): {
  title: string;
  body: string;
  matchId: string;
  url: string;
  seq: number;
} {
  const how = event.wicketType ? `, ${event.wicketType}` : '';
  return {
    title: 'Krikbuzz Live — Wicket!',
    body: `WICKET! ${event.batter}${how}. ${event.score.runs}/${event.score.wickets} after ${event.score.overs}`,
    matchId: event.matchId,
    url: `/?matchId=${encodeURIComponent(event.matchId)}`,
    seq: event.seq,
  };
}

export class WicketPushService {
  private readonly enabled: boolean;
  private readonly sender: PushSender;
  private readonly now: () => number;
  private readonly publicKey: string;

  constructor(options: PushServiceOptions) {
    this.publicKey = options.publicKey.trim();
    const priv = options.privateKey.trim();
    const subj = options.subject.trim() || 'mailto:demo@krikbuzz.local';
    this.enabled = Boolean(this.publicKey && priv) || Boolean(options.sender && this.publicKey);
    this.now = options.now ?? (() => Date.now());

    if (options.sender) {
      this.sender = options.sender;
    } else {
      if (this.publicKey && priv) {
        webpush.setVapidDetails(subj, this.publicKey, priv);
      }
      this.sender = webpush as unknown as PushSender;
    }
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  getPublicKey(): string | null {
    return this.enabled ? this.publicKey : null;
  }

  async subscribe(
    pool: DbPool,
    matchId: string,
    sub: PushSubscriptionInput
  ): Promise<{ id: string; expiresAt: string }> {
    const expiresAt = new Date(this.now() + PUSH_EXPIRY_HOURS * 3600_000).toISOString();

    const { rows: existing } = await pool.query<{ id: string }>(
      'SELECT id FROM push_subscriptions WHERE endpoint = $1',
      [sub.endpoint]
    );

    if (existing.length === 0) {
      const { rows: cntRows } = await pool.query<{ cnt: string }>(
        'SELECT COUNT(*)::text AS cnt FROM push_subscriptions WHERE expires_at > NOW()'
      );
      if (Number(cntRows[0]?.cnt ?? '0') >= MAX_PUSH_SUBSCRIPTIONS) {
        throw new Error('push_capacity_reached');
      }
    }

    const id = existing[0]?.id ?? crypto.randomUUID();
    await pool.query(
      `INSERT INTO push_subscriptions (id, endpoint, keys, match_id, expires_at)
       VALUES ($1, $2, $3::jsonb, $4, $5)
       ON CONFLICT (endpoint) DO UPDATE
       SET keys = EXCLUDED.keys,
           match_id = EXCLUDED.match_id,
           expires_at = EXCLUDED.expires_at`,
      [id, sub.endpoint, JSON.stringify(sub.keys), matchId, expiresAt]
    );

    return { id, expiresAt };
  }

  async unsubscribe(pool: DbPool, endpoint: string): Promise<boolean> {
    const res = await pool.query('DELETE FROM push_subscriptions WHERE endpoint = $1', [endpoint]);
    return (res.rowCount ?? 0) > 0;
  }

  async pruneExpired(pool: DbPool): Promise<number> {
    const res = await pool.query('DELETE FROM push_subscriptions WHERE expires_at <= NOW()');
    return res.rowCount ?? 0;
  }

  /**
   * Sends wicket push notifications asynchronously AFTER the WS broadcast.
   * - Runs only when `event.wicket === true`.
   * - Skips expired subscriptions and throttles to 1 notification / 60s / subscription.
   * - Deletes subscriptions returning HTTP 404 or 410.
   * - Bounded concurrency; never throws or blocks the ball broadcast path.
   */
  async sendForWicket(pool: DbPool, event: BallEventPayload): Promise<{
    sent: number;
    removed: number;
    skipped: number;
  }> {
    if (!this.enabled || !event.wicket) {
      return { sent: 0, removed: 0, skipped: 0 };
    }

    const nowDate = new Date(this.now());
    const throttleCutoff = new Date(this.now() - PUSH_THROTTLE_SECONDS * 1000);

    const { rows } = await pool.query<{
      id: string;
      endpoint: string;
      keys: PushSubscriptionInput['keys'];
    }>(
      `SELECT id, endpoint, keys
       FROM push_subscriptions
       WHERE match_id = $1
         AND expires_at > $2
         AND (last_sent_at IS NULL OR last_sent_at <= $3)
       LIMIT 2000`,
      [event.matchId, nowDate.toISOString(), throttleCutoff.toISOString()]
    );

    if (rows.length === 0) {
      return { sent: 0, removed: 0, skipped: 0 };
    }

    const payload = JSON.stringify(buildWicketPushBody(event));
    let sent = 0;
    let removed = 0;
    let skipped = 0;

    for (let i = 0; i < rows.length; i += PUSH_CONCURRENCY) {
      const chunk = rows.slice(i, i + PUSH_CONCURRENCY);
      await Promise.all(
        chunk.map(async (row) => {
          try {
            await this.sender.sendNotification(
              { endpoint: row.endpoint, keys: row.keys },
              payload,
              { TTL: PUSH_TTL_SECONDS }
            );
            await pool.query(
              'UPDATE push_subscriptions SET last_sent_at = $2 WHERE id = $1',
              [row.id, nowDate.toISOString()]
            );
            sent += 1;
          } catch (err) {
            const status =
              typeof err === 'object' && err !== null && 'statusCode' in err
                ? Number((err as { statusCode?: unknown }).statusCode)
                : 0;
            if (status === 404 || status === 410) {
              await pool.query('DELETE FROM push_subscriptions WHERE id = $1', [row.id]);
              removed += 1;
            } else {
              skipped += 1;
              logger.debug(
                { status: status || undefined },
                'Web push delivery failed; continuing'
              );
            }
          }
        })
      );
    }

    return { sent, removed, skipped };
  }
}

export function createWicketPushServiceFromConfig(config: AppConfig): WicketPushService {
  return new WicketPushService({
    publicKey: config.VAPID_PUBLIC_KEY,
    privateKey: config.VAPID_PRIVATE_KEY,
    subject: config.VAPID_SUBJECT,
  });
}

export function handleBallForWicketPush(
  pool: DbPool,
  pushService: WicketPushService,
  event: BallEventPayload
): void {
  if (!event.wicket || !pushService.isEnabled()) return;
  void pushService.sendForWicket(pool, event).catch((err) => {
    logger.warn(
      { matchId: event.matchId, err: err instanceof Error ? err.message : String(err) },
      'Async wicket push failed; ball broadcast unaffected'
    );
  });
}
