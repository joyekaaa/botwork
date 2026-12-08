export type WorkMode = "remote" | "hybrid" | "onsite" | "unknown";
export type EmploymentType = "full_time" | "contract" | "freelance" | "internship" | "unknown";
export type Seniority = "intern" | "junior" | "mid" | "senior" | "lead_plus" | "unknown";
export type IngestMode = "cloud" | "local_catchup" | "manual";
export type ApprovalStatus = "approved" | "pending" | "rejected" | "draft";
export type RoleProposalStatus = "pending" | "approved" | "rejected";
export type SourceCandidateStatus = "pending" | "approved" | "rejected";
export type SourceLogStatus = "ok" | "blocked" | "timeout" | "error" | "ok_local_catchup";
export type BookmarkStatus = "saved" | "applied" | "interview" | "rejected";
export type ExpBucket = "all" | "0-1" | "1-3" | "3-5" | "5+";

export interface Env {
  DB: D1Database;
  DISCORD_PUBLIC_KEY: string;
  DISCORD_BOT_TOKEN: string;
  DISCORD_APPLICATION_ID: string;
  OWNER_DISCORD_ID: string;
  INTERNAL_API_TOKEN: string;
  GITHUB_DISPATCH_TOKEN: string;
  GITHUB_REPO: string;
}

export interface RoleRow {
  slug: string;
  display_name: string;
  keywords_json: string;
  exclude_keywords_json: string;
  queries_json: string;
  is_active: number;
  sort_order: number;
  priority: number;
}

export interface RoleProposalRow {
  id: string;
  slug: string;
  display_name: string;
  keywords_json: string;
  queries_json: string;
  notes: string;
  status: RoleProposalStatus;
  market_check_json: string;
  submitted_by_discord_id: string;
  guild_id: string;
  reviewed_by_discord_id: string | null;
  reviewed_at: string | null;
  created_at: string;
}

export interface SourceRegistryRow {
  id: number;
  adapter: string;
  slug_or_key: string;
  display_name: string;
  tier: 1 | 2;
  config_json: string;
  is_active: number;
  added_by: string;
  created_at: string;
}

export interface JobRow {
  id: string;
  role_slug: string;
  source: string;
  company: string;
  title: string;
  location: string;
  work_mode: WorkMode;
  employment_type: EmploymentType;
  seniority: Seniority;
  exp_min_years: number | null;
  exp_max_years: number | null;
  exp_label: string;
  estimated_monthly_idr: number | null;
  salary_display: string;
  requirements_excerpt: string;
  apply_url: string;
  normalized_url: string;
  fingerprint: string;
  date_posted: string | null;
  date_found: string;
  ingest_mode: IngestMode;
  approval_status: ApprovalStatus;
  submitted_by_discord_id: string | null;
  submitted_guild_id: string | null;
  created_at: string;
}

export interface SourceCandidateRow {
  id: number;
  submitted_job_id: string | null;
  submitted_url: string;
  detected_adapter: string;
  detected_slug: string;
  display_name: string;
  config_json: string;
  probe_job_count: number;
  status: SourceCandidateStatus;
  submitted_by_discord_id: string;
  guild_id: string;
  reviewed_by_discord_id: string | null;
  reviewed_at: string | null;
  created_at: string;
}

export interface DailyRunRow {
  run_date: string;
  run_mode: string;
  started_at: string;
  finished_at: string | null;
  total_new_jobs: number;
  announced_at: string | null;
}

export interface SourceLogRow {
  run_date: string;
  role_slug: string;
  source_name: string;
  tier: number;
  status: SourceLogStatus;
  raw_fetched: number;
  matched_role: number;
  dedup_skipped: number;
  newly_added: number;
  needs_local_catchup: number;
  error_summary: string | null;
  updated_at: string;
}

export interface GuildRow {
  guild_id: string;
  guild_name: string;
  announce_channel_id: string | null;
  admin_channel_id: string | null;
  is_admin_guild: number;
  is_active: number;
  created_at: string;
}

export interface UserBookmarkRow {
  discord_user_id: string;
  job_id: string;
  status: BookmarkStatus;
  notes: string | null;
  created_at: string;
  updated_at: string;
}

export interface UserFilterState {
  discord_user_id: string;
  role_slug: string;
  work_modes_json: string;
  employment_types_json: string;
  exp_bucket: string;
  salary_min_idr: number;
  salary_disclosed_only: number;
  date_window_days: number;
  updated_at: string;
}
