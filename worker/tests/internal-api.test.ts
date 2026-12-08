import { describe, expect, it, vi } from "vitest";
import { createTestD1 } from "./helpers/d1-sqlite";
import {
  handleInternalRequest,
  type DailyAnnouncementSummary,
} from "../src/api/internal";
import { handleScheduled } from "../src/cron";
import { todayWibIso } from "../src/db/queries";
import type { Env } from "../src/db/types";

function makeEnv(
  db: D1Database,
  overrides: Partial<Env & { GITHUB_REF?: string }> = {},
): Env & { GITHUB_REF?: string } {
  return {
    DB: db,
    DISCORD_PUBLIC_KEY: "test-public-key",
    DISCORD_BOT_TOKEN: "test-bot-token",
    DISCORD_APPLICATION_ID: "test-app-id",
    OWNER_DISCORD_ID: "owner-1",
    INTERNAL_API_TOKEN: "super-secret-internal-token-123",
    GITHUB_DISPATCH_TOKEN: "ghp_test_dispatch_token",
    GITHUB_REPO: "owner/job-radar-discord",
    ...overrides,
  };
}

function authedRequest(
  path: string,
  init: RequestInit = {},
  token = "super-secret-internal-token-123",
): Request {
  const headers = new Headers(init.headers);
  headers.set("Authorization", `Bearer ${token}`);
  if (init.body && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  return new Request(`https://worker.example${path}`, { ...init, headers });
}

function makeJobPayload(overrides: Record<string, unknown> = {}) {
  const id = (overrides.id as string | undefined) ?? "job-1";
  const roleSlug = (overrides.role_slug as string | undefined) ?? "ui-ux-design";
  const company = (overrides.company as string | undefined) ?? "Acme Corp";
  const title = (overrides.title as string | undefined) ?? "Product Designer";
  const applyUrl =
    (overrides.apply_url as string | undefined) ?? `https://boards.greenhouse.io/acme/jobs/${id}`;
  const normalizedUrl = (overrides.normalized_url as string | undefined) ?? applyUrl;
  const fingerprint =
    (overrides.fingerprint as string | undefined) ??
    `${company.toLowerCase()}::${title.toLowerCase()}::${id}`;

  return {
    id,
    role_slug: roleSlug,
    source: "greenhouse:acme",
    company,
    title,
    location: "Jakarta, Indonesia",
    work_mode: "hybrid",
    employment_type: "full_time",
    seniority: "mid",
    exp_min_years: 2,
    exp_max_years: 4,
    exp_label: "2-4 thn",
    estimated_monthly_idr: 15_000_000,
    salary_display: "Rp 15 jt/bln",
    requirements_excerpt: "Figma, design systems, user research",
    apply_url: applyUrl,
    normalized_url: normalizedUrl,
    fingerprint,
    date_posted: "2026-12-03",
    ...overrides,
  };
}

describe("Internal Scraper API (/api/internal/*) & Cron Triggers", () => {
  it("returns 401 on missing or invalid Bearer token across all internal endpoints", async () => {
    const db = createTestD1();
    const env = makeEnv(db);

    const endpoints: Array<{ method: string; path: string; body?: string }> = [
      { method: "GET", path: "/api/internal/sources" },
      { method: "POST", path: "/api/internal/seed", body: JSON.stringify({ roles: [], sources: [] }) },
      {
        method: "POST",
        path: "/api/internal/ingest",
        body: JSON.stringify({ run_date: "2026-12-03", run_mode: "cloud", jobs: [], source_logs: [] }),
      },
      { method: "GET", path: "/api/internal/pending-catchup?date=2026-12-03" },
      { method: "GET", path: "/api/internal/unknown" },
    ];

    for (const ep of endpoints) {
      // Missing Authorization header
      const resMissing = await handleInternalRequest(
        new Request(`https://worker.example${ep.path}`, {
          method: ep.method,
          body: ep.body,
        }),
        env,
      );
      expect(resMissing.status).toBe(401);

      // Wrong scheme
      const resBasic = await handleInternalRequest(
        new Request(`https://worker.example${ep.path}`, {
          method: ep.method,
          headers: { Authorization: "Basic dXNlcjpwYXNz" },
          body: ep.body,
        }),
        env,
      );
      expect(resBasic.status).toBe(401);

      // Invalid token (same length and different length)
      const resWrongLen = await handleInternalRequest(
        authedRequest(ep.path, { method: ep.method, body: ep.body }, "short"),
        env,
      );
      expect(resWrongLen.status).toBe(401);

      const resSameLen = await handleInternalRequest(
        authedRequest(
          ep.path,
          { method: ep.method, body: ep.body },
          "super-secret-internal-token-999",
        ),
        env,
      );
      expect(resSameLen.status).toBe(401);
    }

    // Empty configured secret must always reject
    const emptySecretEnv = makeEnv(db, { INTERNAL_API_TOKEN: "" });
    const resEmpty = await handleInternalRequest(
      authedRequest("/api/internal/sources", { method: "GET" }, ""),
      emptySecretEnv,
    );
    expect(resEmpty.status).toBe(401);
  });

  it("POST /api/internal/seed populates roles & sources_registry idempotently and GET /api/internal/sources returns them with seen_hashes", async () => {
    const db = createTestD1();
    const env = makeEnv(db);

    const seedPayload = {
      roles: [
        {
          slug: "ui-ux-design",
          display_name: "UI/UX & Product Design",
          keywords: ["ui/ux", "product designer"],
          exclude_keywords: ["software engineer"],
          queries: ["UI UX Designer Indonesia"],
          sort_order: 1,
        },
        {
          slug: "business-analyst",
          display_name: "Business Analyst",
          keywords: ["business analyst"],
          exclude_keywords: ["system analyst"],
          queries: ["Business Analyst Indonesia"],
          sort_order: 2,
        },
      ],
      sources: [
        {
          adapter: "greenhouse",
          slug_or_key: "gojek",
          display_name: "Gojek (Greenhouse)",
          tier: 1,
          config: { board_token: "gojek" },
        },
        {
          adapter: "jobspy",
          slug_or_key: "linkedin",
          display_name: "LinkedIn (JobSpy)",
          tier: 2,
          config: { site_name: "linkedin" },
          is_active: true,
        },
        {
          adapter: "lever",
          slug_or_key: "disabled-co",
          display_name: "Disabled Co",
          tier: 1,
          config: { slug: "disabled-co" },
          is_active: false,
        },
      ],
    };

    const seedRes1 = await handleInternalRequest(
      authedRequest("/api/internal/seed", {
        method: "POST",
        body: JSON.stringify(seedPayload),
      }),
      env,
    );
    expect(seedRes1.status).toBe(200);
    expect(await seedRes1.json()).toEqual({ seeded_roles: 2, seeded_sources: 3 });

    // Re-seed with updated display_name and config -> must update in place without duplicating
    const updatedSeedPayload = {
      ...seedPayload,
      roles: [
        {
          ...seedPayload.roles[0],
          display_name: "Product & UI/UX Design",
        },
        seedPayload.roles[1],
      ],
      sources: [
        {
          ...seedPayload.sources[0],
          display_name: "Gojek ATS",
          config: { board_token: "gojek", region: "id" },
        },
        seedPayload.sources[1],
        seedPayload.sources[2],
      ],
    };

    const seedRes2 = await handleInternalRequest(
      authedRequest("/api/internal/seed", {
        method: "POST",
        body: JSON.stringify(updatedSeedPayload),
      }),
      env,
    );
    expect(seedRes2.status).toBe(200);
    expect(await seedRes2.json()).toEqual({ seeded_roles: 2, seeded_sources: 3 });

    const roleCount = await db.prepare("SELECT COUNT(*) AS cnt FROM roles").first<number>("cnt");
    const sourceCount = await db
      .prepare("SELECT COUNT(*) AS cnt FROM sources_registry")
      .first<number>("cnt");
    expect(roleCount).toBe(2);
    expect(sourceCount).toBe(3);

    // Pre-existing seen_fingerprints must appear in GET /api/internal/sources
    await db
      .prepare(
        `INSERT INTO seen_fingerprints (hash_key, role_slug, first_seen_date, last_seen_date)
         VALUES ('url::ui-ux-design::https://example.com/1', 'ui-ux-design', '2026-12-01', '2026-12-01')`,
      )
      .run();

    const sourcesRes = await handleInternalRequest(
      authedRequest("/api/internal/sources", { method: "GET" }),
      env,
    );
    expect(sourcesRes.status).toBe(200);
    const body = (await sourcesRes.json()) as {
      roles: Array<{
        slug: string;
        display_name: string;
        keywords: string[];
        exclude_keywords: string[];
        queries: string[];
      }>;
      sources: Array<{
        id: number;
        adapter: string;
        slug_or_key: string;
        display_name: string;
        tier: number;
        config: Record<string, unknown>;
      }>;
      seen_hashes: string[];
    };

    expect(body.roles).toEqual([
      {
        slug: "ui-ux-design",
        display_name: "Product & UI/UX Design",
        keywords: ["ui/ux", "product designer"],
        exclude_keywords: ["software engineer"],
        queries: ["UI UX Designer Indonesia"],
        sort_order: 1,
        priority: 50,
      },
      {
        slug: "business-analyst",
        display_name: "Business Analyst",
        keywords: ["business analyst"],
        exclude_keywords: ["system analyst"],
        queries: ["Business Analyst Indonesia"],
        sort_order: 2,
        priority: 50,
      },
    ]);
    // Only active sources (2 of 3) are returned
    expect(body.sources).toHaveLength(2);
    expect(body.sources[0]).toMatchObject({
      adapter: "greenhouse",
      slug_or_key: "gojek",
      display_name: "Gojek ATS",
      tier: 1,
      config: { board_token: "gojek", region: "id" },
    });
    expect(typeof body.sources[0].id).toBe("number");
    expect(body.sources[1]).toMatchObject({
      adapter: "jobspy",
      slug_or_key: "linkedin",
      tier: 2,
      config: { site_name: "linkedin" },
    });
    expect(body.seen_hashes).toEqual(["url::ui-ux-design::https://example.com/1"]);
  });

  it("POST /api/internal/ingest (cloud) inserts approved jobs, writes dual seen_fingerprints, logs sources, and announces ONCE per run_date", async () => {
    const db = createTestD1();
    const env = makeEnv(db);

    await handleInternalRequest(
      authedRequest("/api/internal/seed", {
        method: "POST",
        body: JSON.stringify({
          roles: [
            {
              slug: "ui-ux-design",
              display_name: "UI/UX & Product Design",
              keywords: ["product designer"],
              exclude_keywords: [],
              queries: [],
              sort_order: 1,
            },
            {
              slug: "business-analyst",
              display_name: "Business Analyst",
              keywords: ["business analyst"],
              exclude_keywords: [],
              queries: [],
              sort_order: 2,
            },
          ],
          sources: [],
        }),
      }),
      env,
    );

    // Seed a historical pruned job that ONLY exists in seen_fingerprints (deleted from jobs >60d ago)
    await db
      .prepare(
        `INSERT INTO seen_fingerprints (hash_key, role_slug, first_seen_date, last_seen_date)
         VALUES ('fp::ui-ux-design::acme::old pruned role', 'ui-ux-design', '2026-09-01', '2026-09-01')`,
      )
      .run();

    // Before any cloud run on 2026-12-03, GET /api/internal/sources?date=2026-12-03 reports cloud_run_completed_today: false
    const preSourcesRes = await handleInternalRequest(
      authedRequest("/api/internal/sources?date=2026-12-03", { method: "GET" }),
      env,
    );
    expect(preSourcesRes.status).toBe(200);
    expect(await preSourcesRes.json()).toMatchObject({
      run_date: "2026-12-03",
      cloud_run_completed_today: false,
    });

    const badSourcesDateRes = await handleInternalRequest(
      authedRequest("/api/internal/sources?date=2026-02-30", { method: "GET" }),
      env,
    );
    expect(badSourcesDateRes.status).toBe(400);

    const announcements: DailyAnnouncementSummary[] = [];
    const announceFn = vi.fn(async (_env: Env, summary: DailyAnnouncementSummary) => {
      announcements.push(summary);
      return 2;
    });

    const ingestRes1 = await handleInternalRequest(
      authedRequest("/api/internal/ingest", {
        method: "POST",
        body: JSON.stringify({
          run_date: "2026-12-03",
          run_mode: "cloud",
          jobs: [
            makeJobPayload({
              id: "job-new-1",
              role_slug: "ui-ux-design",
              normalized_url: "https://boards.greenhouse.io/acme/jobs/1",
              fingerprint: "acme::product designer",
            }),
            makeJobPayload({
              id: "job-pruned-fp-match",
              role_slug: "ui-ux-design",
              normalized_url: "https://boards.greenhouse.io/acme/jobs/new-url-same-fp",
              fingerprint: "acme::old pruned role",
            }),
          ],
          source_logs: [
            {
              role_slug: "ui-ux-design",
              source_name: "greenhouse:acme",
              tier: 1,
              status: "ok",
              raw_fetched: 10,
              matched_role: 2,
              dedup_skipped: 1,
              newly_added: 1,
              needs_local_catchup: 0,
              error_summary: null,
            },
            {
              role_slug: "ui-ux-design",
              source_name: "jobspy:linkedin",
              tier: 2,
              status: "blocked",
              raw_fetched: 0,
              matched_role: 0,
              dedup_skipped: 0,
              newly_added: 0,
              needs_local_catchup: 1,
              error_summary: "429 Too Many Requests",
            },
          ],
        }),
      }),
      env,
      { announceFn },
    );

    expect(ingestRes1.status).toBe(200);
    expect(await ingestRes1.json()).toEqual({
      inserted_jobs: 1,
      dedup_skipped: 1,
      announced_guilds: 2,
    });
    expect(announceFn).toHaveBeenCalledTimes(1);
    expect(announcements[0]).toEqual({
      runDate: "2026-12-03",
      totalNewJobs: 1,
      roleCounts: [
        { roleSlug: "ui-ux-design", displayName: "UI/UX & Product Design", count: 1 },
        { roleSlug: "business-analyst", displayName: "Business Analyst", count: 0 },
      ],
    });

    // Verify job row state
    const jobRow = await db
      .prepare("SELECT approval_status, ingest_mode, date_found FROM jobs WHERE id = ?")
      .bind("job-new-1")
      .first<{ approval_status: string; ingest_mode: string; date_found: string }>();
    expect(jobRow).toEqual({
      approval_status: "approved",
      ingest_mode: "cloud",
      date_found: "2026-12-03",
    });

    // Verify dual dedup keys written to seen_fingerprints & last_seen_date refreshed on pruned fp
    const fps = await db
      .prepare("SELECT hash_key, first_seen_date, last_seen_date FROM seen_fingerprints ORDER BY hash_key")
      .all<{ hash_key: string; first_seen_date: string; last_seen_date: string }>();
    expect(fps.results).toEqual([
      {
        hash_key: "fp::ui-ux-design::acme::old pruned role",
        first_seen_date: "2026-09-01",
        last_seen_date: "2026-12-03",
      },
      {
        hash_key: "fp::ui-ux-design::acme::product designer",
        first_seen_date: "2026-12-03",
        last_seen_date: "2026-12-03",
      },
      {
        hash_key: "url::ui-ux-design::https://boards.greenhouse.io/acme/jobs/1",
        first_seen_date: "2026-12-03",
        last_seen_date: "2026-12-03",
      },
      {
        hash_key: "url::ui-ux-design::https://boards.greenhouse.io/acme/jobs/new-url-same-fp",
        first_seen_date: "2026-12-03",
        last_seen_date: "2026-12-03",
      },
    ]);

    // After first cloud run, GET /api/internal/sources?date=2026-12-03 returns cloud_run_completed_today: true
    const postSourcesRes = await handleInternalRequest(
      authedRequest("/api/internal/sources?date=2026-12-03", { method: "GET" }),
      env,
    );
    expect(postSourcesRes.status).toBe(200);
    expect(await postSourcesRes.json()).toMatchObject({
      run_date: "2026-12-03",
      cloud_run_completed_today: true,
    });
    const nextDaySourcesRes = await handleInternalRequest(
      authedRequest("/api/internal/sources?date=2026-12-04", { method: "GET" }),
      env,
    );
    expect(await nextDaySourcesRes.json()).toMatchObject({
      run_date: "2026-12-04",
      cloud_run_completed_today: false,
    });

    // Second cloud ingest on SAME run_date WITHOUT force:
    // - Must short-circuit with skipped: true, reason: "already_completed_today"
    // - Must NOT modify jobs, seen_fingerprints, or overwrite daily_source_logs.newly_added with 0
    // - Must NOT call announceFn
    const skippedRes = await handleInternalRequest(
      authedRequest("/api/internal/ingest", {
        method: "POST",
        body: JSON.stringify({
          run_date: "2026-12-03",
          run_mode: "cloud",
          jobs: [
            makeJobPayload({
              id: "job-backup-overflow",
              role_slug: "ui-ux-design",
              normalized_url: "https://boards.greenhouse.io/acme/jobs/backup-overflow",
              fingerprint: "acme::backup overflow",
            }),
          ],
          source_logs: [
            {
              role_slug: "ui-ux-design",
              source_name: "greenhouse:acme",
              tier: 1,
              status: "ok",
              raw_fetched: 10,
              matched_role: 2,
              dedup_skipped: 2,
              newly_added: 0,
              needs_local_catchup: 0,
              error_summary: null,
            },
          ],
        }),
      }),
      env,
      { announceFn },
    );
    expect(skippedRes.status).toBe(200);
    expect(await skippedRes.json()).toEqual({
      inserted_jobs: 0,
      dedup_skipped: 0,
      announced_guilds: 0,
      skipped: true,
      reason: "already_completed_today",
    });
    expect(announceFn).toHaveBeenCalledTimes(1);

    const preservedLog = await db
      .prepare(
        `SELECT newly_added FROM daily_source_logs
         WHERE run_date = '2026-12-03' AND role_slug = 'ui-ux-design' AND source_name = 'greenhouse:acme'`,
      )
      .first<{ newly_added: number }>();
    expect(preservedLog?.newly_added).toBe(1);
    const overflowJobRow = await db
      .prepare("SELECT id FROM jobs WHERE id = 'job-backup-overflow'")
      .first();
    expect(overflowJobRow).toBeNull();

    // Forced second cloud ingest (force: true) on SAME run_date:
    // - Duplicate by url:: (even with a different fingerprint & id) must be skipped
    // - New job for business-analyst is inserted
    // - announceFn MUST NOT be called a second time
    const ingestRes2 = await handleInternalRequest(
      authedRequest("/api/internal/ingest", {
        method: "POST",
        body: JSON.stringify({
          run_date: "2026-12-03",
          run_mode: "cloud",
          force: true,
          jobs: [
            makeJobPayload({
              id: "job-dup-url",
              role_slug: "ui-ux-design",
              normalized_url: "https://boards.greenhouse.io/acme/jobs/1",
              fingerprint: "different::fingerprint",
            }),
            makeJobPayload({
              id: "job-ba-1",
              role_slug: "business-analyst",
              title: "Business Analyst",
              normalized_url: "https://boards.greenhouse.io/acme/jobs/2",
              fingerprint: "acme::business analyst",
            }),
          ],
          source_logs: [],
        }),
      }),
      env,
      { announceFn },
    );

    expect(ingestRes2.status).toBe(200);
    expect(await ingestRes2.json()).toEqual({
      inserted_jobs: 1,
      dedup_skipped: 1,
      announced_guilds: 0,
    });
    expect(announceFn).toHaveBeenCalledTimes(1);
  });

  it("GET /api/internal/pending-catchup returns ONLY distinct sources with needs_local_catchup = 1 for that date", async () => {
    const db = createTestD1();
    const env = makeEnv(db);

    await handleInternalRequest(
      authedRequest("/api/internal/seed", {
        method: "POST",
        body: JSON.stringify({
          roles: [
            {
              slug: "ui-ux-design",
              display_name: "UI/UX & Product Design",
              keywords: ["product designer"],
              exclude_keywords: [],
              queries: [],
            },
            {
              slug: "business-analyst",
              display_name: "Business Analyst",
              keywords: ["business analyst"],
              exclude_keywords: [],
              queries: [],
            },
          ],
          sources: [
            {
              adapter: "jobspy",
              slug_or_key: "linkedin",
              display_name: "LinkedIn",
              tier: 2,
              config: { site_name: "linkedin" },
            },
            {
              adapter: "greenhouse",
              slug_or_key: "acme",
              display_name: "Acme",
              tier: 1,
              config: { board_token: "acme" },
            },
          ],
        }),
      }),
      env,
    );

    await db
      .prepare(
        `INSERT INTO daily_source_logs (
           run_date, role_slug, source_name, tier, status, needs_local_catchup
         ) VALUES
         ('2026-12-03', 'ui-ux-design', 'greenhouse:acme', 1, 'ok', 0),
         ('2026-12-03', 'ui-ux-design', 'jobspy:linkedin', 2, 'blocked', 1),
         ('2026-12-03', 'business-analyst', 'jobspy:linkedin', 2, 'timeout', 1),
         ('2026-12-03', 'business-analyst', 'glints', 2, 'ok_local_catchup', 0),
         ('2026-12-02', 'ui-ux-design', 'dealls', 2, 'blocked', 1)`,
      )
      .run();

    const res = await handleInternalRequest(
      authedRequest("/api/internal/pending-catchup?date=2026-12-03", { method: "GET" }),
      env,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      run_date: string;
      pending_sources: string[];
      sources: Array<{ adapter: string; slug_or_key: string; tier: number }>;
      roles: Array<{ slug: string }>;
      seen_hashes: string[];
    };

    expect(body.run_date).toBe("2026-12-03");
    expect(body.pending_sources).toEqual(["jobspy:linkedin"]);
    expect(body.sources).toHaveLength(2);
    expect(body.roles.map((r) => r.slug)).toEqual(["business-analyst", "ui-ux-design"]);
    expect(body.seen_hashes).toEqual([]);

    // Invalid date returns 400
    const badDateRes = await handleInternalRequest(
      authedRequest("/api/internal/pending-catchup?date=2026-02-30", { method: "GET" }),
      env,
    );
    expect(badDateRes.status).toBe(400);
  });

  it("POST /api/internal/ingest (local_catchup) enforces max +10/role, skips dups, accumulates source logs as ok_local_catchup, and never announces", async () => {
    const db = createTestD1();
    const env = makeEnv(db);

    // Seed morning cloud run: 20 cloud jobs already exist for ui-ux-design (must NOT count against +10 local_catchup bonus),
    // and morning Tier 2 jobspy:linkedin had needs_local_catchup = 1 with newly_added = 2 before hitting 429.
    for (let i = 1; i <= 20; i += 1) {
      await db
        .prepare(
          `INSERT INTO jobs (
             id, role_slug, source, company, title, location,
             apply_url, normalized_url, fingerprint, date_found, ingest_mode, approval_status
           ) VALUES (?, 'ui-ux-design', 'greenhouse:acme', ?, ?, 'Jakarta', ?, ?, ?, '2026-12-03', 'cloud', 'approved')`,
        )
        .bind(
          `cloud-${i}`,
          `CloudCo-${i}`,
          `Cloud Designer ${i}`,
          `https://example.com/cloud/${i}`,
          `https://example.com/cloud/${i}`,
          `cloudco-${i}::cloud designer ${i}`,
        )
        .run();
    }
    await db
      .prepare(
        `INSERT INTO seen_fingerprints (hash_key, role_slug, first_seen_date, last_seen_date)
         VALUES
         ('url::ui-ux-design::https://example.com/cloud/1', 'ui-ux-design', '2026-12-03', '2026-12-03'),
         ('fp::ui-ux-design::cloudco-1::cloud designer 1', 'ui-ux-design', '2026-12-03', '2026-12-03')`,
      )
      .run();

    await db
      .prepare(
        `INSERT INTO daily_source_logs (
           run_date, role_slug, source_name, tier, status, raw_fetched, matched_role, dedup_skipped, newly_added, needs_local_catchup, error_summary
         ) VALUES (
           '2026-12-03', 'ui-ux-design', 'jobspy:linkedin', 2, 'blocked', 15, 5, 3, 2, 1, '429 on page 2'
         )`,
      )
      .run();

    const announceFn = vi.fn(async () => 99);

    // Send 1 duplicate + 12 genuinely new jobs for ui-ux-design + 2 new jobs for business-analyst
    const catchupJobs = [
      // Duplicate of cloud-1
      makeJobPayload({
        id: "catchup-dup-1",
        role_slug: "ui-ux-design",
        source: "jobspy:linkedin",
        normalized_url: "https://example.com/cloud/1",
        fingerprint: "something-new",
      }),
      // 12 new jobs for ui-ux-design (only first 10 should insert; 11 & 12 overflow)
      ...Array.from({ length: 12 }, (_, idx) => {
        const n = idx + 1;
        return makeJobPayload({
          id: `catchup-ux-${n}`,
          role_slug: "ui-ux-design",
          source: "jobspy:linkedin",
          company: `LinkedInCo-${n}`,
          title: `UX Designer ${n}`,
          apply_url: `https://linkedin.com/jobs/view/${n}`,
          normalized_url: `https://linkedin.com/jobs/view/${n}`,
          fingerprint: `linkedinco-${n}::ux designer ${n}`,
        });
      }),
      // 2 new jobs for business-analyst
      makeJobPayload({
        id: "catchup-ba-1",
        role_slug: "business-analyst",
        source: "jobspy:linkedin",
        company: "BACo-1",
        title: "Business Analyst",
        apply_url: "https://linkedin.com/jobs/view/ba-1",
        normalized_url: "https://linkedin.com/jobs/view/ba-1",
        fingerprint: "baco-1::business analyst",
      }),
      makeJobPayload({
        id: "catchup-ba-2",
        role_slug: "business-analyst",
        source: "jobspy:linkedin",
        company: "BACo-2",
        title: "Junior Business Analyst",
        apply_url: "https://linkedin.com/jobs/view/ba-2",
        normalized_url: "https://linkedin.com/jobs/view/ba-2",
        fingerprint: "baco-2::junior business analyst",
      }),
    ];

    const res = await handleInternalRequest(
      authedRequest("/api/internal/ingest", {
        method: "POST",
        body: JSON.stringify({
          run_date: "2026-12-03",
          run_mode: "local_catchup",
          jobs: catchupJobs,
          source_logs: [
            {
              role_slug: "ui-ux-design",
              source_name: "jobspy:linkedin",
              tier: 2,
              status: "ok",
              raw_fetched: 20,
              matched_role: 13,
              dedup_skipped: 1,
              newly_added: 10,
              needs_local_catchup: 0,
              error_summary: null,
            },
          ],
        }),
      }),
      env,
      { announceFn },
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      inserted_jobs: 12,
      dedup_skipped: 1,
      announced_guilds: 0,
    });
    expect(announceFn).not.toHaveBeenCalled();

    // Verify exactly 10 local_catchup jobs for ui-ux-design & overflow jobs NOT in seen_fingerprints
    const uxCatchupCount = await db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM jobs
         WHERE role_slug = 'ui-ux-design' AND date_found = '2026-12-03' AND ingest_mode = 'local_catchup'`,
      )
      .first<number>("cnt");
    expect(uxCatchupCount).toBe(10);

    const overflowFp = await db
      .prepare("SELECT hash_key FROM seen_fingerprints WHERE hash_key = ?")
      .bind("fp::ui-ux-design::linkedinco-11::ux designer 11")
      .first();
    expect(overflowFp).toBeNull();

    // Second local_catchup on the SAME day for ui-ux-design cannot exceed the +10 cap
    const resSecond = await handleInternalRequest(
      authedRequest("/api/internal/ingest", {
        method: "POST",
        body: JSON.stringify({
          run_date: "2026-12-03",
          run_mode: "local_catchup",
          jobs: [
            makeJobPayload({
              id: "catchup-ux-extra",
              role_slug: "ui-ux-design",
              source: "glints",
              company: "GlintsCo",
              title: "UI Designer Extra",
              apply_url: "https://glints.com/jobs/extra",
              normalized_url: "https://glints.com/jobs/extra",
              fingerprint: "glintsco::ui designer extra",
            }),
          ],
          source_logs: [],
        }),
      }),
      env,
      { announceFn },
    );
    expect(resSecond.status).toBe(200);
    expect(await resSecond.json()).toEqual({
      inserted_jobs: 0,
      dedup_skipped: 0,
      announced_guilds: 0,
    });

    // Source log must now be ok_local_catchup, needs_local_catchup = 0, and newly_added accumulated (2 + 10 = 12)
    const logRow = await db
      .prepare(
        `SELECT status, needs_local_catchup, newly_added, error_summary
         FROM daily_source_logs
         WHERE run_date = '2026-12-03' AND role_slug = 'ui-ux-design' AND source_name = 'jobspy:linkedin'`,
      )
      .first<{
        status: string;
        needs_local_catchup: number;
        newly_added: number;
        error_summary: string | null;
      }>();
    expect(logRow).toEqual({
      status: "ok_local_catchup",
      needs_local_catchup: 0,
      newly_added: 12,
      error_summary: null,
    });

    // Pending catchup should now be empty for 2026-12-03
    const pendingAfter = await handleInternalRequest(
      authedRequest("/api/internal/pending-catchup?date=2026-12-03", { method: "GET" }),
      env,
    );
    const pendingBody = (await pendingAfter.json()) as { pending_sources: string[] };
    expect(pendingBody.pending_sources).toEqual([]);
  });

  it("handleScheduled dispatches GitHub workflow on '0 2 * * 1-5' and runs pruneExpiredData on '0 19 * * *'", async () => {
    const db = createTestD1();
    const env = makeEnv(db, { GITHUB_REF: "main" });

    // 1. Morning weekday trigger: 02:00 UTC Mon-Fri = 09:00 WIB
    const mockFetch = vi.fn(async () => new Response(null, { status: 204 }));
    await handleScheduled(
      {
        cron: "0 2 * * 1-5",
        scheduledTime: Date.parse("2026-12-03T02:00:00Z"),
        noRetry: () => {},
      },
      env,
      mockFetch as unknown as typeof fetch,
    );

    expect(mockFetch).toHaveBeenCalledTimes(1);
    const [calledUrl, calledInit] = mockFetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(calledUrl).toBe(
      "https://api.github.com/repos/owner/job-radar-discord/actions/workflows/daily-discovery.yml/dispatches",
    );
    expect(calledInit.method).toBe("POST");
    const reqHeaders = new Headers(calledInit.headers);
    expect(reqHeaders.get("Authorization")).toBe("Bearer ghp_test_dispatch_token");
    expect(reqHeaders.get("Accept")).toBe("application/vnd.github+json");
    expect(reqHeaders.get("User-Agent")).toBe("job-radar-discord-worker");
    expect(JSON.parse(String(calledInit.body))).toEqual({ ref: "main" });

    // Non-ok response from GitHub throws cleanly
    const failingFetch = vi.fn(async () => new Response("Forbidden", { status: 403 }));
    await expect(
      handleScheduled(
        {
          cron: "0 2 * * 1-5",
          scheduledTime: Date.parse("2026-12-03T02:00:00Z"),
          noRetry: () => {},
        },
        env,
        failingFetch as unknown as typeof fetch,
      ),
    ).rejects.toThrow(/403/);

    // 2. Nightly retention pruning trigger: 19:00 UTC daily = 02:00 WIB
    // Seed expired (>180d old) and recent data relative to todayWibIso()
    const today = todayWibIso();
    await db
      .prepare(
        `INSERT INTO jobs (
           id, role_slug, source, company, title, location,
           apply_url, normalized_url, fingerprint, date_found
         ) VALUES
         ('ancient-job', 'ui-ux-design', 'greenhouse', 'OldCo', 'Old Role', 'Jakarta',
          'https://example.com/old', 'https://example.com/old', 'oldco::old', '2020-01-01'),
         ('fresh-job', 'ui-ux-design', 'greenhouse', 'NewCo', 'New Role', 'Jakarta',
          'https://example.com/new', 'https://example.com/new', 'newco::new', ?)`,
      )
      .bind(today)
      .run();

    await db
      .prepare(
        `INSERT INTO daily_source_logs (run_date, role_slug, source_name, tier, status)
         VALUES ('2020-01-01', 'ui-ux-design', 'old-src', 1, 'ok')`,
      )
      .run();

    await db
      .prepare(
        `INSERT INTO seen_fingerprints (hash_key, role_slug, first_seen_date, last_seen_date)
         VALUES ('url::ui-ux-design::https://example.com/old', 'ui-ux-design', '2020-01-01', '2020-01-01')`,
      )
      .run();

    await handleScheduled(
      {
        cron: "0 19 * * *",
        scheduledTime: Date.parse("2026-12-03T19:00:00Z"),
        noRetry: () => {},
      },
      env,
      mockFetch as unknown as typeof fetch,
    );

    const remainingJobs = await db.prepare("SELECT id FROM jobs").all<{ id: string }>();
    expect(remainingJobs.results.map((r) => r.id)).toEqual(["fresh-job"]);
    const remainingLogs = await db.prepare("SELECT COUNT(*) AS cnt FROM daily_source_logs").first<number>("cnt");
    expect(remainingLogs).toBe(0);
    const remainingFps = await db.prepare("SELECT COUNT(*) AS cnt FROM seen_fingerprints").first<number>("cnt");
    expect(remainingFps).toBe(0);
  });

  it("handles chunked large batches (>80 jobs, >50 sources), cross-role dedup isolation, announcement failure rollback, and 400/404/405 responses", async () => {
    const db = createTestD1();
    const env = makeEnv(db);

    // 1. Seed 60 sources (>50 batch chunk size)
    const manySources = Array.from({ length: 60 }, (_, idx) => ({
      adapter: "greenhouse",
      slug_or_key: `company-${idx + 1}`,
      display_name: `Company ${idx + 1}`,
      tier: 1,
      config: { slug: `company-${idx + 1}` },
    }));
    const seedRes = await handleInternalRequest(
      authedRequest("/api/internal/seed", {
        method: "POST",
        body: JSON.stringify({ roles: [], sources: manySources }),
      }),
      env,
    );
    expect(seedRes.status).toBe(200);
    expect(await seedRes.json()).toEqual({ seeded_roles: 0, seeded_sources: 60 });

    // 2. Ingest 95 jobs (>80 SQL IN chunk size & >50 D1 batch size), including same URL across two distinct roles + intra-batch dup
    const batchJobs = [
      ...Array.from({ length: 92 }, (_, idx) =>
        makeJobPayload({
          id: `bulk-ux-${idx + 1}`,
          role_slug: "ui-ux-design",
          company: `BulkCo-${idx + 1}`,
          title: `Designer ${idx + 1}`,
          apply_url: `https://example.com/bulk/${idx + 1}`,
          normalized_url: `https://example.com/bulk/${idx + 1}`,
          fingerprint: `bulkco-${idx + 1}::designer ${idx + 1}`,
        }),
      ),
      // Same URL & fingerprint under a DIFFERENT role_slug must NOT collide
      makeJobPayload({
        id: "bulk-ba-cross-role",
        role_slug: "business-analyst",
        company: "BulkCo-1",
        title: "Designer 1",
        apply_url: "https://example.com/bulk/1",
        normalized_url: "https://example.com/bulk/1",
        fingerprint: "bulkco-1::designer 1",
      }),
      // Intra-batch duplicate of bulk-ux-1 must be skipped
      makeJobPayload({
        id: "bulk-ux-dup",
        role_slug: "ui-ux-design",
        company: "BulkCo-1",
        title: "Designer 1",
        apply_url: "https://example.com/bulk/1",
        normalized_url: "https://example.com/bulk/1",
        fingerprint: "bulkco-1::designer 1",
      }),
    ];

    // If announceFn fails, announced_at must be rolled back so next attempt can announce
    const failingAnnounce = vi.fn(async () => {
      throw new Error("Discord API temporary 502");
    });
    await expect(
      handleInternalRequest(
        authedRequest("/api/internal/ingest", {
          method: "POST",
          body: JSON.stringify({
            run_date: "2026-12-03",
            run_mode: "cloud",
            jobs: batchJobs,
            source_logs: [],
          }),
        }),
        env,
        { announceFn: failingAnnounce },
      ),
    ).rejects.toThrow(/Discord API temporary 502/);

    const announcedAtAfterFail = await db
      .prepare("SELECT announced_at FROM daily_runs WHERE run_date = '2026-12-03' AND run_mode = 'cloud'")
      .first<string | null>("announced_at");
    expect(announcedAtAfterFail).toBeNull();

    const jobTotal = await db.prepare("SELECT COUNT(*) AS cnt FROM jobs").first<number>("cnt");
    expect(jobTotal).toBe(93);

    // Retry forced cloud ingest with zero new jobs: now succeeds and announces once
    const okAnnounce = vi.fn(async () => 1);
    const retryRes = await handleInternalRequest(
      authedRequest("/api/internal/ingest", {
        method: "POST",
        body: JSON.stringify({
          run_date: "2026-12-03",
          run_mode: "cloud",
          force: true,
          jobs: [],
          source_logs: [],
        }),
      }),
      env,
      { announceFn: okAnnounce },
    );
    expect(retryRes.status).toBe(200);
    expect(await retryRes.json()).toEqual({
      inserted_jobs: 0,
      dedup_skipped: 0,
      announced_guilds: 1,
    });
    expect(okAnnounce).toHaveBeenCalledTimes(1);

    // 3. Failed local_catchup source keeps needs_local_catchup = 1
    await handleInternalRequest(
      authedRequest("/api/internal/ingest", {
        method: "POST",
        body: JSON.stringify({
          run_date: "2026-12-03",
          run_mode: "local_catchup",
          jobs: [],
          source_logs: [
            {
              role_slug: "ui-ux-design",
              source_name: "glints",
              tier: 2,
              status: "blocked",
              raw_fetched: 0,
              matched_role: 0,
              dedup_skipped: 0,
              newly_added: 0,
              needs_local_catchup: 1,
              error_summary: "Still blocked",
            },
          ],
        }),
      }),
      env,
    );
    const pendingStill = await handleInternalRequest(
      authedRequest("/api/internal/pending-catchup?date=2026-12-03", { method: "GET" }),
      env,
    );
    const pendingData = (await pendingStill.json()) as { pending_sources: string[] };
    expect(pendingData.pending_sources).toEqual(["glints"]);

    // 4. HTTP 400, 404, 405 enforcement
    const notFoundRes = await handleInternalRequest(
      authedRequest("/api/internal/nonexistent", { method: "GET" }),
      env,
    );
    expect(notFoundRes.status).toBe(404);

    const methodNotAllowedRes = await handleInternalRequest(
      authedRequest("/api/internal/sources", { method: "POST" }),
      env,
    );
    expect(methodNotAllowedRes.status).toBe(405);

    const badIngestRes = await handleInternalRequest(
      authedRequest("/api/internal/ingest", {
        method: "POST",
        body: JSON.stringify({ run_date: "2026-12-03", run_mode: "manual", jobs: [], source_logs: [] }),
      }),
      env,
    );
    expect(badIngestRes.status).toBe(400);
  });

  it("daily-lock guard preserves 20-cap jobs and daily_source_logs when backup cloud run hits already_completed_today", async () => {
    const db = createTestD1();
    const env = makeEnv(db);

    const twentyJobs = Array.from({ length: 20 }, (_, idx) => {
      const n = idx + 1;
      return makeJobPayload({
        id: `cap-job-${n}`,
        role_slug: "ui-ux-design",
        company: `CapCo-${n}`,
        title: `Product Designer ${n}`,
        apply_url: `https://boards.greenhouse.io/capco/jobs/${n}`,
        normalized_url: `https://boards.greenhouse.io/capco/jobs/${n}`,
        fingerprint: `capco-${n}::product designer ${n}`,
      });
    });

    const firstRes = await handleInternalRequest(
      authedRequest("/api/internal/ingest", {
        method: "POST",
        body: JSON.stringify({
          run_date: "2026-12-03",
          run_mode: "cloud",
          jobs: twentyJobs,
          source_logs: [
            {
              role_slug: "ui-ux-design",
              source_name: "greenhouse:capco",
              tier: 1,
              status: "ok",
              raw_fetched: 25,
              matched_role: 25,
              dedup_skipped: 0,
              newly_added: 20,
              needs_local_catchup: 0,
              error_summary: null,
            },
          ],
        }),
      }),
      env,
    );
    expect(firstRes.status).toBe(200);
    expect(await firstRes.json()).toEqual({
      inserted_jobs: 20,
      dedup_skipped: 0,
      announced_guilds: 0,
    });

    // Backup cron triggers second cloud ingest without force -> must skip & keep 20 jobs + newly_added = 20
    const backupRes = await handleInternalRequest(
      authedRequest("/api/internal/ingest", {
        method: "POST",
        body: JSON.stringify({
          run_date: "2026-12-03",
          run_mode: "cloud",
          jobs: [
            makeJobPayload({
              id: "cap-overflow-21",
              role_slug: "ui-ux-design",
              company: "CapCo-21",
              title: "Product Designer 21",
              apply_url: "https://boards.greenhouse.io/capco/jobs/21",
              normalized_url: "https://boards.greenhouse.io/capco/jobs/21",
              fingerprint: "capco-21::product designer 21",
            }),
          ],
          source_logs: [
            {
              role_slug: "ui-ux-design",
              source_name: "greenhouse:capco",
              tier: 1,
              status: "ok",
              raw_fetched: 25,
              matched_role: 25,
              dedup_skipped: 20,
              newly_added: 0,
              needs_local_catchup: 0,
              error_summary: null,
            },
          ],
        }),
      }),
      env,
    );
    expect(backupRes.status).toBe(200);
    expect(await backupRes.json()).toEqual({
      inserted_jobs: 0,
      dedup_skipped: 0,
      announced_guilds: 0,
      skipped: true,
      reason: "already_completed_today",
    });

    const cloudJobCount = await db
      .prepare("SELECT COUNT(*) AS cnt FROM jobs WHERE role_slug = 'ui-ux-design' AND date_found = '2026-12-03' AND ingest_mode = 'cloud'")
      .first<number>("cnt");
    expect(cloudJobCount).toBe(20);

    const logRow = await db
      .prepare("SELECT newly_added FROM daily_source_logs WHERE run_date = '2026-12-03' AND source_name = 'greenhouse:capco'")
      .first<{ newly_added: number }>();
    expect(logRow?.newly_added).toBe(20);
  });

  it("seed stores priority on new roles, preserves admin is_active & priority overrides on re-seed, and sources/pending-catchup return priority", async () => {
    const db = createTestD1();
    const env = makeEnv(db);

    const res1 = await handleInternalRequest(
      authedRequest("/api/internal/seed", {
        method: "POST",
        body: JSON.stringify({
          roles: [
            {
              slug: "android-engineer",
              display_name: "Android Engineer",
              keywords: ["android engineer"],
              exclude_keywords: [],
              queries: ["Android Engineer"],
              sort_order: 3,
              priority: 10,
            },
          ],
          sources: [],
        }),
      }),
      env,
    );
    expect(res1.status).toBe(200);

    // Simulate admin overriding is_active = 0 and priority = 15
    await db
      .prepare("UPDATE roles SET is_active = 0, priority = 15 WHERE slug = 'android-engineer'")
      .run();

    // Re-seed should update keywords/display_name/sort_order without overwriting is_active or priority
    const res2 = await handleInternalRequest(
      authedRequest("/api/internal/seed", {
        method: "POST",
        body: JSON.stringify({
          roles: [
            {
              slug: "android-engineer",
              display_name: "Android Engineer (Updated)",
              keywords: ["android engineer", "kotlin android"],
              exclude_keywords: [],
              queries: ["Android Engineer"],
              sort_order: 5,
              priority: 10,
            },
            {
              slug: "devops",
              display_name: "DevOps",
              keywords: ["devops engineer"],
              exclude_keywords: [],
              queries: ["DevOps Engineer"],
              sort_order: 6,
              priority: 30,
            },
          ],
          sources: [],
        }),
      }),
      env,
    );
    expect(res2.status).toBe(200);

    const row = await db
      .prepare("SELECT display_name, is_active, priority, sort_order FROM roles WHERE slug = 'android-engineer'")
      .first<{ display_name: string; is_active: number; priority: number; sort_order: number }>();
    expect(row).toEqual({
      display_name: "Android Engineer (Updated)",
      is_active: 0,
      priority: 15,
      sort_order: 5,
    });

    const sourcesRes = await handleInternalRequest(
      authedRequest("/api/internal/sources?date=2026-12-08", { method: "GET" }),
      env,
    );
    const sourcesBody = (await sourcesRes.json()) as { roles: Array<{ slug: string; priority: number; sort_order: number }> };
    expect(sourcesBody.roles).toEqual([
      {
        slug: "devops",
        display_name: "DevOps",
        keywords: ["devops engineer"],
        exclude_keywords: [],
        queries: ["DevOps Engineer"],
        sort_order: 6,
        priority: 30,
      },
    ]);

    const catchupRes = await handleInternalRequest(
      authedRequest("/api/internal/pending-catchup?date=2026-12-08", { method: "GET" }),
      env,
    );
    const catchupBody = (await catchupRes.json()) as { roles: Array<{ slug: string; priority: number; sort_order: number }> };
    expect(catchupBody.roles).toEqual(sourcesBody.roles);
  });
});
