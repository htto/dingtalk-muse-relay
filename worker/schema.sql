-- D1 schema for the DingTalk webhook queue (Worker v2).
-- Apply once after creating the database:
--   npx wrangler d1 create dingtalk-relay
--   npx wrangler d1 execute dingtalk-relay --remote --file=schema.sql
-- or paste this file into the Cloudflare dashboard D1 console.

CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  msg_id TEXT UNIQUE,
  channel TEXT NOT NULL DEFAULT 'dingtalk',  -- dingtalk | telegram
  type TEXT,
  sender_staff_id TEXT,
  conversation_id TEXT,
  conversation_type TEXT,
  text TEXT,
  payload_json TEXT,
  status TEXT NOT NULL DEFAULT 'pending',  -- pending | claimed | replied
  created_at INTEGER NOT NULL,
  claimed_at INTEGER,
  replied_at INTEGER,
  error TEXT,
  card_instance_id TEXT,
  media_ref TEXT,        -- download:<code> | d1:<message_id> | oversize:<code>:<size>
  session_webhook TEXT,
  session_expires_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_messages_status_created
  ON messages (status, created_at);

-- One choice per card: repeat clicks (or clicking the other button)
-- are dropped by this partial unique index + INSERT OR IGNORE.
CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_card_callback_once
  ON messages (card_instance_id)
  WHERE type = 'card_callback' AND card_instance_id IS NOT NULL;

-- Inbound media blobs (kept under the 2MB D1 row cap by the Worker).
CREATE TABLE IF NOT EXISTS media (
  message_id TEXT PRIMARY KEY,
  content_type TEXT,
  size INTEGER,
  data BLOB,
  created_at INTEGER NOT NULL
);

-- Choice-card texts, so a click can re-render the card without buttons
-- while keeping the original question visible.
CREATE TABLE IF NOT EXISTS cards (
  card_instance_id TEXT PRIMARY KEY,
  text TEXT,
  created_at INTEGER NOT NULL
);
