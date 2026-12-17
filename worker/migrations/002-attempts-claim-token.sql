-- Migration 002: attempts/dead-letter + claim token (audit fixes).
-- Existing databases only; fresh installs get the columns from schema.sql.
-- Run BEFORE deploying the audit-fix Worker code:
--   npx wrangler d1 execute dingtalk-relay --remote \
--     --file=worker/migrations/002-attempts-claim-token.sql
-- or paste into the Cloudflare dashboard D1 console.
-- If a statement errors with "duplicate column name", it was already
-- applied; that is fine, do not re-run that statement.
ALTER TABLE messages ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE messages ADD COLUMN claim_token TEXT;
