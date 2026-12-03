# Job Radar Discord Bot & Universal Job Sources Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `superpowers:subagent-driven-development` (recommended) or `superpowers:executing-plans` to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add universal job sources (`idnremote.com` + public startup Google Sheet XLSX + Scrapling Adaptive `Selector`) to personal `career-copilot`, and build the standalone Rp 0 `job-radar-discord` system (Cloudflare Workers + D1 Ephemeral Discord Bot + Python GitHub Actions & Local Windows Catch-Up Scraper).

**Architecture:** Polyglot split in a standalone repo (`C:\Users\joy\.gemini\antigravity\scratch\job-radar-discord`) with a TypeScript Cloudflare Worker + D1 handling Discord HTTP Interactions, SSRF-safe `/upload-loker` Source Analyzer, internal scraper APIs, and precision Cron triggers; paired with a Python scraper (`--mode seed | cloud | local-catchup`) using `httpx` + Scrapling's adaptive `Selector` parser (and existing `python-jobspy` for Tier 2 best-effort/local catch-up). Shared universal adapters (`idnremote.com`, Google Sheet XLSX) are also added cleanly to `C:\Users\joy\Downloads\career-copilot`.

**Tech Stack:** TypeScript, Cloudflare Workers, Cloudflare D1 (SQLite), Wrangler, Vitest + Node `node:sqlite` D1 test harness; Python 3.13, `httpx`, `scrapling` (Core `Selector` only), `beautifulsoup4`, `pyyaml`, `python-jobspy`, `pytest`; GitHub Actions; Windows PowerShell Task Scheduler.

**Spec:** [2026-12-01-job-radar-discord-design.md](file:///C:/Users/joy/.gemini/antigravity/brain/86d30dbe-a793-4456-a45d-639a96cb893e/2026-12-01-job-radar-discord-design.md) *(copied into `docs/superpowers/specs/2026-12-01-job-radar-discord-design.md` in Task 2)*

## Global Constraints

- **Zero anti-bot/CAPTCHA bypass:** NEVER import or use `StealthyFetcher`, `StealthySession`, or any Cloudflare Turnstile/CAPTCHA bypass. Use `httpx` + `scrapling.parser.Selector` (core adaptive parser) only; if a source returns 403/429/CAPTCHA/challenge, stop gracefully and log `status = 'blocked'`.
- **Minimalist Discord UI:** Zero stickers, zero decorative emoji clutter in embeds, labels, or buttons. Use clean typography, `·` / `|` separators, bold labels, and plain text buttons (`Cari & Filter`, `Simpan`, `Kirim ke DM`, `Log Sumber`, `Prev`, `Next`, `Ubah Filter`, `Isi Detail Manual`, `Approve Loker`, `Tolak`).
- **Direct job links in list view:** Every job item in State B (paginated list) MUST include a direct clickable markdown link to `apply_url` so users can open/apply without entering State C first.
- **Rp 0 Free Tier limits:** Stay within Cloudflare D1 (500 MB/DB, 5M reads/day, 100k writes/day) via composite indexes + 60/90/180-day auto-pruning; stay within CF Workers Free (10 ms CPU, 50 subrequests/req); stay within GitHub Actions Free (2,000 min/month).
- **Private Multi-Server & Ephemeral privacy:** `Public Bot = OFF` + D1 `guilds.is_active = 1` allowlist; all user browsing, filtering, bookmarks, and `/upload-loker` replies use `flags: 64` (Ephemeral).
- **Secrets hygiene:** Never commit tokens/keys or `career-copilot`'s `master_profile.yaml` / `tracker.csv`. All `/api/internal/*` endpoints verify `INTERNAL_API_TOKEN` via constant-time comparison.
- **TDD & Node 26 compatibility:** Every task follows Red -> Green -> Refactor. Worker D1 tests run in Vitest using Node's native `node:sqlite` (`DatabaseSync`, built into Node 26.5) behind a thin D1 interface shim so tests execute real SQLite migrations/indexes deterministically without Workerd/Node-version friction.

## Review Focus

1. **Weekend & Pre-09:00 WIB Default Query (`Batch Terakhir`):** When a user invokes `/loker` on Saturday/Sunday or Monday at 08:30 WIB, `date_window_days = 0` anchors to `MAX(run_date)` in `daily_runs` (e.g., Friday's batch + Friday's `daily_source_logs`) instead of returning 0 jobs -> pinned in **Task 3**.
2. **Discord Modal Prohibition After `DEFERRED` Reply (`/upload-loker`):** Unparseable URLs (LinkedIn Post, Threads, login-walled pages) cannot return a Modal directly after `DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE`; the Worker returns an ephemeral `[Isi Detail Manual]` button that opens the Modal on click and saves a `pending` job -> pinned in **Task 6**.
3. **SSRF Redirect Hop Bypass (`/upload-loker`):** A public `https://` URL returning HTTP 302 to `http://127.0.0.1` or `http://169.254.169.254` must be rejected by validating every hop manually (`redirect: 'manual'`, max 3 hops, rejecting raw/private/loopback IPs and non-HTTPS schemes) -> pinned in **Task 5**.
4. **Bookmark Preservation & Anti-Reingest During 60-Day Auto-Pruning:** Pruning deletes `jobs` > 60 days old ONLY when not present in `user_bookmarks`, while retaining `seen_fingerprints` for 180 days so pruned jobs are never re-inserted as new -> pinned in **Task 3**.
5. **Expired `idnremote.com` Entries & Missing XLSX Hyperlinks in Google Sheet:** `idnremote.com` items with `vacancy_status != 'published'` or past `expires_at` are skipped; Google Sheet rows lacking a `G` column hyperlink fall back cleanly (skip or use company domain) without failing the sheet fetch -> pinned in **Task 1** & **Task 8**.

---

## Track A: Universal Job Sources Sync for Personal `career-copilot`

### Task 1: Add `idnremote.com`, Public Google Sheet XLSX & Scrapling Adaptive Helper to `career-copilot`

**Files:**
- Modify: `C:\Users\joy\Downloads\career-copilot\requirements.txt`
- Modify: `C:\Users\joy\Downloads\career-copilot\config.yaml`
- Modify: `C:\Users\joy\Downloads\career-copilot\src\sources.py`
- Test: `C:\Users\joy\Downloads\career-copilot\tests\test_sources.py`

**Interfaces:**
- Consumes: `JobPosting` (`src/models.py`), `detect_region`, `strip_html` (`src/sources.py`).
- Produces:
  - `fetch_idnremote_jobs(client: httpx.Client, url: str = "https://idnremote.com/", now_utc: datetime | None = None) -> list[JobPosting]`
  - `fetch_gsheet_directory_jobs(client: httpx.Client, sheet_id: str, gid: str) -> list[JobPosting]`
  - `collect_all_jobs(...)` wired to `sources.idnremote` and `sources.gsheet_directories` in `config.yaml`.

- [ ] **Step 1: Write failing tests in `C:\Users\joy\Downloads\career-copilot\tests\test_sources.py`**

Add tests `test_fetch_idnremote_jobs_parses_published_and_skips_expired` and `test_fetch_gsheet_directory_jobs_extracts_xlsx_hyperlinks_and_handles_missing_links`:
- Mock `https://idnremote.com/` HTML containing two PocketBase dehydrated JS vacancy objects (`collectionName:"vacancies"`, unquoted keys: `apply_payload`, `company_name`, `company_location`, `title`, `desc_plain`, `published_at`, `expires_at`, `id`, `vacancy_status`): one `published` with future `expires_at` (`2026-12-25`), one expired (`2026-11-01`) or `draft`. Assert only the active published job is returned with `source == "idnremote"`, `is_remote is True`, `url == apply_payload`, and `date_posted == "2026-11-25"`.
- Build an in-memory minimal `.xlsx` zip (`xl/sharedStrings.xml`, `xl/worksheets/sheet1.xml` with header row `Company`, `Role examples`, `Locations / eligibility`, `Public email`, `Careers / apply` + `<hyperlinks><hyperlink r:id="rId1" ref="G10"/></hyperlinks>`, and `xl/worksheets/_rels/sheet1.xml.rels` mapping `rId1 -> https://jobs.ashbyhq.com/every-io/`). Include 1 row with semicolon-separated roles `"Product Designer; Backend Engineer"` and hyperlink, plus 1 row with missing hyperlink. Assert `fetch_gsheet_directory_jobs` returns 2 `JobPosting` items with `url == "https://jobs.ashbyhq.com/every-io/"`, `source == "gsheet"`, and does not crash on the row lacking a hyperlink.
- Verify `collect_all_jobs` invokes both when enabled in config.

- [ ] **Step 2: Run tests to verify they fail**

Run: `C:\Users\joy\Downloads\career-copilot\.venv\Scripts\python.exe -m pytest C:\Users\joy\Downloads\career-copilot\tests\test_sources.py -k "idnremote or gsheet" -v`
Expected: FAIL (`ImportError: cannot import name 'fetch_idnremote_jobs'`).

- [ ] **Step 3: Add `scrapling` (core only) to `requirements.txt`, implement both adapters & config entries**

- Add `scrapling>=0.3.0` (core parser only, no `[fetchers]` / no browser download) to `C:\Users\joy\Downloads\career-copilot\requirements.txt` and install in `.venv`.
- In `C:\Users\joy\Downloads\career-copilot\src\sources.py`:
  - Add helper `_parse_html_selector(html_text: str)` using `scrapling.parser.Selector` (with graceful fallback to `BeautifulSoup` if needed) for resilient CSS extraction on HTML boards (`fetch_halodesigners_jobs`, `fetch_remotejobify_jobs`).
  - Implement `fetch_idnremote_jobs(client, url="https://idnremote.com/", now_utc=None) -> list[JobPosting]`: parse JS object blocks containing `collectionName:"vacancies"`, filter `vacancy_status == "published"` and non-expired `expires_at`, emit `JobPosting(job_id=f"idnremote-{id}", source="idnremote", ..., is_remote=True, region="indonesia")`.
  - Implement `fetch_gsheet_directory_jobs(client, sheet_id, gid) -> list[JobPosting]`: fetch `https://docs.google.com/spreadsheets/d/{sheet_id}/export?format=xlsx&gid={gid}`, parse `sharedStrings.xml`, `sheet1.xml` cells + `<hyperlink ref="..." r:id="..."/>`, and `sheet1.xml.rels` using stdlib `zipfile` + `xml.etree.ElementTree`, split `Role examples` on `;`, emit one `JobPosting` per role using the resolved `Careers / apply` hyperlink (skipping rows with no valid `https://` link).
  - Wire `idnremote` and `gsheet_directories` inside `collect_all_jobs`.
- In `C:\Users\joy\Downloads\career-copilot\config.yaml`: enable `idnremote` (`url: "https://idnremote.com/"`) and `gsheet_directories` (`sheet_id: "1X2Q1iSeAne_MUgziNt9Q7tzaciNszLyxS2n3faPCK-8"`, `gid: "636614546"`).

- [ ] **Step 4: Run full `career-copilot` test suite**

Run: `C:\Users\joy\Downloads\career-copilot\.venv\Scripts\python.exe -m pytest C:\Users\joy\Downloads\career-copilot\tests -v`
Expected: ALL tests PASS (zero regressions).

- [ ] **Step 5: Commit in `career-copilot`**

```bash
git -C "C:\Users\joy\Downloads\career-copilot" add requirements.txt config.yaml src/sources.py tests/test_sources.py
git -C "C:\Users\joy\Downloads\career-copilot" commit -m "feat: add idnremote, public gsheet xlsx directory, and scrapling selector helper"
```

---

## Track B: New Standalone Repo — Cloudflare Worker + D1 + Discord Bot (`worker/`)

### Task 2: Bootstrap Standalone Repo, Docs, D1 Migration (`0001_initial.sql`), & `node:sqlite` D1 Test Harness

**Files:**
- Create: `C:\Users\joy\.gemini\antigravity\scratch\job-radar-discord\.gitignore`
- Create: `C:\Users\joy\.gemini\antigravity\scratch\job-radar-discord\GLOSSARY.md`
- Create: `C:\Users\joy\.gemini\antigravity\scratch\job-radar-discord\docs\adr\0001-polyglot-cloudflare-d1-architecture.md`
- Create: `C:\Users\joy\.gemini\antigravity\scratch\job-radar-discord\docs\superpowers\specs\2026-12-01-job-radar-discord-design.md` (copy of approved design doc)
- Create: `C:\Users\joy\.gemini\antigravity\scratch\job-radar-discord\worker\package.json`
- Create: `C:\Users\joy\.gemini\antigravity\scratch\job-radar-discord\worker\tsconfig.json`
- Create: `C:\Users\joy\.gemini\antigravity\scratch\job-radar-discord\worker\wrangler.toml`
- Create: `C:\Users\joy\.gemini\antigravity\scratch\job-radar-discord\worker\vitest.config.ts`
- Create: `C:\Users\joy\.gemini\antigravity\scratch\job-radar-discord\worker\migrations\0001_initial.sql`
- Create: `C:\Users\joy\.gemini\antigravity\scratch\job-radar-discord\worker\src\db\types.ts`
- Create: `C:\Users\joy\.gemini\antigravity\scratch\job-radar-discord\worker\tests\helpers\d1-sqlite.ts`
- Test: `C:\Users\joy\.gemini\antigravity\scratch\job-radar-discord\worker\tests\migration.test.ts`

**Interfaces:**
- Produces:
  - `Env` interface (`DB: D1Database`, `DISCORD_PUBLIC_KEY`, `DISCORD_BOT_TOKEN`, `DISCORD_APPLICATION_ID`, `OWNER_DISCORD_ID`, `INTERNAL_API_TOKEN`, `GITHUB_DISPATCH_TOKEN`, `GITHUB_REPO`) in `worker/src/db/types.ts`
  - All 10 D1 tables + composite indexes in `worker/migrations/0001_initial.sql`
  - `createTestD1(): D1Database` (backed by `node:sqlite` `DatabaseSync(":memory:")` running `0001_initial.sql`) in `worker/tests/helpers/d1-sqlite.ts`

- [ ] **Step 1: Initialize git repo, docs (`GLOSSARY.md`, ADR-0001, copied spec), and Worker toolchain (`package.json`, `tsconfig.json`, `wrangler.toml`, `vitest.config.ts`)**

- `worker/package.json`: devDependencies `typescript`, `vitest`, `@cloudflare/workers-types`, `wrangler` (zero runtime npm bloat — native Web Crypto Ed25519 + Fetch API!).
- `worker/wrangler.toml`: D1 binding `DB`, cron triggers `["0 2 * * 1-5", "0 19 * * *"]`, `compatibility_date = "2026-01-01"`.
- Run `npm install` inside `worker/`.

- [ ] **Step 2: Write failing migration test `worker/tests/migration.test.ts`**

Test that applying `0001_initial.sql` via `createTestD1()` creates all 10 tables (`roles`, `sources_registry`, `jobs`, `source_candidates`, `seen_fingerprints`, `daily_runs`, `daily_source_logs`, `guilds`, `user_bookmarks`, `user_filter_state`), all 4 composite `idx_jobs_approved_*` indexes, enforces `UNIQUE(normalized_url, role_slug)` and `CHECK(approval_status IN ('approved','pending','rejected'))`.

- [ ] **Step 3: Run test to verify failure**

Run: `npm --prefix "C:\Users\joy\.gemini\antigravity\scratch\job-radar-discord\worker" test -- tests/migration.test.ts`
Expected: FAIL (missing `0001_initial.sql` / helper).

- [ ] **Step 4: Implement `0001_initial.sql`, `types.ts`, and `tests/helpers/d1-sqlite.ts`**

- Implement the exact 10 tables & composite indexes specified in Spec Section 5.3.
- Implement `createTestD1()` supporting `prepare(sql).bind(...params).all()/.first()/.run()`, `batch(stmts)`, and `exec(sql)` on `node:sqlite` `DatabaseSync`.

- [ ] **Step 5: Run test to verify pass & commit**

Run: `npm --prefix "C:\Users\joy\.gemini\antigravity\scratch\job-radar-discord\worker" test -- tests/migration.test.ts`
Expected: PASS. Commit as `"chore: bootstrap job-radar-discord repo, docs, and D1 migration"`.

---

### Task 3: D1 Query Engine, Inclusive Filters, `Batch Terakhir` Anchoring & Auto-Pruning

**Files:**
- Create: `C:\Users\joy\.gemini\antigravity\scratch\job-radar-discord\worker\src\db\queries.ts`
- Test: `C:\Users\joy\.gemini\antigravity\scratch\job-radar-discord\worker\tests\queries.test.ts`

**Interfaces:**
- Consumes: `worker/src/db/types.ts`, `createTestD1()`.
- Produces (in `worker/src/db/queries.ts`):
  - `getActiveRoles(db: D1Database): Promise<RoleRow[]>`
  - `getOrInitFilterState(db: D1Database, userId: string, defaultRoleSlug: string): Promise<UserFilterState>`
  - `saveFilterState(db: D1Database, state: UserFilterState): Promise<void>`
  - `getLatestRunDate(db: D1Database): Promise<string | null>`
  - `queryFilteredJobs(db: D1Database, filter: UserFilterState, page: number, pageSize?: number): Promise<{ jobs: JobRow[]; total: number; effectiveDate: string | null }>`
  - `getSourceLogsForRole(db: D1Database, roleSlug: string, runDate: string): Promise<SourceLogRow[]>`
  - `toggleBookmark(db: D1Database, userId: string, jobId: string): Promise<boolean>`
  - `getUserBookmarks(db: D1Database, userId: string, page: number, pageSize?: number): Promise<{ jobs: JobRow[]; total: number }>`
  - `pruneExpiredData(db: D1Database, todayIso: string): Promise<{ deletedJobs: number; deletedLogs: number; deletedFingerprints: number }>`

- [ ] **Step 1: Write failing tests in `worker/tests/queries.test.ts`**

Include tests pinning **Review Focus #1 & #4** plus all spec filter semantics:
1. `test_only_approved_jobs_returned`: `pending` and `rejected` jobs never appear in `queryFilteredJobs`.
2. `test_weekend_batch_terakhir_anchors_to_latest_daily_run`: With `daily_runs.run_date = '2026-12-04'` (Friday) and `date_window_days = 0`, querying on Sunday `2026-12-06` returns Friday's jobs and `effectiveDate == '2026-12-04'`.
3. `test_multi_select_work_mode_and_employment_type_logic`: `work_modes = ['remote', 'hybrid']` + `employment_types = ['full_time']` uses `OR` within category and `AND` across categories.
4. `test_inclusive_salary_filter_keeps_undisclosed_and_strict_disclosed_only`: `salary_min_idr = 10_000_000` keeps `NULL` and `12_000_000`, excludes `8_000_000`; `salary_disclosed_only = 1` excludes `NULL`.
5. `test_inclusive_experience_range_overlap_and_seniority_fallback`: bucket `1-3` matches `exp_min=2, exp_max=5` (overlap), keeps `exp_min=NULL, seniority='unknown'`, excludes `exp_min=NULL, seniority='senior'` for bucket `0-1`.
6. `test_prune_expired_data_preserves_bookmarked_jobs_and_keeps_180d_fingerprints`: jobs > 60d old are deleted UNLESS present in `user_bookmarks`; `daily_source_logs` > 90d deleted; `seen_fingerprints` < 180d preserved, > 180d deleted.

- [ ] **Step 2: Run tests to verify failure**

Run: `npm --prefix "C:\Users\joy\.gemini\antigravity\scratch\job-radar-discord\worker" test -- tests/queries.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `worker/src/db/queries.ts`**

Build parameterized SQL queries leveraging the composite `idx_jobs_approved_*` indexes (zero string interpolation of user input).

- [ ] **Step 4: Run tests to verify pass & commit**

Run: `npm --prefix "C:\Users\joy\.gemini\antigravity\scratch\job-radar-discord\worker" test -- tests/queries.test.ts`
Expected: PASS. Commit as `"feat(worker): add indexed D1 query engine, inclusive filters, and retention pruning"`.

---

### Task 4: Internal Scraper API (`/api/internal/*`) & Cloudflare Cron Triggers

**Files:**
- Create: `C:\Users\joy\.gemini\antigravity\scratch\job-radar-discord\worker\src\api\internal.ts`
- Create: `C:\Users\joy\.gemini\antigravity\scratch\job-radar-discord\worker\src\cron.ts`
- Test: `C:\Users\joy\.gemini\antigravity\scratch\job-radar-discord\worker\tests\internal-api.test.ts`

**Interfaces:**
- Consumes: `Env`, `queries.ts` (`pruneExpiredData`), `discord/rest.ts` (`announceDailySummary` callback injected for clean testing).
- Produces:
  - `handleInternalRequest(req: Request, env: Env, deps?: { announceFn?: (env: Env, summary: DailyAnnouncementSummary) => Promise<number> }): Promise<Response>`
    - `GET /api/internal/sources` -> `{ roles, sources, seen_hashes }`
    - `POST /api/internal/seed` -> idempotently seeds `roles` and `sources_registry` from scraper YAML
    - `POST /api/internal/ingest` -> transactional D1 upsert for `cloud` (<=20/role + 1x guild announcement) and `local_catchup` (<=10 bonus/role + updates `daily_source_logs` to `ok_local_catchup`, `needs_local_catchup = 0`, NO second announcement)
    - `GET /api/internal/pending-catchup?date=YYYY-MM-DD` -> `{ run_date, pending_sources, roles, seen_hashes }`
  - `handleScheduled(event: ScheduledController, env: Env, fetchFn?: typeof fetch): Promise<void>` (`"0 2 * * 1-5"` dispatches GitHub workflow; `"0 19 * * *"` calls `pruneExpiredData`).

- [ ] **Step 1: Write failing tests in `worker/tests/internal-api.test.ts`**

Assert:
- Missing/invalid Bearer token returns `401` (using constant-time comparison).
- `POST /api/internal/seed` populates `roles` and `sources_registry` idempotently.
- `POST /api/internal/ingest` (`run_mode: "cloud"`) inserts jobs with `approval_status = 'approved'`, records `seen_fingerprints`, records `daily_source_logs` (including `needs_local_catchup = 1` for blocked Tier 2), triggers announcement ONCE (re-ingest on same day does not re-announce).
- `GET /api/internal/pending-catchup?date=2026-12-03` returns ONLY sources with `needs_local_catchup = 1`.
- `POST /api/internal/ingest` (`run_mode: "local_catchup"`) enforces max +10 supplemental bonus/role, deduplicates existing fingerprints, updates `daily_source_logs` to `ok_local_catchup` & `needs_local_catchup = 0`, and does NOT trigger `announceFn`.
- `handleScheduled` dispatches GitHub REST API on `"0 2 * * 1-5"` and calls `pruneExpiredData` on `"0 19 * * *"`.

- [ ] **Step 2: Run tests to verify failure**

Run: `npm --prefix "C:\Users\joy\.gemini\antigravity\scratch\job-radar-discord\worker" test -- tests/internal-api.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `worker/src/api/internal.ts` and `worker/src/cron.ts`**

- [ ] **Step 4: Run tests to verify pass & commit**

Run: `npm --prefix "C:\Users\joy\.gemini\antigravity\scratch\job-radar-discord\worker" test -- tests/internal-api.test.ts`
Expected: PASS. Commit as `"feat(worker): add internal scraper ingest/catch-up API and cron triggers"`.

---

### Task 5: SSRF-Safe URL Fetcher & Automatic Source Analyzer (`/upload-loker`)

**Files:**
- Create: `C:\Users\joy\.gemini\antigravity\scratch\job-radar-discord\worker\src\api\analyzer.ts`
- Test: `C:\Users\joy\.gemini\antigravity\scratch\job-radar-discord\worker\tests\analyzer.test.ts`

**Interfaces:**
- Consumes: `D1Database` (`sources_registry` lookup).
- Produces (in `worker/src/api/analyzer.ts`):
  - `validatePublicHttpsUrl(rawUrl: string): { ok: true; url: URL } | { ok: false; reason: string }`
  - `safeFetchText(rawUrl: string, fetchFn?: typeof fetch, opts?: { timeoutMs?: number; maxBytes?: number; maxRedirects?: number }): Promise<{ ok: true; finalUrl: string; status: number; body: string } | { ok: false; reason: string }>`
  - `analyzeSubmittedJobUrl(rawUrl: string, db: D1Database, fetchFn?: typeof fetch): Promise<UrlAnalysisResult>`
    - Returns `{ extractedJob: { title?: string; company?: string; location?: string; description?: string; work_mode?: string } | null; sourceCandidate: { adapter: string; slug: string; displayName: string; configJson: string; probeJobCount: number; alreadyRegistered: boolean } | null; parseBlockedReason?: string }`

- [ ] **Step 1: Write failing tests in `worker/tests/analyzer.test.ts`**

Pin **Review Focus #3** + all supported ATS detections:
1. `test_rejects_ssrf_targets_and_unsafe_redirects`: rejects `http://`, `file://`, `https://127.0.0.1`, `https://localhost`, `https://169.254.169.254`, `https://10.0.0.1`, `https://192.168.1.5`, IPv6 `[::1]`, and a `https://public.example/go` returning `302 Location: http://169.254.169.254/latest/meta-data`.
2. `test_detects_ats_patterns_and_probes_public_api`: detects Greenhouse (`boards.greenhouse.io/gojek/jobs/1`, `job-boards.greenhouse.io/xendit/jobs/2`), Lever (`jobs.lever.co/ninjavan/abc`), Ashby (`jobs.ashbyhq.com/buffer/xyz`), SmartRecruiters (`jobs.smartrecruiters.com/Grab/1`), Workable (`apply.workable.com/ajaib/j/1`), Workday (`*.myworkdayjobs.com/...`), probes public endpoint via mocked `fetchFn`, returns `probeJobCount` and `alreadyRegistered` flag.
3. `test_detects_jsonld_jobposting_and_extracts_metadata`: extracts title, company, location, description from `<script type="application/ld+json">` and flags `adapter = 'jsonld'`.
4. `test_login_wall_or_social_url_returns_manual_only`: `https://www.linkedin.com/posts/...` or `https://www.threads.net/...` or HTTP 403 returns `extractedJob: null`, `sourceCandidate: null`, `parseBlockedReason`.

- [ ] **Step 2: Run tests to verify failure**

Run: `npm --prefix "C:\Users\joy\.gemini\antigravity\scratch\job-radar-discord\worker" test -- tests/analyzer.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `worker/src/api/analyzer.ts`**

Validate every redirect hop manually with `redirect: "manual"`, cap body reads at 512 KB via stream reader, enforce 4s `AbortSignal.timeout`.

- [ ] **Step 4: Run tests to verify pass & commit**

Run: `npm --prefix "C:\Users\joy\.gemini\antigravity\scratch\job-radar-discord\worker" test -- tests/analyzer.test.ts`
Expected: PASS. Commit as `"feat(worker): add SSRF-safe URL probe and ATS/JSON-LD source analyzer"`.

---

### Task 6: Discord Ed25519 Verification, Minimalist Views, 3-State Ephemeral Flow & All Commands

**Files:**
- Create: `C:\Users\joy\.gemini\antigravity\scratch\job-radar-discord\worker\src\discord\verify.ts`
- Create: `C:\Users\joy\.gemini\antigravity\scratch\job-radar-discord\worker\src\discord\rest.ts`
- Create: `C:\Users\joy\.gemini\antigravity\scratch\job-radar-discord\worker\src\discord\views.ts`
- Create: `C:\Users\joy\.gemini\antigravity\scratch\job-radar-discord\worker\src\discord\commands.ts`
- Create: `C:\Users\joy\.gemini\antigravity\scratch\job-radar-discord\worker\src\discord\components.ts`
- Create: `C:\Users\joy\.gemini\antigravity\scratch\job-radar-discord\worker\src\index.ts`
- Create: `C:\Users\joy\.gemini\antigravity\scratch\job-radar-discord\worker\scripts\register-commands.ts`
- Test: `C:\Users\joy\.gemini\antigravity\scratch\job-radar-discord\worker\tests\discord-bot.test.ts`

**Interfaces:**
- Consumes: `db/queries.ts`, `api/internal.ts`, `api/analyzer.ts`, `cron.ts`.
- Produces:
  - Worker default export `{ fetch(req, env, ctx), scheduled(event, env, ctx) }` in `worker/src/index.ts`.
  - Slash commands registered by `worker/scripts/register-commands.ts`: `/loker`, `/saved`, `/sources`, `/upload-loker`, `/setup-channel`, `/admin-sources`, `/admin-delete-job`.
  - Minimalist UI views (`views.ts`): zero decorative emojis/stickers; State B renders direct clickable markdown links `#1 **[Title](apply_url)** — Company` + metadata line (`Location · Work Mode | Exp | Salary | Source`); State C renders `requirements_excerpt` (<= 1,500 chars) + Link button `Apply Sekarang`.

- [ ] **Step 1: Write failing tests in `worker/tests/discord-bot.test.ts`**

Pin **Review Focus #2** + minimalist UI + direct links + private multi-server allowlist + Admin Approval:
1. `test_signature_verification_and_ping`: valid Ed25519 signature (generated via `crypto.subtle.generateKey("Ed25519")`) on `PING` returns `{ type: 1 }`; invalid signature returns `401`.
2. `test_guild_allowlist_blocks_unregistered_server_except_owner_setup`: `/loker` from unregistered guild returns ephemeral refusal; `/setup-channel` from `OWNER_DISCORD_ID` registers guild; `/setup-channel` from non-owner is refused.
3. `test_loker_3_state_ephemeral_flow_has_direct_links_and_minimal_ui`:
   - `/loker` returns `flags: 64` (Ephemeral) with 5 Action Rows (Role select, Multi-select Work Mode/Type `max_values: 3`, Exp select, Salary select, action buttons).
   - Clicking `Tampilkan Loker` returns State B (5 jobs/page), every job line contains `[Title](apply_url)` clickable link, clean text without decorative emojis, and includes `daily_source_logs` summary when < 20 or 0 jobs.
   - Selecting job #1 opens State C with `requirements_excerpt`, Link button (`style: 5`), `Simpan`, `Kirim ke DM`, `Kembali`.
4. `test_upload_loker_unparseable_url_uses_button_to_modal_and_admin_approval`:
   - Non-owner `/upload-loker` with unparseable URL & blank title/company returns `DEFERRED` ACK, follow-up message contains ephemeral button `Isi Detail Manual` (NOT a direct Modal on deferred).
   - Clicking `Isi Detail Manual` returns Modal (`type: 9`); submitting Modal inserts `jobs` with `approval_status = 'pending'` and sends Admin Approval card to Owner's `admin_channel_id`.
   - Owner clicking `Approve Loker + Sumber` flips `jobs.approval_status = 'approved'` and activates `sources_registry` (`is_active = 1`).

- [ ] **Step 2: Run tests to verify failure**

Run: `npm --prefix "C:\Users\joy\.gemini\antigravity\scratch\job-radar-discord\worker" test -- tests/discord-bot.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `verify.ts`, `rest.ts`, `views.ts`, `commands.ts`, `components.ts`, `index.ts`, and `scripts/register-commands.ts`**

Use `ctx.waitUntil(...)` for deferred `/upload-loker` probing so Discord always receives the `DEFERRED` ACK in < 50 ms.

- [ ] **Step 4: Run full Worker test suite & TypeScript typecheck**

Run: `npm --prefix "C:\Users\joy\.gemini\antigravity\scratch\job-radar-discord\worker" test && npm --prefix "C:\Users\joy\.gemini\antigravity\scratch\job-radar-discord\worker" run typecheck`
Expected: ALL tests PASS, 0 TypeScript errors.

- [ ] **Step 5: Commit**

Commit as `"feat(worker): implement Discord HTTP interactions bot, minimalist 3-state ephemeral UI, and admin approval flow"`.

---

## Track C: Python Multi-Source Scraper (`scraper/`), GitHub Actions & Local Catch-Up

### Task 7: Python Scraper Core, Universal Seed Config, Geo-Eligibility & Enricher

**Files:**
- Create: `C:\Users\joy\.gemini\antigravity\scratch\job-radar-discord\scraper\requirements.txt`
- Create: `C:\Users\joy\.gemini\antigravity\scratch\job-radar-discord\scraper\config\roles.yaml`
- Create: `C:\Users\joy\.gemini\antigravity\scratch\job-radar-discord\scraper\config\seed_sources.yaml`
- Create: `C:\Users\joy\.gemini\antigravity\scratch\job-radar-discord\scraper\src\models.py`
- Create: `C:\Users\joy\.gemini\antigravity\scratch\job-radar-discord\scraper\src\dedup.py`
- Create: `C:\Users\joy\.gemini\antigravity\scratch\job-radar-discord\scraper\src\enricher.py`
- Test: `C:\Users\joy\.gemini\antigravity\scratch\job-radar-discord\scraper\tests\test_enricher.py`

**Interfaces:**
- Produces:
  - `RoleConfig`, `RawJob`, `EnrichedJob`, `SourceLog` dataclasses (`src/models.py`)
  - `normalize_url(url: str) -> str`, `make_fingerprint(company: str, title: str) -> str`, `make_seen_hash(norm_url: str, fp: str, role_slug: str) -> str` (`src/dedup.py`)
  - `is_geo_eligible(job: RawJob, work_mode: str) -> bool`
  - `enrich_and_select_for_role(raw_jobs: list[RawJob], role: RoleConfig, seen_hashes: set[str], today: date, cap: int = 20, max_per_company: int = 2) -> tuple[list[EnrichedJob], dict[str, SourceLog]]`

- [ ] **Step 1: Create `requirements.txt`, `roles.yaml`, `seed_sources.yaml`, and write failing tests in `scraper/tests/test_enricher.py`**

- `roles.yaml`: sanitized non-PII copy of `ui-ux-design` (14 keywords) & `business-analyst` (5 keywords, excluding `system analyst`/`systems analyst`/`it system analyst` per role definition, allowing all seniority & internships).
- `seed_sources.yaml`: sanitized non-PII copy of the 25+ ATS company boards & public boards from `career-copilot/config.yaml` PLUS `idnremote.com` and Google Sheet `1X2Q1iSeAne_MUgziNt9Q7tzaciNszLyxS2n3faPCK-8` (gid `636614546`), plus Tier 2 (`jobspy:linkedin`, `jobspy:indeed`, `jobspy:seek`, `glints`, `dealls`).
- Tests assert:
  - Geo-eligibility accepts Indonesia (onsite/hybrid/remote) & Worldwide/APAC/unrestricted Remote, rejects `San Francisco, CA (Onsite)` and `Remote - US Only` / `EU Only` / `UK Only`.
  - Open bot rules DO NOT reject Rp 6 jt salaries, Senior BA, PKWT, or Internships — instead tags them accurately (`seniority`, `employment_type`, `exp_min_years`/`exp_max_years`/`exp_label`, `estimated_monthly_idr`, `salary_display`).
  - Rule-based `requirements_excerpt` extracts Requirements/Qualifications section cleanly and caps at <= 1,500 chars.
  - 30-day `date_posted` cutoff rejects stale jobs (> 30 days old).
  - Cap = 20 fresh jobs/role (max 2/company), overflow jobs are NOT added to returned ingested list, and per-source funnel counters (`raw_fetched`, `matched_role`, `dedup_skipped`, `newly_added`) are accurate even when `newly_added == 0`.

- [ ] **Step 2: Run tests to verify failure**

Run: `pytest scraper/tests/test_enricher.py -v` (using dedicated `scraper/.venv`)
Expected: FAIL.

- [ ] **Step 3: Implement `models.py`, `dedup.py`, and `enricher.py`**

- [ ] **Step 4: Run tests to verify pass & commit**

Run: `pytest scraper/tests/test_enricher.py -v`
Expected: PASS. Commit as `"feat(scraper): add universal seed configs, geo-eligibility, enricher, and per-role quota selector"`.

---

### Task 8: Tier 1 & Tier 2 Adapters (`httpx` + Scrapling Adaptive `Selector` Only)

**Files:**
- Create: `C:\Users\joy\.gemini\antigravity\scratch\job-radar-discord\scraper\src\sources\__init__.py`
- Create: `C:\Users\joy\.gemini\antigravity\scratch\job-radar-discord\scraper\src\sources\ats.py` (Greenhouse, Lever, Ashby, SmartRecruiters, Workable, Workday, JSON-LD)
- Create: `C:\Users\joy\.gemini\antigravity\scratch\job-radar-discord\scraper\src\sources\boards.py` (Kalibrr, Himalayas, HiringCafe, Remotive, RemoteOK, Jobicy, HaloDesigners, Remotejobify, `idnremote.com`, `gsheet_directory` XLSX — using `httpx` + `scrapling.parser.Selector` for HTML parsing)
- Create: `C:\Users\joy\.gemini\antigravity\scratch\job-radar-discord\scraper\src\sources\tier2.py` (`jobspy:linkedin`, `jobspy:indeed`, `jobspy:seek`, plus best-effort `glints` & `dealls` via plain `httpx` — NO `StealthyFetcher`, immediate graceful `blocked` on 403/429/CAPTCHA)
- Test: `C:\Users\joy\.gemini\antigravity\scratch\job-radar-discord\scraper\tests\test_sources.py`

**Interfaces:**
- Consumes: `RawJob`, `RoleConfig` (`src/models.py`).
- Produces:
  - `run_sources(sources: list[dict], roles: list[RoleConfig], client: httpx.Client | None = None, only_tier2_keys: set[str] | None = None) -> tuple[list[RawJob], list[dict]]`
  - Every source result stat carries `{ source_name, tier, status: 'ok'|'blocked'|'timeout'|'error', count, needs_local_catchup: bool, error }`.

- [ ] **Step 1: Write failing tests in `scraper/tests/test_sources.py`**

Pin **Review Focus #5** + Scrapling `Selector` usage + Tier 2 graceful block handling:
- Test ATS adapters (Greenhouse, Lever, Ashby, SmartRecruiters, Workable, Workday, JSON-LD) using `httpx.MockTransport`.
- Test `HaloDesigners` & `Remotejobify` (asserting internships ARE fetched now — intern skip removed — and HTML parsed via `scrapling.parser.Selector`).
- Test `idnremote.com` (active vs expired/draft filtering) and `gsheet_directory` XLSX (hyperlink resolution + graceful missing-link handling).
- Test Tier 2 `403`/`429`/Turnstile HTML response sets `status = 'blocked'`, `needs_local_catchup = True`, and never raises unhandled exception.
- Static assertion test verifying `"StealthyFetcher"` and `"StealthySession"` do not appear anywhere in `scraper/src/`.

- [ ] **Step 2: Run tests to verify failure**

Run: `pytest scraper/tests/test_sources.py -v`
Expected: FAIL.

- [ ] **Step 3: Implement `ats.py`, `boards.py`, `tier2.py`, and `__init__.py`**

- [ ] **Step 4: Run tests to verify pass & commit**

Run: `pytest scraper/tests/test_sources.py -v`
Expected: PASS. Commit as `"feat(scraper): add Tier 1/2 adapters with httpx and Scrapling adaptive Selector"`.

---

### Task 9: Worker HTTP Client, CLI (`seed | cloud | local-catchup`), GitHub Actions & Local Windows Setup

**Files:**
- Create: `C:\Users\joy\.gemini\antigravity\scratch\job-radar-discord\scraper\src\client.py`
- Create: `C:\Users\joy\.gemini\antigravity\scratch\job-radar-discord\scraper\src\cli.py`
- Create: `C:\Users\joy\.gemini\antigravity\scratch\job-radar-discord\scraper\src\local_runner.py`
- Create: `C:\Users\joy\.gemini\antigravity\scratch\job-radar-discord\scraper\scripts\register_local_catchup.ps1`
- Create: `C:\Users\joy\.gemini\antigravity\scratch\job-radar-discord\.github\workflows\daily-discovery.yml`
- Create: `C:\Users\joy\.gemini\antigravity\scratch\job-radar-discord\README.md`
- Test: `C:\Users\joy\.gemini\antigravity\scratch\job-radar-discord\scraper\tests\test_pipeline_and_runner.py`

**Interfaces:**
- Consumes: `sources.run_sources`, `enricher.enrich_and_select_for_role`, Worker `/api/internal/*` contract (Task 4).
- Produces:
  - CLI entrypoint `python -m src.cli --mode seed | cloud | local-catchup`
  - `run_local_catchup(...)` (Mon–Fri >= 09:05 WIB check, network wait, quick exit when no pending Tier 2 tasks)
  - PowerShell Task Scheduler installer `scraper/scripts/register_local_catchup.ps1`
  - GitHub Actions workflow `.github/workflows/daily-discovery.yml` (`workflow_dispatch` + fallback schedule)
  - Concise `README.md` with step-by-step setup (Discord Portal `Public Bot = OFF`, Cloudflare D1 migration & secrets, GitHub Secrets, slash command registration, local catch-up task registration).

- [ ] **Step 1: Write failing tests in `scraper/tests/test_pipeline_and_runner.py`**

Assert:
- `--mode cloud` fetches `/api/internal/sources`, runs discovery + enrichment, posts payload matching Worker schema to `/api/internal/ingest`.
- `--mode local-catchup` exits cleanly without scraping when weekend, before 09:05 WIB, or `/api/internal/pending-catchup` returns `pending_sources: []`.
- When `pending_sources` contains `["jobspy:linkedin"]`, `--mode local-catchup` scrapes ONLY `jobspy:linkedin` and posts `run_mode: "local_catchup"` to `/api/internal/ingest`.

- [ ] **Step 2: Run tests to verify failure**

Run: `pytest scraper/tests/test_pipeline_and_runner.py -v`
Expected: FAIL.

- [ ] **Step 3: Implement `client.py`, `cli.py`, `local_runner.py`, `register_local_catchup.ps1`, `daily-discovery.yml`, and `README.md`**

- [ ] **Step 4: Run full verification across BOTH suites (`worker/` + `scraper/`)**

Run:
- `npm --prefix "C:\Users\joy\.gemini\antigravity\scratch\job-radar-discord\worker" test && npm --prefix "C:\Users\joy\.gemini\antigravity\scratch\job-radar-discord\worker" run typecheck`
- `C:\Users\joy\.gemini\antigravity\scratch\job-radar-discord\scraper\.venv\Scripts\python.exe -m pytest C:\Users\joy\.gemini\antigravity\scratch\job-radar-discord\scraper\tests -v`
Expected: ALL Worker & Scraper tests PASS with 0 errors.

- [ ] **Step 5: Commit**

Commit as `"feat: add scraper CLI, local catch-up runner, GitHub Actions workflow, and setup docs"`.
