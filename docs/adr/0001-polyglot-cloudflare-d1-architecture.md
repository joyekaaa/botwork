# ADR 0001: Polyglot Cloudflare Workers + D1 & Python Scraper Architecture

**Date:** 2026-12-03
**Status:** Accepted

## Context

`job-radar-discord` separates the shared job discovery and curation engine from the personal `career-copilot` repository so personal profile data (`master_profile.yaml`, `tracker.csv`, CV generation) never touches the cloud. The shared bot must operate at **Rp 0/month**, serve multiple private Discord servers (`Public Bot = OFF`) with ephemeral per-user filtering, trigger scheduled discovery Monday–Friday at 09:00 WIB, and support residential-IP catch-up for cloud-blocked Tier 2 job boards.

Running all scrapers inside Cloudflare Workers hits the Free Tier limits (10 ms CPU/request, 50 subrequests/request) and cannot run `python-jobspy`. Conversely, running a 24/7 Discord WebSocket bot requires paid or always-on compute.

## Decision

Adopt a **polyglot split** connected over a narrow, Bearer-authenticated internal JSON API (`/api/internal/*`):

1. **TypeScript Cloudflare Worker + D1 (`worker/`)**:
   - Handles Discord HTTP Interactions (Ed25519 signature verification via Web Crypto, ephemeral 3-state `/loker` UI, `/saved`, `/sources`, `/upload-loker` SSRF-safe URL analyzer, and owner moderation commands).
   - Serves as the Single Source of Truth in Cloudflare D1 with composite `idx_jobs_approved_*` indexes and scheduled 60/90/180-day retention pruning (`"0 19 * * *"` UTC = 02:00 WIB).
   - Fires GitHub Actions `workflow_dispatch` on schedule (`"0 2 * * 1-5"` UTC = 09:00 WIB Mon–Fri).
2. **Python 3.11+ Scraper (`scraper/`)**:
   - Executes `--mode cloud` on GitHub Actions Free Tier and `--mode local-catchup` via Windows Task Scheduler on the owner's PC.
   - Uses `httpx` + `scrapling.parser.Selector` (core adaptive parser only; zero CAPTCHA/Turnstile bypass) and `python-jobspy` for Tier 2 best-effort/catch-up.
3. **Node `node:sqlite` D1 Test Harness (`worker/tests/helpers/d1-sqlite.ts`)**:
   - Worker D1 tests run under Vitest (`environment: "node"`) backed by Node 26's built-in `node:sqlite` (`DatabaseSync`) behind a thin `D1Database` shim so real SQLite migrations, constraints, and indexes are verified deterministically without Workerd/Node-version friction.

## Consequences

- **Positive:** Rp 0/month operational cost within CF Workers, D1, and GitHub Actions Free Tiers; < 50 ms Discord interaction responses; zero runtime npm dependencies in `worker/`; clean D1 schema ready for a future Phase 2 Web Companion.
- **Negative:** Requires keeping the thin JSON contract between `worker/` and `scraper/` aligned across TypeScript and Python.
- **Mitigations:** Shared contract tests in both `worker/tests/` and `scraper/tests/`, plus explicit D1 schema documentation in `GLOSSARY.md`.
