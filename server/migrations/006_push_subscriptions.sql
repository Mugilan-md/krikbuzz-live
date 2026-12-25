CREATE TABLE IF NOT EXISTS push_subscriptions (
  id uuid PRIMARY KEY,
  endpoint text NOT NULL UNIQUE,
  keys jsonb NOT NULL,
  match_id text NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT NOW(),
  expires_at timestamptz NOT NULL DEFAULT (NOW() + INTERVAL '6 hours'),
  last_sent_at timestamptz NULL
);

CREATE INDEX IF NOT EXISTS idx_push_subscriptions_match_expires
  ON push_subscriptions (match_id, expires_at);
