-- Migration 001: add messages.channel ('dingtalk' | 'telegram').
-- Existing databases only; fresh installs get the column from schema.sql.
-- Run BEFORE deploying the Telegram-capable Worker code:
--   npx wrangler d1 execute dingtalk-relay --remote \
--     --file=worker/migrations/001-add-channel.sql
-- or paste into the Cloudflare dashboard D1 console.
-- If it errors with "duplicate column name: channel", it was already
-- applied; that is fine, do not re-run.
ALTER TABLE messages ADD COLUMN channel TEXT NOT NULL DEFAULT 'dingtalk';
