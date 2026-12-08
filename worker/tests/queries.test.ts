import { describe, expect, it } from "vitest";
import { createTestD1 } from "./helpers/d1-sqlite";
import {
  approveRoleProposalById,
  countUserPendingRoleProposals,
  getActiveRoles,
  getAllRoles,
  getLatestRunDate,
  getOrInitFilterState,
  getPendingRoleProposals,
  getSourceLogsForRole,
  getUserBookmarks,
  pruneExpiredData,
  queryFilteredJobs,
  rejectRoleProposalById,
  saveFilterState,
  toggleBookmark,
  toggleRoleActive,
  todayWibIso,
  updateRolePriority,
} from "../src/db/queries";
import type {
  ApprovalStatus,
  EmploymentType,
  Seniority,
  UserFilterState,
  WorkMode,
} from "../src/db/types";

interface SeedJobInput {
  id: string;
  role_slug?: string;
  source?: string;
  company?: string;
  title?: string;
  location?: string;
  work_mode?: WorkMode;
  employment_type?: EmploymentType;
  seniority?: Seniority;
  exp_min_years?: number | null;
  exp_max_years?: number | null;
  exp_label?: string;
  estimated_monthly_idr?: number | null;
  salary_display?: string;
  date_posted?: string | null;
  date_found?: string;
  approval_status?: ApprovalStatus;
  created_at?: string;
}

async function seedRole(
  db: D1Database,
  slug: string,
  displayName: string,
  isActive = 1,
  sortOrder = 0,
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO roles (slug, display_name, keywords_json, exclude_keywords_json, queries_json, is_active, sort_order)
       VALUES (?, ?, '[]', '[]', '[]', ?, ?)`,
    )
    .bind(slug, displayName, isActive, sortOrder)
    .run();
}

async function seedJob(db: D1Database, input: SeedJobInput): Promise<void> {
  const roleSlug = input.role_slug ?? "ui-ux-design";
  await db
    .prepare(
      `INSERT INTO jobs (
         id, role_slug, source, company, title, location,
         work_mode, employment_type, seniority,
         exp_min_years, exp_max_years, exp_label,
         estimated_monthly_idr, salary_display, requirements_excerpt,
         apply_url, normalized_url, fingerprint,
         date_posted, date_found, ingest_mode, approval_status, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      input.id,
      roleSlug,
      input.source ?? "greenhouse",
      input.company ?? `Co-${input.id}`,
      input.title ?? `Title-${input.id}`,
      input.location ?? "Jakarta, Indonesia",
      input.work_mode ?? "remote",
      input.employment_type ?? "full_time",
      input.seniority ?? "unknown",
      input.exp_min_years ?? null,
      input.exp_max_years ?? null,
      input.exp_label ?? "Tidak dicantumkan",
      input.estimated_monthly_idr ?? null,
      input.salary_display ?? "Undisclosed",
      "Figma, design systems",
      `https://example.com/jobs/${input.id}`,
      `https://example.com/jobs/${input.id}`,
      `fp::${input.id}`,
      input.date_posted ?? input.date_found ?? "2026-12-04",
      input.date_found ?? "2026-12-04",
      "cloud",
      input.approval_status ?? "approved",
      input.created_at ?? "2026-12-04T02:00:00Z",
    )
    .run();
}

async function seedDailyRun(db: D1Database, runDate: string, runMode = "cloud"): Promise<void> {
  await db
    .prepare(
      `INSERT INTO daily_runs (run_date, run_mode, started_at, finished_at, total_new_jobs)
       VALUES (?, ?, ?, ?, 10)`,
    )
    .bind(runDate, runMode, `${runDate}T02:00:00Z`, `${runDate}T02:05:00Z`)
    .run();
}

function makeFilter(overrides: Partial<UserFilterState> = {}): UserFilterState {
  return {
    discord_user_id: "user-1",
    role_slug: "ui-ux-design",
    work_modes_json: "[]",
    employment_types_json: "[]",
    exp_bucket: "all",
    salary_min_idr: 0,
    salary_disclosed_only: 0,
    date_window_days: 0,
    updated_at: "2026-12-04T02:00:00Z",
    ...overrides,
  };
}

describe("D1 Query Engine (queries.ts)", () => {
  it("test_only_approved_jobs_returned", async () => {
    const db = createTestD1();
    await seedRole(db, "ui-ux-design", "UI/UX & Product Design");
    await seedDailyRun(db, "2026-12-04");

    await seedJob(db, { id: "job-approved", approval_status: "approved", date_found: "2026-12-04" });
    await seedJob(db, { id: "job-pending", approval_status: "pending", date_found: "2026-12-04" });
    await seedJob(db, { id: "job-rejected", approval_status: "rejected", date_found: "2026-12-04" });
    await seedJob(db, { id: "job-draft", approval_status: "draft", date_found: "2026-12-04" });

    const res = await queryFilteredJobs(db, makeFilter(), 1, 5);
    expect(res.total).toBe(1);
    expect(res.jobs.map((j) => j.id)).toEqual(["job-approved"]);
  });

  it("test_weekend_batch_terakhir_anchors_to_latest_daily_run", async () => {
    const db = createTestD1();
    await seedRole(db, "ui-ux-design", "UI/UX & Product Design");
    await seedDailyRun(db, "2026-12-03"); // Thursday
    await seedDailyRun(db, "2026-12-04"); // Friday

    await seedJob(db, { id: "job-thu", date_found: "2026-12-03" });
    await seedJob(db, { id: "job-fri-1", date_found: "2026-12-04" });
    await seedJob(db, { id: "job-fri-2", date_found: "2026-12-04" });

    expect(await getLatestRunDate(db)).toBe("2026-12-04");

    // Sunday query with date_window_days = 0 must anchor to Friday's batch, not return 0 jobs
    const sundayRes = await queryFilteredJobs(
      db,
      makeFilter({ date_window_days: 0 }),
      1,
      5,
      "2026-12-06",
    );
    expect(sundayRes.effectiveDate).toBe("2026-12-04");
    expect(sundayRes.total).toBe(2);
    expect(sundayRes.jobs.map((j) => j.id).sort()).toEqual(["job-fri-1", "job-fri-2"]);

    // Monday 08:30 WIB before new daily_runs row is inserted still shows Friday's batch
    const mondayEarlyRes = await queryFilteredJobs(
      db,
      makeFilter({ date_window_days: 0 }),
      1,
      5,
      "2026-12-07",
    );
    expect(mondayEarlyRes.effectiveDate).toBe("2026-12-04");
    expect(mondayEarlyRes.total).toBe(2);
  });

  it("falls back to MAX(date_found) from approved jobs when daily_runs is empty", async () => {
    const db = createTestD1();
    await seedRole(db, "ui-ux-design", "UI/UX & Product Design");

    const emptyRes = await queryFilteredJobs(db, makeFilter({ date_window_days: 0 }), 1, 5);
    expect(emptyRes).toEqual({ jobs: [], total: 0, effectiveDate: null });

    await seedJob(db, { id: "job-old", date_found: "2026-12-01" });
    await seedJob(db, { id: "job-latest", date_found: "2026-12-04" });
    await seedJob(db, {
      id: "job-newer-pending",
      date_found: "2026-12-05",
      approval_status: "pending",
    });

    const fallbackRes = await queryFilteredJobs(db, makeFilter({ date_window_days: 0 }), 1, 5);
    expect(fallbackRes.effectiveDate).toBe("2026-12-04");
    expect(fallbackRes.total).toBe(1);
    expect(fallbackRes.jobs.map((j) => j.id)).toEqual(["job-latest"]);
  });

  it("supports 7-day and 30-day date windows anchored to injected WIB date", async () => {
    const db = createTestD1();
    await seedRole(db, "ui-ux-design", "UI/UX & Product Design");

    await seedJob(db, { id: "j-today", date_found: "2026-12-06" });
    await seedJob(db, { id: "j-7d-edge", date_found: "2026-11-29" });
    await seedJob(db, { id: "j-8d-old", date_found: "2026-11-28" });
    await seedJob(db, { id: "j-30d-edge", date_found: "2026-11-06" });
    await seedJob(db, { id: "j-31d-old", date_found: "2026-11-05" });

    const res7 = await queryFilteredJobs(
      db,
      makeFilter({ date_window_days: 7 }),
      1,
      10,
      "2026-12-06",
    );
    expect(res7.total).toBe(2);
    expect(res7.jobs.map((j) => j.id).sort()).toEqual(["j-7d-edge", "j-today"]);

    const res30 = await queryFilteredJobs(
      db,
      makeFilter({ date_window_days: 30 }),
      1,
      10,
      "2026-12-06",
    );
    expect(res30.total).toBe(4);
    expect(res30.jobs.map((j) => j.id).sort()).toEqual([
      "j-30d-edge",
      "j-7d-edge",
      "j-8d-old",
      "j-today",
    ]);
  });

  it("test_multi_select_work_mode_and_employment_type_logic", async () => {
    const db = createTestD1();
    await seedRole(db, "ui-ux-design", "UI/UX & Product Design");
    await seedDailyRun(db, "2026-12-04");

    await seedJob(db, { id: "j-remote-ft", work_mode: "remote", employment_type: "full_time" });
    await seedJob(db, { id: "j-hybrid-ft", work_mode: "hybrid", employment_type: "full_time" });
    await seedJob(db, { id: "j-onsite-ft", work_mode: "onsite", employment_type: "full_time" });
    await seedJob(db, { id: "j-remote-ct", work_mode: "remote", employment_type: "contract" });
    await seedJob(db, { id: "j-hybrid-in", work_mode: "hybrid", employment_type: "internship" });

    // OR within work_mode (remote OR hybrid), AND across employment_type (full_time)
    const combinedRes = await queryFilteredJobs(
      db,
      makeFilter({
        work_modes_json: JSON.stringify(["remote", "hybrid"]),
        employment_types_json: JSON.stringify(["full_time"]),
      }),
      1,
      10,
    );
    expect(combinedRes.total).toBe(2);
    expect(combinedRes.jobs.map((j) => j.id).sort()).toEqual(["j-hybrid-ft", "j-remote-ft"]);

    // Empty work_modes = no work_mode constraint
    const contractOnlyRes = await queryFilteredJobs(
      db,
      makeFilter({
        work_modes_json: "[]",
        employment_types_json: JSON.stringify(["contract"]),
      }),
      1,
      10,
    );
    expect(contractOnlyRes.total).toBe(1);
    expect(contractOnlyRes.jobs.map((j) => j.id)).toEqual(["j-remote-ct"]);

    // Untrusted/invalid filter values must be bound/rejected safely without SQL injection
    const injectionRes = await queryFilteredJobs(
      db,
      makeFilter({
        work_modes_json: JSON.stringify(["remote' OR '1'='1"]),
      }),
      1,
      10,
    );
    expect(injectionRes.total).toBe(0);
    expect(injectionRes.jobs).toEqual([]);
  });

  it("test_inclusive_salary_filter_keeps_undisclosed_and_strict_disclosed_only", async () => {
    const db = createTestD1();
    await seedRole(db, "ui-ux-design", "UI/UX & Product Design");
    await seedDailyRun(db, "2026-12-04");

    await seedJob(db, { id: "j-null", estimated_monthly_idr: null });
    await seedJob(db, { id: "j-8m", estimated_monthly_idr: 8_000_000 });
    await seedJob(db, { id: "j-10m", estimated_monthly_idr: 10_000_000 });
    await seedJob(db, { id: "j-12m", estimated_monthly_idr: 12_000_000 });

    // salary_min_idr = 10M keeps NULL (undisclosed) and >= 10M, drops 8M
    const inclusiveRes = await queryFilteredJobs(
      db,
      makeFilter({ salary_min_idr: 10_000_000, salary_disclosed_only: 0 }),
      1,
      10,
    );
    expect(inclusiveRes.total).toBe(3);
    expect(inclusiveRes.jobs.map((j) => j.id).sort()).toEqual(["j-10m", "j-12m", "j-null"]);

    // salary_disclosed_only = 1 excludes NULL
    const disclosedOnlyRes = await queryFilteredJobs(
      db,
      makeFilter({ salary_min_idr: 0, salary_disclosed_only: 1 }),
      1,
      10,
    );
    expect(disclosedOnlyRes.total).toBe(3);
    expect(disclosedOnlyRes.jobs.map((j) => j.id).sort()).toEqual(["j-10m", "j-12m", "j-8m"]);

    // Combined: excludes both NULL and < 10M
    const strictMinRes = await queryFilteredJobs(
      db,
      makeFilter({ salary_min_idr: 10_000_000, salary_disclosed_only: 1 }),
      1,
      10,
    );
    expect(strictMinRes.total).toBe(2);
    expect(strictMinRes.jobs.map((j) => j.id).sort()).toEqual(["j-10m", "j-12m"]);
  });

  it("test_inclusive_experience_range_overlap_and_seniority_fallback", async () => {
    const db = createTestD1();
    await seedRole(db, "ui-ux-design", "UI/UX & Product Design");
    await seedDailyRun(db, "2026-12-04");

    await seedJob(db, {
      id: "j-exp-2-5-senior",
      exp_min_years: 2,
      exp_max_years: 5,
      seniority: "senior",
    });
    await seedJob(db, {
      id: "j-exp-2-null",
      exp_min_years: 2,
      exp_max_years: null,
      seniority: "unknown",
    });
    await seedJob(db, {
      id: "j-exp-4-6",
      exp_min_years: 4,
      exp_max_years: 6,
      seniority: "senior",
    });
    await seedJob(db, {
      id: "j-exp-0-1",
      exp_min_years: 0,
      exp_max_years: 1,
      seniority: "junior",
    });
    await seedJob(db, { id: "j-null-intern", exp_min_years: null, seniority: "intern" });
    await seedJob(db, { id: "j-null-junior", exp_min_years: null, seniority: "junior" });
    await seedJob(db, { id: "j-null-mid", exp_min_years: null, seniority: "mid" });
    await seedJob(db, { id: "j-null-senior", exp_min_years: null, seniority: "senior" });
    await seedJob(db, { id: "j-null-lead", exp_min_years: null, seniority: "lead_plus" });
    await seedJob(db, { id: "j-null-unknown", exp_min_years: null, seniority: "unknown" });

    // Bucket 1-3: overlaps [2,5], [2,2], [0,1]; fallback allows junior, mid, unknown
    const bucket13 = await queryFilteredJobs(db, makeFilter({ exp_bucket: "1-3" }), 1, 20);
    expect(bucket13.jobs.map((j) => j.id).sort()).toEqual([
      "j-exp-0-1",
      "j-exp-2-5-senior",
      "j-exp-2-null",
      "j-null-junior",
      "j-null-mid",
      "j-null-unknown",
    ]);

    // Bucket 0-1: overlaps [0,1]; fallback allows intern, junior, unknown (excludes senior/mid/lead_plus)
    const bucket01 = await queryFilteredJobs(db, makeFilter({ exp_bucket: "0-1" }), 1, 20);
    expect(bucket01.jobs.map((j) => j.id).sort()).toEqual([
      "j-exp-0-1",
      "j-null-intern",
      "j-null-junior",
      "j-null-unknown",
    ]);

    // Bucket 3-5: overlaps [2,5] and [4,6]; fallback allows mid, senior, unknown
    const bucket35 = await queryFilteredJobs(db, makeFilter({ exp_bucket: "3-5" }), 1, 20);
    expect(bucket35.jobs.map((j) => j.id).sort()).toEqual([
      "j-exp-2-5-senior",
      "j-exp-4-6",
      "j-null-mid",
      "j-null-senior",
      "j-null-unknown",
    ]);

    // Bucket 5+: overlaps [2,5] and [4,6]; fallback allows senior, lead_plus, unknown
    const bucket5Plus = await queryFilteredJobs(db, makeFilter({ exp_bucket: "5+" }), 1, 20);
    expect(bucket5Plus.jobs.map((j) => j.id).sort()).toEqual([
      "j-exp-2-5-senior",
      "j-exp-4-6",
      "j-null-lead",
      "j-null-senior",
      "j-null-unknown",
    ]);
  });

  it("handles active roles, filter state persistence, pagination, bookmarks, and source logs", async () => {
    const db = createTestD1();
    await seedRole(db, "business-analyst", "Business Analyst", 1, 2);
    await seedRole(db, "ui-ux-design", "UI/UX & Product Design", 1, 1);
    await seedRole(db, "inactive-role", "Archived Role", 0, 0);

    const activeRoles = await getActiveRoles(db);
    expect(activeRoles.map((r) => r.slug)).toEqual(["ui-ux-design", "business-analyst"]);
    expect(activeRoles.every((r) => typeof r.priority === "number")).toBe(true);

    // Filter state init & save
    const initialState = await getOrInitFilterState(db, "user-42", "ui-ux-design");
    expect(initialState.role_slug).toBe("ui-ux-design");
    expect(initialState.work_modes_json).toBe("[]");
    expect(initialState.date_window_days).toBe(0);

    const updatedState: UserFilterState = {
      ...initialState,
      role_slug: "business-analyst",
      work_modes_json: JSON.stringify(["remote"]),
      salary_min_idr: 15_000_000,
      date_window_days: 7,
      updated_at: "2026-12-04T03:00:00Z",
    };
    await saveFilterState(db, updatedState);
    const reloadedState = await getOrInitFilterState(db, "user-42", "ui-ux-design");
    expect(reloadedState).toEqual(updatedState);

    // Pagination (7 jobs, pageSize = 5)
    await seedDailyRun(db, "2026-12-04");
    for (let i = 1; i <= 7; i += 1) {
      await seedJob(db, {
        id: `job-${i}`,
        role_slug: "ui-ux-design",
        date_found: "2026-12-04",
        created_at: `2026-12-04T02:00:0${i}Z`,
      });
    }

    const page1 = await queryFilteredJobs(db, makeFilter(), 1, 5);
    expect(page1.total).toBe(7);
    expect(page1.jobs.map((j) => j.id)).toEqual(["job-7", "job-6", "job-5", "job-4", "job-3"]);

    const page2 = await queryFilteredJobs(db, makeFilter(), 2, 5);
    expect(page2.total).toBe(7);
    expect(page2.jobs.map((j) => j.id)).toEqual(["job-2", "job-1"]);

    // Bookmarks toggle & pagination
    expect(await toggleBookmark(db, "user-42", "job-1")).toBe(true);
    expect(await toggleBookmark(db, "user-42", "job-2")).toBe(true);
    expect(await toggleBookmark(db, "user-42", "job-3")).toBe(true);
    expect(await toggleBookmark(db, "user-42", "job-2")).toBe(false); // un-bookmark
    expect(await toggleBookmark(db, "user-99", "job-5")).toBe(true); // another user

    const bmPage1 = await getUserBookmarks(db, "user-42", 1, 1);
    expect(bmPage1.total).toBe(2);
    expect(bmPage1.jobs).toHaveLength(1);

    const bmPage2 = await getUserBookmarks(db, "user-42", 2, 1);
    expect(bmPage2.total).toBe(2);
    expect(bmPage2.jobs).toHaveLength(1);
    expect(new Set([bmPage1.jobs[0].id, bmPage2.jobs[0].id])).toEqual(new Set(["job-1", "job-3"]));

    // Source logs query
    await db
      .prepare(
        `INSERT INTO daily_source_logs (
           run_date, role_slug, source_name, tier, status,
           raw_fetched, matched_role, dedup_skipped, newly_added, needs_local_catchup
         ) VALUES
         ('2026-12-04', 'ui-ux-design', 'greenhouse:acme', 1, 'ok', 20, 5, 1, 4, 0),
         ('2026-12-04', 'ui-ux-design', 'jobspy:linkedin', 2, 'blocked', 0, 0, 0, 0, 1),
         ('2026-12-04', 'business-analyst', 'greenhouse:acme', 1, 'ok', 10, 2, 0, 2, 0),
         ('2026-12-03', 'ui-ux-design', 'greenhouse:acme', 1, 'ok', 15, 3, 1, 2, 0)`,
      )
      .run();

    const logs = await getSourceLogsForRole(db, "ui-ux-design", "2026-12-04");
    expect(logs).toHaveLength(2);
    expect(logs.map((l) => l.source_name)).toEqual(["greenhouse:acme", "jobspy:linkedin"]);
  });

  it("test_prune_expired_data_preserves_bookmarked_jobs_and_keeps_180d_fingerprints", async () => {
    const db = createTestD1();
    await seedRole(db, "ui-ux-design", "UI/UX & Product Design");

    // Today = 2026-12-03
    // >60d cutoff: < 2026-10-04
    await seedJob(db, { id: "job-61d-unbookmarked", date_found: "2026-10-03" });
    await seedJob(db, { id: "job-61d-bookmarked", date_found: "2026-10-03" });
    await seedJob(db, { id: "job-60d-boundary", date_found: "2026-10-04" });
    await toggleBookmark(db, "user-1", "job-61d-bookmarked");

    // >90d logs cutoff: < 2026-09-04
    await db
      .prepare(
        `INSERT INTO daily_source_logs (run_date, role_slug, source_name, tier, status)
         VALUES
         ('2026-09-03', 'ui-ux-design', 'old-log', 1, 'ok'),
         ('2026-09-04', 'ui-ux-design', 'boundary-log', 1, 'ok')`,
      )
      .run();

    // >180d fingerprints cutoff: < 2026-06-06
    await db
      .prepare(
        `INSERT INTO seen_fingerprints (hash_key, role_slug, first_seen_date, last_seen_date)
         VALUES
         ('fp-181d', 'ui-ux-design', '2026-06-01', '2026-06-05'),
         ('fp-180d', 'ui-ux-design', '2026-06-06', '2026-06-06'),
         ('fp-100d', 'ui-ux-design', '2026-08-25', '2026-08-25')`,
      )
      .run();

    const pruneResult = await pruneExpiredData(db, "2026-12-03");
    expect(pruneResult).toEqual({
      deletedJobs: 1,
      deletedLogs: 1,
      deletedFingerprints: 1,
    });

    const remainingJobs = await db.prepare("SELECT id FROM jobs ORDER BY id").all<{ id: string }>();
    expect(remainingJobs.results.map((r) => r.id)).toEqual([
      "job-60d-boundary",
      "job-61d-bookmarked",
    ]);

    const remainingLogs = await db
      .prepare("SELECT source_name FROM daily_source_logs ORDER BY source_name")
      .all<{ source_name: string }>();
    expect(remainingLogs.results.map((r) => r.source_name)).toEqual(["boundary-log"]);

    const remainingFps = await db
      .prepare("SELECT hash_key FROM seen_fingerprints ORDER BY hash_key")
      .all<{ hash_key: string }>();
    expect(remainingFps.results.map((r) => r.hash_key)).toEqual(["fp-100d", "fp-180d"]);
  });

  it("validates ISO date boundaries and computes WIB calendar date accurately", async () => {
    const db = createTestD1();

    // 16:59:59 UTC is 23:59:59 WIB (same day); 17:00:00 UTC is 00:00:00 WIB (next day)
    expect(todayWibIso(new Date("2026-12-03T16:59:59Z"))).toBe("2026-12-03");
    expect(todayWibIso(new Date("2026-12-03T17:00:00Z"))).toBe("2026-12-04");

    await expect(pruneExpiredData(db, "2026-02-30")).rejects.toThrow(/Invalid calendar date/);
    await expect(pruneExpiredData(db, "invalid")).rejects.toThrow(/Invalid ISO date/);

    // Prototype property names on exp_bucket must never throw or bypass safely
    await seedRole(db, "ui-ux-design", "UI/UX & Product Design");
    await seedDailyRun(db, "2026-12-04");
    await seedJob(db, { id: "j-safe" });
    const res = await queryFilteredJobs(
      db,
      makeFilter({ exp_bucket: "constructor" }),
      1,
      5,
    );
    expect(res.total).toBe(1);
  });

  it("manages role proposals (atomic approve/reject) and admin role priority/toggle queries", async () => {
    const db = createTestD1();
    await seedRole(db, "ui-ux-design", "UI/UX & Product Design", 1, 1);
    await db
      .prepare("UPDATE roles SET priority = 20 WHERE slug = 'ui-ux-design'")
      .run();

    await db
      .prepare(
        `INSERT INTO role_proposals (
           id, slug, display_name, keywords_json, queries_json, notes, status,
           market_check_json, submitted_by_discord_id, guild_id, created_at
         ) VALUES
         ('rp_1', 'data-engineer', 'Data Engineer', '["data engineer","etl engineer"]', '["Data Engineer"]', 'Banyak dicari', 'pending', '{"totalMatches":5}', 'user-1', 'guild-1', '2026-12-08T01:00:00Z'),
         ('rp_2', 'qa-engineer', 'QA Engineer', '["qa engineer"]', '["QA Engineer"]', '', 'pending', '{"totalMatches":3}', 'user-1', 'guild-1', '2026-12-08T02:00:00Z'),
         ('rp_3', 'existing-dupe', 'UI/UX Duplicate', '["ui/ux"]', '["UI/UX"]', '', 'pending', '{}', 'user-2', 'guild-1', '2026-12-08T03:00:00Z')`,
      )
      .run();

    await db
      .prepare("UPDATE role_proposals SET slug = 'ui-ux-design' WHERE id = 'rp_3'")
      .run();

    expect(await countUserPendingRoleProposals(db, "user-1")).toBe(2);
    expect(await countUserPendingRoleProposals(db, "user-2")).toBe(1);

    const pendingList = await getPendingRoleProposals(db);
    expect(pendingList).toHaveLength(3);

    // Collision with existing role slug leaves proposal pending
    const slugCollision = await approveRoleProposalById(db, "rp_3", "owner-1", 55);
    expect(slugCollision.outcome).toBe("slug_exists");

    // Atomic approve creates active role with priority 55 and marks proposal approved
    const approved = await approveRoleProposalById(db, "rp_1", "owner-1", 55);
    expect(approved.outcome).toBe("approved");

    const approvedRole = await db
      .prepare("SELECT slug, is_active, sort_order, priority FROM roles WHERE slug = 'data-engineer'")
      .first<{ slug: string; is_active: number; sort_order: number; priority: number }>();
    expect(approvedRole).toEqual({
      slug: "data-engineer",
      is_active: 1,
      sort_order: 2,
      priority: 55,
    });

    // Double-click approve must be idempotent without duplicating or throwing
    const approvedAgain = await approveRoleProposalById(db, "rp_1", "owner-1", 55);
    expect(approvedAgain.outcome).toBe("already_reviewed");

    // Reject flow + idempotency
    const rejected = await rejectRoleProposalById(db, "rp_2", "owner-1");
    expect(rejected.outcome).toBe("rejected");
    const rejectedAgain = await rejectRoleProposalById(db, "rp_2", "owner-1");
    expect(rejectedAgain.outcome).toBe("already_reviewed");

    // Update priority & toggle active state
    expect(await updateRolePriority(db, "data-engineer", 35)).toBe(true);
    expect(await updateRolePriority(db, "nonexistent", 10)).toBe(false);

    const toggledOff = await toggleRoleActive(db, "data-engineer");
    expect(toggledOff.outcome).toBe("updated");
    if (toggledOff.outcome === "updated") {
      expect(toggledOff.role.is_active).toBe(0);
    }

    const allRoles = await getAllRoles(db);
    expect(allRoles.map((r) => ({ slug: r.slug, priority: r.priority, is_active: r.is_active }))).toEqual([
      { slug: "ui-ux-design", priority: 20, is_active: 1 },
      { slug: "data-engineer", priority: 35, is_active: 0 },
    ]);
  });
});
