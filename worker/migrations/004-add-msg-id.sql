-- Migration 004: add messages.msg_id (dedup key for inbound callbacks).
-- Existing databases only; fresh installs get the column from schema.sql.
-- msg_id existed in schema.sql from the start but no earlier migration
-- added it, so databases created before it was introduced fail every
-- inbound INSERT ("table messages has no column named msg_id") and the
-- message never queues -- no 🤔 ack, no reply. Run this to fix that:
--   npx wrangler d1 execute dingtalk-relay --remote \
--     --file=worker/migrations/004-add-msg-id.sql
-- or paste into the Cloudflare dashboard D1 console.
-- If the first statement errors with "duplicate column name: msg_id",
-- the column already exists; that is fine, still run the index statement
-- (it is a no-op if the index is already there).
ALTER TABLE messages ADD COLUMN msg_id TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_msg_id ON messages(msg_id);
