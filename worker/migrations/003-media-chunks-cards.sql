-- Migration 003: chunked media (>1.5MB, <=20MB) + card click bounds.
-- Existing databases only; fresh installs get these from schema.sql.
-- Run BEFORE deploying the audit-fix Worker code (after 002):
--   npx wrangler d1 execute dingtalk-relay --remote \
--     --file=worker/migrations/003-media-chunks-cards.sql
-- or paste into the Cloudflare dashboard D1 console.
-- If a statement errors with "duplicate column name", it was already
-- applied; that is fine, do not re-run that statement.
CREATE TABLE IF NOT EXISTS media_chunks (
  message_id TEXT NOT NULL,
  idx INTEGER NOT NULL,
  content_type TEXT,
  size INTEGER,
  data BLOB NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (message_id, idx)
);
ALTER TABLE cards ADD COLUMN allowed_actions TEXT;
ALTER TABLE cards ADD COLUMN recipient_staff_id TEXT;
ALTER TABLE cards ADD COLUMN expires_at INTEGER;
ALTER TABLE cards ADD COLUMN used_at INTEGER;
