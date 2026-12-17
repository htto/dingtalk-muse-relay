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
  status TEXT NOT NULL DEFAULT 'pending',  -- pending | claimed | replying | replied | dead
  attempts INTEGER NOT NULL DEFAULT 0,     -- releases + expired claims; dead at 5
  claim_token TEXT,                        -- rotates per claim; stale replies rejected
  created_at INTEGER NOT NULL,
  claimed_at INTEGER,
  replied_at INTEGER,
  error TEXT,
  card_instance_id TEXT,
  media_ref TEXT,        -- download:<code> | tgfile:<id> | d1:<id> | d1chunks:<id>:<size>:<n> | oversize:<code>:<size> | media_failed:<detail>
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

-- Inbound media over the inline limit (<=20MB), split under the D1
-- single-row cap and reassembled by GET /media/:id. size is the total
-- byte count (stored on every chunk row for integrity checking).
CREATE TABLE IF NOT EXISTS media_chunks (
  message_id TEXT NOT NULL,
  idx INTEGER NOT NULL,
  content_type TEXT,
  size INTEGER,
  data BLOB NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (message_id, idx)
);

-- Choice-card texts, so a click can re-render the card without buttons
-- while keeping the original question visible. allowed_actions /
-- recipient / expiry bound what a (possibly unsigned) click may do.
CREATE TABLE IF NOT EXISTS cards (
  card_instance_id TEXT PRIMARY KEY,
  text TEXT,
  created_at INTEGER NOT NULL,
  allowed_actions TEXT,
  recipient_staff_id TEXT,
  expires_at INTEGER,
  used_at INTEGER
);
