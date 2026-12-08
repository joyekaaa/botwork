-- 0002_role_priority_and_proposals.sql: Explicit role priority and self-service role proposals

ALTER TABLE roles ADD COLUMN priority INTEGER NOT NULL DEFAULT 50;

UPDATE roles
SET priority = 20
WHERE slug IN ('ui-ux-design', 'business-analyst');

CREATE TABLE IF NOT EXISTS role_proposals (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL,
  display_name TEXT NOT NULL,
  keywords_json TEXT NOT NULL,
  queries_json TEXT NOT NULL,
  notes TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'approved', 'rejected')),
  market_check_json TEXT NOT NULL DEFAULT '{}',
  submitted_by_discord_id TEXT NOT NULL,
  guild_id TEXT NOT NULL DEFAULT '',
  reviewed_by_discord_id TEXT,
  reviewed_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_role_proposals_status_user
  ON role_proposals(status, submitted_by_discord_id);

CREATE UNIQUE INDEX IF NOT EXISTS idx_role_proposals_pending_slug
  ON role_proposals(slug)
  WHERE status = 'pending';
