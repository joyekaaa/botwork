# Glossary — Job Radar Discord

Ubiquitous language used across `worker/`, `scraper/`, D1 schema, and Discord UI.

| Term | Definition |
|---|---|
| **Role (`roles.slug`)** | Target job category (e.g., `ui-ux-design`, `full-stack`, `programmer`) with matching/exclusion keywords, priority, and discovery search queries. |
| **Role Priority (`roles.priority`)** | Explicit specificity integer on `roles` (smaller = more specific; tie-break `sort_order`, `slug`). Each discovered job is assigned to at most one highest-priority matching role. |
| **Role Proposal (`role_proposals`)** | Community role request via `/ajukan-role` stored with market check telemetry while `status = 'pending'`, promoted atomically to `roles` (default priority `55`) upon Owner approval. |
| **Source (`sources_registry`)** | Configured job feed or ATS board (`adapter` + `slug_or_key`), classified as Tier 1 (cloud-safe) or Tier 2 (cloud-block-prone). |
| **Tier 1 Source** | Public ATS APIs (Greenhouse, Lever, Ashby, SmartRecruiters, Workable, Workday), remote APIs, `idnremote.com`, `gsheet_directory`, and static HTML boards safe to run from GitHub Actions. |
| **Tier 2 Source** | Sources prone to cloud-IP blocking (`jobspy:linkedin`, `jobspy:indeed`, `jobspy:seek`, `glints`, `dealls`); run best-effort in cloud and retried via Local Catch-Up if blocked. |
| **Cloud Run (`run_mode: "cloud"`)** | Scheduled Mon–Fri 09:00 WIB discovery executed on GitHub Actions, capping at 20 new jobs/role and triggering 1 daily guild announcement. |
| **Local Catch-Up (`run_mode: "local_catchup"`)** | Windows Task Scheduler run on the owner's residential IP that retries only Tier 2 sources flagged `needs_local_catchup = 1`, adding up to +10 bonus jobs/role without a second announcement. |
| **Batch Terakhir (`date_window_days = 0`)** | Default `/loker` time filter anchored to `MAX(run_date)` in `daily_runs` so weekend and pre-09:00 WIB queries show the latest completed batch instead of 0 jobs. |
| **Geo-Eligibility** | Selection rule keeping Indonesia jobs (all work modes) and unrestricted Global/APAC/SEA remote jobs while rejecting non-Indonesia onsite/hybrid and geo-locked remote postings. |
| **Approval Status (`approval_status`)** | Moderation state of a `jobs` row: `'approved'` (visible in `/loker`), `'pending'` (awaiting owner approval), `'rejected'` (hidden), or `'draft'` (awaiting manual modal completion). |
| **Source Candidate (`source_candidates`)** | Newly detected ATS or JSON-LD domain extracted from `/upload-loker`, awaiting owner approval before joining `sources_registry`. |
| **Seen Fingerprint (`seen_fingerprints`)** | 180-day deduplication key (`hash_key`, `role_slug`) retained longer than 60-day job rows so pruned jobs are not re-ingested as new. |
| **Guild Allowlist (`guilds`)** | D1 allowlist of Discord servers authorized to interact with the private bot (`Public Bot = OFF`), storing `announce_channel_id` and `admin_channel_id`. |
| **User Bookmark (`user_bookmarks`)** | Per-user saved job status (`saved`, `applied`, `interview`, `rejected`) in D1; bookmarked jobs are exempt from 60-day auto-pruning. |
