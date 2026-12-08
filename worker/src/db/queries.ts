import type {
  EmploymentType,
  ExpBucket,
  JobRow,
  RoleProposalRow,
  RoleRow,
  Seniority,
  SourceLogRow,
  UserFilterState,
  WorkMode,
} from "./types";

const WIB_OFFSET_MS = 7 * 60 * 60 * 1000;
const DEFAULT_PAGE_SIZE = 5;
const MAX_PAGE_SIZE = 100;

const JOB_COLUMNS = [
  "id",
  "role_slug",
  "source",
  "company",
  "title",
  "location",
  "work_mode",
  "employment_type",
  "seniority",
  "exp_min_years",
  "exp_max_years",
  "exp_label",
  "estimated_monthly_idr",
  "salary_display",
  "requirements_excerpt",
  "apply_url",
  "normalized_url",
  "fingerprint",
  "date_posted",
  "date_found",
  "ingest_mode",
  "approval_status",
  "submitted_by_discord_id",
  "submitted_guild_id",
  "created_at",
] as const;

const JOB_SELECT_SQL = JOB_COLUMNS.join(", ");
const JOINED_JOB_SELECT_SQL = JOB_COLUMNS.map((c) => `j.${c}`).join(", ");

const USER_FILTER_COLUMNS =
  "discord_user_id, role_slug, work_modes_json, employment_types_json, exp_bucket, salary_min_idr, salary_disclosed_only, date_window_days, updated_at";

const VALID_WORK_MODES: ReadonlySet<WorkMode> = new Set([
  "remote",
  "hybrid",
  "onsite",
  "unknown",
]);

const VALID_EMPLOYMENT_TYPES: ReadonlySet<EmploymentType> = new Set([
  "full_time",
  "contract",
  "freelance",
  "internship",
  "unknown",
]);

interface ExpBucketRule {
  min: number;
  max: number;
  fallbackSeniorities: readonly [Seniority, Seniority, Seniority];
}

const EXP_BUCKET_RULES: Record<Exclude<ExpBucket, "all">, ExpBucketRule> = {
  "0-1": { min: 0, max: 1, fallbackSeniorities: ["intern", "junior", "unknown"] },
  "1-3": { min: 1, max: 3, fallbackSeniorities: ["junior", "mid", "unknown"] },
  "3-5": { min: 3, max: 5, fallbackSeniorities: ["mid", "senior", "unknown"] },
  "5+": { min: 5, max: 99, fallbackSeniorities: ["senior", "lead_plus", "unknown"] },
};

function nowUtcIso(): string {
  return new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
}

function parseIsoDateUtc(isoDate: string): Date {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(isoDate)) {
    throw new Error(`Invalid ISO date (expected YYYY-MM-DD): ${isoDate}`);
  }
  const [year, month, day] = isoDate.split("-").map(Number);
  const dt = new Date(Date.UTC(year, month - 1, day));
  if (
    dt.getUTCFullYear() !== year ||
    dt.getUTCMonth() !== month - 1 ||
    dt.getUTCDate() !== day
  ) {
    throw new Error(`Invalid calendar date: ${isoDate}`);
  }
  return dt;
}

function formatValidatedIsoDate(isoDate: string): string {
  return parseIsoDateUtc(isoDate).toISOString().slice(0, 10);
}

/** Return current calendar date (YYYY-MM-DD) in Asia/Jakarta (UTC+7). */
export function todayWibIso(now: Date = new Date()): string {
  return new Date(now.getTime() + WIB_OFFSET_MS).toISOString().slice(0, 10);
}

/** Subtract whole calendar days from an ISO date string (YYYY-MM-DD). */
export function subtractDaysIso(isoDate: string, days: number): string {
  const dt = parseIsoDateUtc(isoDate);
  dt.setUTCDate(dt.getUTCDate() - days);
  return dt.toISOString().slice(0, 10);
}

function normalizePagination(page: number, pageSize: number): { limit: number; offset: number } {
  const safePage = Number.isFinite(page) ? Math.max(1, Math.floor(page)) : 1;
  const limit = Number.isFinite(pageSize)
    ? Math.max(1, Math.min(MAX_PAGE_SIZE, Math.floor(pageSize)))
    : DEFAULT_PAGE_SIZE;
  return { limit, offset: (safePage - 1) * limit };
}

function parseCategoryFilter(
  rawJson: string,
  allowed: ReadonlySet<string>,
): { values: string[]; invalidOnly: boolean } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return { values: [], invalidOnly: false };
  }
  if (!Array.isArray(parsed) || parsed.length === 0) {
    return { values: [], invalidOnly: false };
  }
  const values = [
    ...new Set(parsed.filter((item): item is string => typeof item === "string" && allowed.has(item))),
  ];
  return { values, invalidOnly: values.length === 0 };
}

function appendInFilter(
  conditions: string[],
  params: unknown[],
  column: "work_mode" | "employment_type",
  rawJson: string,
  allowed: ReadonlySet<string>,
): boolean {
  const { values, invalidOnly } = parseCategoryFilter(rawJson, allowed);
  if (invalidOnly) {
    return false;
  }
  if (values.length > 0) {
    const placeholders = values.map(() => "?").join(", ");
    conditions.push(`${column} IN (${placeholders})`);
    params.push(...values);
  }
  return true;
}

const ROLE_COLUMNS =
  "slug, display_name, keywords_json, exclude_keywords_json, queries_json, is_active, sort_order, priority";

/** List active roles ordered for UI select menus. */
export async function getActiveRoles(db: D1Database): Promise<RoleRow[]> {
  const res = await db
    .prepare(
      `SELECT ${ROLE_COLUMNS}
       FROM roles
       WHERE is_active = 1
       ORDER BY sort_order ASC, slug ASC`,
    )
    .all<RoleRow>();
  return res.results;
}

/** List all roles (active and inactive) ordered by priority, sort_order, slug. */
export async function getAllRoles(db: D1Database): Promise<RoleRow[]> {
  const res = await db
    .prepare(
      `SELECT ${ROLE_COLUMNS}
       FROM roles
       ORDER BY priority ASC, sort_order ASC, slug ASC`,
    )
    .all<RoleRow>();
  return res.results;
}

/** List pending role proposals newest first. */
export async function getPendingRoleProposals(
  db: D1Database,
  limit = 100,
): Promise<RoleProposalRow[]> {
  const safeLimit = Math.max(1, Math.min(MAX_PAGE_SIZE, Math.floor(limit)));
  const res = await db
    .prepare(
      `SELECT id, slug, display_name, keywords_json, queries_json, notes, status,
              market_check_json, submitted_by_discord_id, guild_id,
              reviewed_by_discord_id, reviewed_at, created_at
       FROM role_proposals
       WHERE status = 'pending'
       ORDER BY created_at DESC, id ASC
       LIMIT ?`,
    )
    .bind(safeLimit)
    .all<RoleProposalRow>();
  return res.results;
}

/** Count how many pending role proposals a user currently has. */
export async function countUserPendingRoleProposals(
  db: D1Database,
  userId: string,
): Promise<number> {
  const cnt = await db
    .prepare("SELECT COUNT(*) AS cnt FROM role_proposals WHERE submitted_by_discord_id = ? AND status = 'pending'")
    .bind(userId)
    .first<number>("cnt");
  return Number(cnt ?? 0);
}

/** Atomically approve a pending role proposal and activate it in `roles`. */
export async function approveRoleProposalById(
  db: D1Database,
  proposalId: string,
  reviewerId: string,
  defaultPriority = 55,
): Promise<
  | { outcome: "not_found" }
  | { outcome: "already_reviewed"; proposal: RoleProposalRow }
  | { outcome: "slug_exists"; proposal: RoleProposalRow }
  | { outcome: "approved"; proposal: RoleProposalRow }
> {
  const proposal = await db
    .prepare("SELECT * FROM role_proposals WHERE id = ? LIMIT 1")
    .bind(proposalId)
    .first<RoleProposalRow>();
  if (!proposal) {
    return { outcome: "not_found" };
  }
  if (proposal.status !== "pending") {
    return { outcome: "already_reviewed", proposal };
  }

  const existingRole = await db
    .prepare("SELECT 1 AS found FROM roles WHERE slug = ? LIMIT 1")
    .bind(proposal.slug)
    .first<{ found: number }>();
  if (existingRole) {
    return { outcome: "slug_exists", proposal };
  }

  const now = nowUtcIso();
  try {
    const [insertRes, updateRes] = await db.batch([
      db
        .prepare(
          `INSERT INTO roles (
             slug, display_name, keywords_json, exclude_keywords_json, queries_json,
             is_active, sort_order, priority
           )
           SELECT rp.slug, rp.display_name, rp.keywords_json, '[]', rp.queries_json,
                  1, COALESCE((SELECT MAX(sort_order) FROM roles), 0) + 1, ?
           FROM role_proposals rp
           WHERE rp.id = ? AND rp.status = 'pending'`,
        )
        .bind(defaultPriority, proposalId),
      db
        .prepare(
          `UPDATE role_proposals
           SET status = 'approved', reviewed_by_discord_id = ?, reviewed_at = ?
           WHERE id = ? AND status = 'pending'`,
        )
        .bind(reviewerId, now, proposalId),
    ]);

    if ((updateRes?.meta.changes ?? 0) === 0 || (insertRes?.meta.changes ?? 0) === 0) {
      const fresh = await db
        .prepare("SELECT * FROM role_proposals WHERE id = ? LIMIT 1")
        .bind(proposalId)
        .first<RoleProposalRow>();
      return { outcome: "already_reviewed", proposal: fresh ?? proposal };
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/UNIQUE/i.test(msg)) {
      return { outcome: "slug_exists", proposal };
    }
    throw err;
  }

  return {
    outcome: "approved",
    proposal: {
      ...proposal,
      status: "approved",
      reviewed_by_discord_id: reviewerId,
      reviewed_at: now,
    },
  };
}

/** Reject a pending role proposal idempotently. */
export async function rejectRoleProposalById(
  db: D1Database,
  proposalId: string,
  reviewerId: string,
): Promise<
  | { outcome: "not_found" }
  | { outcome: "already_reviewed"; proposal: RoleProposalRow }
  | { outcome: "rejected"; proposal: RoleProposalRow }
> {
  const now = nowUtcIso();
  const res = await db
    .prepare(
      `UPDATE role_proposals
       SET status = 'rejected', reviewed_by_discord_id = ?, reviewed_at = ?
       WHERE id = ? AND status = 'pending'`,
    )
    .bind(reviewerId, now, proposalId)
    .run();

  const row = await db
    .prepare("SELECT * FROM role_proposals WHERE id = ? LIMIT 1")
    .bind(proposalId)
    .first<RoleProposalRow>();
  if (!row) {
    return { outcome: "not_found" };
  }
  if ((res.meta.changes ?? 0) === 0) {
    return { outcome: "already_reviewed", proposal: row };
  }
  return { outcome: "rejected", proposal: row };
}

/** Update numeric priority of an existing role. */
export async function updateRolePriority(
  db: D1Database,
  slug: string,
  priority: number,
): Promise<boolean> {
  const res = await db
    .prepare("UPDATE roles SET priority = ? WHERE slug = ?")
    .bind(Math.floor(priority), slug)
    .run();
  return (res.meta.changes ?? 0) > 0;
}

/** Toggle a role's is_active flag while guarding the 25-option Discord select menu limit. */
export async function toggleRoleActive(
  db: D1Database,
  slug: string,
): Promise<
  | { outcome: "not_found" }
  | { outcome: "limit_reached" }
  | { outcome: "updated"; role: RoleRow }
> {
  const existing = await db
    .prepare(`SELECT ${ROLE_COLUMNS} FROM roles WHERE slug = ? LIMIT 1`)
    .bind(slug)
    .first<RoleRow>();
  if (!existing) {
    return { outcome: "not_found" };
  }

  const nextActive = existing.is_active === 1 ? 0 : 1;
  if (nextActive === 1) {
    const activeCount = await db
      .prepare("SELECT COUNT(*) AS cnt FROM roles WHERE is_active = 1")
      .first<number>("cnt");
    if (Number(activeCount ?? 0) >= 25) {
      return { outcome: "limit_reached" };
    }
  }

  await db
    .prepare("UPDATE roles SET is_active = ? WHERE slug = ?")
    .bind(nextActive, slug)
    .run();

  return {
    outcome: "updated",
    role: { ...existing, is_active: nextActive },
  };
}

/** Fetch a user's persisted filter state or initialize defaults for `defaultRoleSlug`. */
export async function getOrInitFilterState(
  db: D1Database,
  userId: string,
  defaultRoleSlug: string,
): Promise<UserFilterState> {
  const selectStmt = db
    .prepare(`SELECT ${USER_FILTER_COLUMNS} FROM user_filter_state WHERE discord_user_id = ?`)
    .bind(userId);

  const existing = await selectStmt.first<UserFilterState>();
  if (existing) {
    return existing;
  }

  await db
    .prepare(
      `INSERT OR IGNORE INTO user_filter_state (
         discord_user_id, role_slug, work_modes_json, employment_types_json,
         exp_bucket, salary_min_idr, salary_disclosed_only, date_window_days, updated_at
       ) VALUES (?, ?, '[]', '[]', 'all', 0, 0, 0, ?)`,
    )
    .bind(userId, defaultRoleSlug, nowUtcIso())
    .run();

  const initialized = await selectStmt.first<UserFilterState>();
  if (!initialized) {
    throw new Error(`Failed to initialize filter state for user ${userId}`);
  }
  return initialized;
}

/** Persist a user's filter state via upsert. */
export async function saveFilterState(db: D1Database, state: UserFilterState): Promise<void> {
  const updatedAt = state.updated_at || nowUtcIso();
  await db
    .prepare(
      `INSERT INTO user_filter_state (
         discord_user_id, role_slug, work_modes_json, employment_types_json,
         exp_bucket, salary_min_idr, salary_disclosed_only, date_window_days, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(discord_user_id) DO UPDATE SET
         role_slug = excluded.role_slug,
         work_modes_json = excluded.work_modes_json,
         employment_types_json = excluded.employment_types_json,
         exp_bucket = excluded.exp_bucket,
         salary_min_idr = excluded.salary_min_idr,
         salary_disclosed_only = excluded.salary_disclosed_only,
         date_window_days = excluded.date_window_days,
         updated_at = excluded.updated_at`,
    )
    .bind(
      state.discord_user_id,
      state.role_slug,
      state.work_modes_json,
      state.employment_types_json,
      state.exp_bucket,
      state.salary_min_idr,
      state.salary_disclosed_only,
      state.date_window_days,
      updatedAt,
    )
    .run();
}

/** Return the most recent batch run_date from daily_runs, or null if empty. */
export async function getLatestRunDate(db: D1Database): Promise<string | null> {
  return db.prepare("SELECT MAX(run_date) AS max_date FROM daily_runs").first<string>("max_date");
}

/**
 * Query approved jobs matching inclusive filters, anchoring `date_window_days === 0`
 * (`Batch Terakhir`) to `MAX(run_date)` in `daily_runs` (or latest approved job date).
 */
export async function queryFilteredJobs(
  db: D1Database,
  filter: UserFilterState,
  page: number,
  pageSize: number = DEFAULT_PAGE_SIZE,
  nowIso?: string,
): Promise<{ jobs: JobRow[]; total: number; effectiveDate: string | null }> {
  const conditions: string[] = ["approval_status = 'approved'", "role_slug = ?"];
  const params: unknown[] = [filter.role_slug];

  const dateWindowDays = Number.isFinite(filter.date_window_days)
    ? Math.floor(filter.date_window_days)
    : 0;

  let effectiveDate: string | null;
  if (dateWindowDays <= 0) {
    effectiveDate = await getLatestRunDate(db);
    if (effectiveDate === null) {
      effectiveDate = await db
        .prepare(
          "SELECT MAX(date_found) AS max_date FROM jobs WHERE approval_status = 'approved' AND role_slug = ?",
        )
        .bind(filter.role_slug)
        .first<string>("max_date");
    }
    if (effectiveDate === null) {
      return { jobs: [], total: 0, effectiveDate: null };
    }
    conditions.push("date_found = ?");
    params.push(effectiveDate);
  } else {
    const anchorDate = nowIso !== undefined ? formatValidatedIsoDate(nowIso) : todayWibIso();
    effectiveDate = anchorDate;
    conditions.push("date_found >= ?");
    params.push(subtractDaysIso(anchorDate, dateWindowDays));
  }

  if (!appendInFilter(conditions, params, "work_mode", filter.work_modes_json, VALID_WORK_MODES)) {
    return { jobs: [], total: 0, effectiveDate };
  }
  if (
    !appendInFilter(
      conditions,
      params,
      "employment_type",
      filter.employment_types_json,
      VALID_EMPLOYMENT_TYPES,
    )
  ) {
    return { jobs: [], total: 0, effectiveDate };
  }

  if (filter.salary_disclosed_only === 1) {
    conditions.push("estimated_monthly_idr IS NOT NULL");
  }
  if (Number.isFinite(filter.salary_min_idr) && filter.salary_min_idr > 0) {
    conditions.push("(estimated_monthly_idr IS NULL OR estimated_monthly_idr >= ?)");
    params.push(Math.floor(filter.salary_min_idr));
  }

  if (filter.exp_bucket !== "all" && Object.hasOwn(EXP_BUCKET_RULES, filter.exp_bucket)) {
    const rule = EXP_BUCKET_RULES[filter.exp_bucket as Exclude<ExpBucket, "all">];
    conditions.push(
      `((exp_min_years IS NOT NULL AND exp_min_years <= ? AND COALESCE(exp_max_years, exp_min_years) >= ?)
        OR (exp_min_years IS NULL AND seniority IN (?, ?, ?)))`,
    );
    params.push(rule.max, rule.min, ...rule.fallbackSeniorities);
  }

  const whereClause = conditions.join(" AND ");
  const { limit, offset } = normalizePagination(page, pageSize);

  const [countRes, rowsRes] = await db.batch([
    db.prepare(`SELECT COUNT(*) AS total FROM jobs WHERE ${whereClause}`).bind(...params),
    db
      .prepare(
        `SELECT ${JOB_SELECT_SQL}
         FROM jobs
         WHERE ${whereClause}
         ORDER BY date_found DESC, created_at DESC
         LIMIT ? OFFSET ?`,
      )
      .bind(...params, limit, offset),
  ]);

  const totalRow = (countRes.results[0] as { total?: number } | undefined)?.total ?? 0;
  return {
    jobs: rowsRes.results as unknown as JobRow[],
    total: Number(totalRow),
    effectiveDate,
  };
}

/** Fetch per-source audit logs for a role on a given run_date. */
export async function getSourceLogsForRole(
  db: D1Database,
  roleSlug: string,
  runDate: string,
): Promise<SourceLogRow[]> {
  const res = await db
    .prepare(
      `SELECT run_date, role_slug, source_name, tier, status, raw_fetched, matched_role,
              dedup_skipped, newly_added, needs_local_catchup, error_summary, updated_at
       FROM daily_source_logs
       WHERE role_slug = ? AND run_date = ?
       ORDER BY tier ASC, newly_added DESC, source_name ASC`,
    )
    .bind(roleSlug, runDate)
    .all<SourceLogRow>();
  return res.results;
}

/** Toggle a bookmark for (userId, jobId). Returns true if now saved, false if removed. */
export async function toggleBookmark(
  db: D1Database,
  userId: string,
  jobId: string,
): Promise<boolean> {
  const deleted = await db
    .prepare("DELETE FROM user_bookmarks WHERE discord_user_id = ? AND job_id = ?")
    .bind(userId, jobId)
    .run();

  if ((deleted.meta.changes ?? 0) > 0) {
    return false;
  }

  const now = nowUtcIso();
  await db
    .prepare(
      `INSERT OR IGNORE INTO user_bookmarks (discord_user_id, job_id, status, created_at, updated_at)
       VALUES (?, ?, 'saved', ?, ?)`,
    )
    .bind(userId, jobId, now, now)
    .run();
  return true;
}

/** List paginated approved jobs bookmarked by a user, newest bookmark first. */
export async function getUserBookmarks(
  db: D1Database,
  userId: string,
  page: number,
  pageSize: number = DEFAULT_PAGE_SIZE,
): Promise<{ jobs: JobRow[]; total: number }> {
  const { limit, offset } = normalizePagination(page, pageSize);

  const [countRes, rowsRes] = await db.batch([
    db
      .prepare(
        `SELECT COUNT(*) AS total
         FROM user_bookmarks b
         INNER JOIN jobs j ON j.id = b.job_id
         WHERE b.discord_user_id = ? AND j.approval_status = 'approved'`,
      )
      .bind(userId),
    db
      .prepare(
        `SELECT ${JOINED_JOB_SELECT_SQL}
         FROM user_bookmarks b
         INNER JOIN jobs j ON j.id = b.job_id
         WHERE b.discord_user_id = ? AND j.approval_status = 'approved'
         ORDER BY b.created_at DESC, j.date_found DESC, j.id ASC
         LIMIT ? OFFSET ?`,
      )
      .bind(userId, limit, offset),
  ]);

  const totalRow = (countRes.results[0] as { total?: number } | undefined)?.total ?? 0;
  return {
    jobs: rowsRes.results as unknown as JobRow[],
    total: Number(totalRow),
  };
}

/**
 * Prune expired records atomically:
 * - jobs > 60 days old not referenced in user_bookmarks
 * - daily_source_logs > 90 days old
 * - seen_fingerprints > 180 days since last_seen_date (prevents re-ingest of pruned jobs)
 */
export async function pruneExpiredData(
  db: D1Database,
  todayIso: string,
): Promise<{ deletedJobs: number; deletedLogs: number; deletedFingerprints: number }> {
  const anchor = formatValidatedIsoDate(todayIso);
  const jobsCutoff = subtractDaysIso(anchor, 60);
  const logsCutoff = subtractDaysIso(anchor, 90);
  const fingerprintsCutoff = subtractDaysIso(anchor, 180);

  const [jobsRes, logsRes, fpsRes] = await db.batch([
    db
      .prepare(
        `DELETE FROM jobs
         WHERE date_found < ?
           AND id NOT IN (SELECT job_id FROM user_bookmarks)`,
      )
      .bind(jobsCutoff),
    db.prepare("DELETE FROM daily_source_logs WHERE run_date < ?").bind(logsCutoff),
    db.prepare("DELETE FROM seen_fingerprints WHERE last_seen_date < ?").bind(fingerprintsCutoff),
  ]);

  return {
    deletedJobs: jobsRes.meta.changes ?? 0,
    deletedLogs: logsRes.meta.changes ?? 0,
    deletedFingerprints: fpsRes.meta.changes ?? 0,
  };
}
