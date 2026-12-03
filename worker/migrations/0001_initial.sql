-- 0001_initial.sql: Initial Cloudflare D1 schema for job-radar-discord

CREATE TABLE IF NOT EXISTS roles (
  slug TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  keywords_json TEXT NOT NULL,
  exclude_keywords_json TEXT NOT NULL DEFAULT '[]',
  queries_json TEXT NOT NULL DEFAULT '[]',
  is_active INTEGER NOT NULL DEFAULT 1,
  sort_order INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS sources_registry (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  adapter TEXT NOT NULL,
  slug_or_key TEXT NOT NULL,
  display_name TEXT NOT NULL,
  tier INTEGER NOT NULL DEFAULT 1 CHECK(tier IN (1, 2)),
  config_json TEXT NOT NULL DEFAULT '{}',
  is_active INTEGER NOT NULL DEFAULT 1,
  added_by TEXT NOT NULL DEFAULT 'seed',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  UNIQUE(adapter, slug_or_key)
);

CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY,
  role_slug TEXT NOT NULL,
  source TEXT NOT NULL,
  company TEXT NOT NULL,
  title TEXT NOT NULL,
  location TEXT NOT NULL DEFAULT '',
  work_mode TEXT NOT NULL DEFAULT 'unknown' CHECK(work_mode IN ('remote', 'hybrid', 'onsite', 'unknown')),
  employment_type TEXT NOT NULL DEFAULT 'unknown' CHECK(employment_type IN ('full_time', 'contract', 'freelance', 'internship', 'unknown')),
  seniority TEXT NOT NULL DEFAULT 'unknown' CHECK(seniority IN ('intern', 'junior', 'mid', 'senior', 'lead_plus', 'unknown')),
  exp_min_years INTEGER,
  exp_max_years INTEGER,
  exp_label TEXT NOT NULL DEFAULT 'Tidak dicantumkan',
  estimated_monthly_idr INTEGER,
  salary_display TEXT NOT NULL DEFAULT 'Undisclosed',
  requirements_excerpt TEXT NOT NULL DEFAULT '',
  apply_url TEXT NOT NULL,
  normalized_url TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  date_posted TEXT,
  date_found TEXT NOT NULL,
  ingest_mode TEXT NOT NULL DEFAULT 'cloud' CHECK(ingest_mode IN ('cloud', 'local_catchup', 'manual')),
  approval_status TEXT NOT NULL DEFAULT 'approved' CHECK(approval_status IN ('approved', 'pending', 'rejected', 'draft')),
  submitted_by_discord_id TEXT,
  submitted_guild_id TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  UNIQUE(normalized_url, role_slug),
  UNIQUE(fingerprint, role_slug)
);

CREATE INDEX IF NOT EXISTS idx_jobs_approved_role_date
  ON jobs(approval_status, role_slug, date_found DESC, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_jobs_approved_role_mode
  ON jobs(approval_status, role_slug, work_mode, employment_type, date_found DESC);

CREATE INDEX IF NOT EXISTS idx_jobs_approved_role_salary
  ON jobs(approval_status, role_slug, estimated_monthly_idr, date_found DESC);

CREATE INDEX IF NOT EXISTS idx_jobs_approved_role_exp
  ON jobs(approval_status, role_slug, exp_min_years, seniority, date_found DESC);

CREATE TABLE IF NOT EXISTS source_candidates (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  submitted_job_id TEXT,
  submitted_url TEXT NOT NULL,
  detected_adapter TEXT NOT NULL,
  detected_slug TEXT NOT NULL,
  display_name TEXT NOT NULL,
  config_json TEXT NOT NULL DEFAULT '{}',
  probe_job_count INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'approved', 'rejected')),
  submitted_by_discord_id TEXT NOT NULL,
  guild_id TEXT NOT NULL,
  reviewed_by_discord_id TEXT,
  reviewed_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);

CREATE TABLE IF NOT EXISTS seen_fingerprints (
  hash_key TEXT PRIMARY KEY,
  role_slug TEXT NOT NULL,
  first_seen_date TEXT NOT NULL,
  last_seen_date TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_seen_fingerprints_last_seen
  ON seen_fingerprints(last_seen_date);

CREATE TABLE IF NOT EXISTS daily_runs (
  run_date TEXT NOT NULL,
  run_mode TEXT NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  total_new_jobs INTEGER NOT NULL DEFAULT 0,
  announced_at TEXT,
  PRIMARY KEY(run_date, run_mode)
);

CREATE TABLE IF NOT EXISTS daily_source_logs (
  run_date TEXT NOT NULL,
  role_slug TEXT NOT NULL,
  source_name TEXT NOT NULL,
  tier INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL CHECK(status IN ('ok', 'blocked', 'timeout', 'error', 'ok_local_catchup')),
  raw_fetched INTEGER NOT NULL DEFAULT 0,
  matched_role INTEGER NOT NULL DEFAULT 0,
  dedup_skipped INTEGER NOT NULL DEFAULT 0,
  newly_added INTEGER NOT NULL DEFAULT 0,
  needs_local_catchup INTEGER NOT NULL DEFAULT 0,
  error_summary TEXT,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  PRIMARY KEY(run_date, role_slug, source_name)
);

CREATE TABLE IF NOT EXISTS guilds (
  guild_id TEXT PRIMARY KEY,
  guild_name TEXT NOT NULL,
  announce_channel_id TEXT,
  admin_channel_id TEXT,
  is_admin_guild INTEGER NOT NULL DEFAULT 0,
  is_active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);

CREATE TABLE IF NOT EXISTS user_bookmarks (
  discord_user_id TEXT NOT NULL,
  job_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'saved' CHECK(status IN ('saved', 'applied', 'interview', 'rejected')),
  notes TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  PRIMARY KEY(discord_user_id, job_id)
);

CREATE TABLE IF NOT EXISTS user_filter_state (
  discord_user_id TEXT PRIMARY KEY,
  role_slug TEXT NOT NULL,
  work_modes_json TEXT NOT NULL DEFAULT '[]',
  employment_types_json TEXT NOT NULL DEFAULT '[]',
  exp_bucket TEXT NOT NULL DEFAULT 'all',
  salary_min_idr INTEGER NOT NULL DEFAULT 0,
  salary_disclosed_only INTEGER NOT NULL DEFAULT 0,
  date_window_days INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);
