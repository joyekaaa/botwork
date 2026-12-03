import { describe, expect, it } from "vitest";
import { createTestD1 } from "./helpers/d1-sqlite";

describe("0001_initial D1 migration", () => {
  it("creates all 10 tables and 4 composite idx_jobs_approved_* indexes", async () => {
    const db = createTestD1();

    const tablesRes = await db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      )
      .all<{ name: string }>();

    const tableNames = tablesRes.results.map((r) => r.name);
    expect(tableNames).toEqual([
      "daily_runs",
      "daily_source_logs",
      "guilds",
      "jobs",
      "roles",
      "seen_fingerprints",
      "source_candidates",
      "sources_registry",
      "user_bookmarks",
      "user_filter_state",
    ]);

    const indexesRes = await db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_jobs_approved_%' ORDER BY name",
      )
      .all<{ name: string }>();

    const indexNames = indexesRes.results.map((r) => r.name);
    expect(indexNames).toEqual([
      "idx_jobs_approved_role_date",
      "idx_jobs_approved_role_exp",
      "idx_jobs_approved_role_mode",
      "idx_jobs_approved_role_salary",
    ]);
  });

  it("enforces UNIQUE(normalized_url, role_slug) and UNIQUE(fingerprint, role_slug) on jobs", async () => {
    const db = createTestD1();

    await db
      .prepare(
        `INSERT INTO roles (slug, display_name, keywords_json, exclude_keywords_json, queries_json)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .bind("ui-ux-design", "UI/UX & Product Design", "[]", "[]", "[]")
      .run();

    await db
      .prepare(
        `INSERT INTO roles (slug, display_name, keywords_json, exclude_keywords_json, queries_json)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .bind("business-analyst", "Business Analyst", "[]", "[]", "[]")
      .run();

    await db
      .prepare(
        `INSERT INTO jobs (
           id, role_slug, source, company, title, location,
           work_mode, employment_type, seniority,
           apply_url, normalized_url, fingerprint,
           date_posted, date_found, ingest_mode, approval_status
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        "job-1",
        "ui-ux-design",
        "greenhouse",
        "Acme",
        "Product Designer",
        "Jakarta, Indonesia",
        "hybrid",
        "full_time",
        "mid",
        "https://boards.greenhouse.io/acme/jobs/1",
        "https://boards.greenhouse.io/acme/jobs/1",
        "acme::product designer",
        "2026-12-03",
        "2026-12-03",
        "cloud",
        "approved",
      )
      .run();

    // Same normalized_url + same role_slug must fail
    await expect(
      db
        .prepare(
          `INSERT INTO jobs (
             id, role_slug, source, company, title, location,
             apply_url, normalized_url, fingerprint, date_found
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          "job-2",
          "ui-ux-design",
          "greenhouse",
          "Acme",
          "Product Designer II",
          "Jakarta",
          "https://boards.greenhouse.io/acme/jobs/1",
          "https://boards.greenhouse.io/acme/jobs/1",
          "acme::product designer ii",
          "2026-12-03",
        )
        .run(),
    ).rejects.toThrow();

    // Same fingerprint + same role_slug must fail
    await expect(
      db
        .prepare(
          `INSERT INTO jobs (
             id, role_slug, source, company, title, location,
             apply_url, normalized_url, fingerprint, date_found
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          "job-3",
          "ui-ux-design",
          "lever",
          "Acme",
          "Product Designer",
          "Jakarta",
          "https://jobs.lever.co/acme/2",
          "https://jobs.lever.co/acme/2",
          "acme::product designer",
          "2026-12-03",
        )
        .run(),
    ).rejects.toThrow();

    // Same normalized_url + different role_slug is allowed
    const diffRole = await db
      .prepare(
        `INSERT INTO jobs (
           id, role_slug, source, company, title, location,
           apply_url, normalized_url, fingerprint, date_found
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        "job-4",
        "business-analyst",
        "greenhouse",
        "Acme",
        "Product Designer",
        "Jakarta",
        "https://boards.greenhouse.io/acme/jobs/1",
        "https://boards.greenhouse.io/acme/jobs/1",
        "acme::product designer",
        "2026-12-03",
      )
      .run();
    expect(diffRole.success).toBe(true);
  });

  it("enforces CHECK(approval_status IN ('approved','pending','rejected','draft'))", async () => {
    const db = createTestD1();

    await db
      .prepare(
        `INSERT INTO roles (slug, display_name, keywords_json, exclude_keywords_json, queries_json)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .bind("ui-ux-design", "UI/UX & Product Design", "[]", "[]", "[]")
      .run();

    const validStatuses = ["approved", "pending", "rejected", "draft"] as const;
    for (const status of validStatuses) {
      const res = await db
        .prepare(
          `INSERT INTO jobs (
             id, role_slug, source, company, title, location,
             apply_url, normalized_url, fingerprint, date_found, approval_status
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          `job-${status}`,
          "ui-ux-design",
          "manual",
          "Co",
          `Role ${status}`,
          "Indonesia",
          `https://example.com/${status}`,
          `https://example.com/${status}`,
          `co::role ${status}`,
          "2026-12-03",
          status,
        )
        .run();
      expect(res.success).toBe(true);
    }

    await expect(
      db
        .prepare(
          `INSERT INTO jobs (
             id, role_slug, source, company, title, location,
             apply_url, normalized_url, fingerprint, date_found, approval_status
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          "job-invalid",
          "ui-ux-design",
          "manual",
          "Co",
          "Role invalid",
          "Indonesia",
          "https://example.com/invalid",
          "https://example.com/invalid",
          "co::role invalid",
          "2026-12-03",
          "archived",
        )
        .run(),
    ).rejects.toThrow();
  });

  it("supports D1 batch() atomicity and first(colName)", async () => {
    const db = createTestD1();

    await db.batch([
      db
        .prepare(
          `INSERT INTO roles (slug, display_name, keywords_json) VALUES (?, ?, ?)`,
        )
        .bind("ui-ux-design", "UI/UX & Product Design", '["product designer"]'),
      db
        .prepare(
          `INSERT INTO guilds (guild_id, guild_name, is_admin_guild, is_active) VALUES (?, ?, ?, ?)`,
        )
        .bind("guild-1", "Admin Guild", 1, 1),
    ]);

    const name = await db
      .prepare("SELECT display_name FROM roles WHERE slug = ?")
      .bind("ui-ux-design")
      .first<string>("display_name");
    expect(name).toBe("UI/UX & Product Design");

    // Failed statement inside batch rolls back earlier statements in the same batch
    await expect(
      db.batch([
        db
          .prepare(
            `INSERT INTO guilds (guild_id, guild_name, is_admin_guild, is_active) VALUES (?, ?, ?, ?)`,
          )
          .bind("guild-2", "Should Rollback", 0, 1),
        db
          .prepare(
            `INSERT INTO sources_registry (adapter, slug_or_key, display_name, tier) VALUES (?, ?, ?, ?)`,
          )
          .bind("greenhouse", "x", "Invalid Tier", 99),
      ]),
    ).rejects.toThrow();

    const rolledBack = await db
      .prepare("SELECT guild_id FROM guilds WHERE guild_id = ?")
      .bind("guild-2")
      .first();
    expect(rolledBack).toBeNull();
  });
});
