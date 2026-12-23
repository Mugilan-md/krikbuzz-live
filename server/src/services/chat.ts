import crypto from 'node:crypto';
import type { DbPool } from '../db/pool.js';
import { queryWithRetry } from '../db/pool.js';
import type { AppConfig } from '../config.js';
import { ModerationService, type ProviderConfig } from '../moderation/llm.js';

export interface ChatMessageRecord {
  id: string;
  user: {
    id: string;
    name: string;
  };
  text: string;
  ts: string;
}

interface ChatRow {
  id: string;
  user_id: string;
  user_name: string;
  text: string;
  created_at: Date | string;
}

function mapChatRow(row: ChatRow): ChatMessageRecord {
  return {
    id: row.id,
    user: {
      id: row.user_id,
      name: row.user_name,
    },
    text: row.text,
    ts: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
  };
}

export async function insertChatMessage(
  pool: DbPool,
  matchId: string,
  userId: string,
  userName: string,
  text: string
): Promise<ChatMessageRecord> {
  const id = crypto.randomUUID();
  const { rows } = await queryWithRetry<ChatRow>(
    pool,
    `INSERT INTO chat_messages (id, match_id, user_id, user_name, text)
     VALUES ($1, $2, $3, $4, $5)
     RETURNING id, user_id, user_name, text, created_at`,
    [id, matchId, userId, userName, text]
  );
  return mapChatRow(rows[0]!);
}

/**
 * Returns the latest 50 chat messages for a match, ordered oldest -> newest.
 */
export async function getRecentChatMessages(
  pool: DbPool,
  matchId: string,
  limit = 50
): Promise<ChatMessageRecord[]> {
  const { rows } = await queryWithRetry<ChatRow>(
    pool,
    `SELECT id, user_id, user_name, text, created_at
     FROM (
       SELECT id, user_id, user_name, text, created_at
       FROM chat_messages
       WHERE match_id = $1
       ORDER BY created_at DESC
       LIMIT $2
     ) recent
     ORDER BY created_at ASC`,
    [matchId, limit]
  );
  return rows.map(mapChatRow);
}

export function createModerationServiceFromConfig(config: AppConfig): ModerationService {
  const makeProvider = (
    provider: 'groq' | 'gemini',
    model: string
  ): ProviderConfig | null => {
    const apiKey = provider === 'groq' ? config.GROQ_API_KEY : config.GEMINI_API_KEY;
    if (!apiKey) return null;
    return {
      provider,
      model,
      apiKey,
      rpmLimit: provider === 'groq' ? config.GROQ_RPM_LIMIT : config.GEMINI_RPM_LIMIT,
      rpdLimit: provider === 'groq' ? config.GROQ_RPD_LIMIT : config.GEMINI_RPD_LIMIT,
    };
  };

  return new ModerationService({
    primary: makeProvider(config.MODERATION_PRIMARY_PROVIDER, config.MODERATION_PRIMARY_MODEL),
    fallback: makeProvider(config.MODERATION_FALLBACK_PROVIDER, config.MODERATION_FALLBACK_MODEL),
    timeoutMs: 2000,
  });
}
