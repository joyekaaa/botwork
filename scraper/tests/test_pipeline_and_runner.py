from datetime import date, datetime, timedelta, timezone
import json
from pathlib import Path
import time

import httpx
import pandas as pd
import pytest
import yaml

SCRAPER_DIR = Path(__file__).resolve().parent.parent
REPO_ROOT = SCRAPER_DIR.parent
WIB = timezone(timedelta(hours=7))


def _sample_roles_api() -> list[dict]:
    return [
        {
            "slug": "ui-ux-design",
            "display_name": "UI/UX & Product Design",
            "keywords": ["ui/ux designer", "product designer", "ux designer", "ui designer"],
            "exclude_keywords": ["software engineer"],
            "queries": ["Product Designer"],
        },
        {
            "slug": "business-analyst",
            "display_name": "Business Analyst",
            "keywords": ["business analyst"],
            "exclude_keywords": ["system analyst"],
            "queries": ["Business Analyst"],
        },
    ]


def _sample_sources_api() -> list[dict]:
    return [
        {
            "id": 1,
            "adapter": "greenhouse",
            "slug_or_key": "xendit",
            "display_name": "Xendit (Greenhouse)",
            "tier": 1,
            "config": {"board_token": "xendit", "company": "Xendit", "region": "indonesia"},
            "is_active": 1,
        },
        {
            "id": 2,
            "adapter": "jobspy",
            "slug_or_key": "linkedin",
            "display_name": "LinkedIn (JobSpy)",
            "tier": 2,
            "config": {"site_name": "linkedin", "delay_min_sec": 0, "delay_max_sec": 0, "regions": ["indonesia"]},
            "is_active": 1,
        },
        {
            "id": 3,
            "adapter": "jobspy",
            "slug_or_key": "indeed",
            "display_name": "Indeed (JobSpy)",
            "tier": 2,
            "config": {"site_name": "indeed", "regions": ["indonesia"]},
            "is_active": 1,
        },
        {
            "id": 4,
            "adapter": "glints",
            "slug_or_key": "indonesia",
            "display_name": "Glints Indonesia",
            "tier": 2,
            "config": {"url": "https://glints.com/id/opportunities/jobs/explore"},
            "is_active": 1,
        },
    ]


def test_worker_client_auth_and_contract_endpoints():
    from src.client import WorkerClient
    from src.models import EnrichedJob, SourceLog

    seen_requests: list[tuple[str, str, str, dict | None]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content.decode("utf-8")) if request.content else None
        seen_requests.append(
            (request.method, str(request.url), request.headers.get("Authorization", ""), body)
        )
        if request.url.path == "/api/internal/sources":
            return httpx.Response(200, json={"roles": [], "sources": [], "seen_hashes": []})
        if request.url.path == "/api/internal/seed":
            return httpx.Response(200, json={"seeded_roles": len(body["roles"]), "seeded_sources": len(body["sources"])})
        if request.url.path == "/api/internal/ingest":
            return httpx.Response(200, json={"inserted_jobs": len(body["jobs"]), "dedup_skipped": 0, "announced_guilds": 1})
        if request.url.path == "/api/internal/pending-catchup":
            return httpx.Response(
                200,
                json={
                    "run_date": request.url.params.get("date"),
                    "pending_sources": ["jobspy:linkedin"],
                    "sources": [],
                    "roles": [],
                    "seen_hashes": [],
                },
            )
        return httpx.Response(404)

    with pytest.raises(ValueError):
        WorkerClient("", "tok")
    with pytest.raises(ValueError):
        WorkerClient("https://worker.example", "")

    with httpx.Client(transport=httpx.MockTransport(handler)) as http_client:
        wc = WorkerClient("https://worker.example/", "secret-token-123", client=http_client)
        assert wc.get_sources() == {"roles": [], "sources": [], "seen_hashes": []}
        assert wc.post_seed([{"slug": "r1"}], [{"adapter": "greenhouse"}]) == {
            "seeded_roles": 1,
            "seeded_sources": 1,
        }
        job = EnrichedJob(
            id="job-1",
            role_slug="ui-ux-design",
            source="greenhouse:xendit",
            company="Xendit",
            title="Product Designer",
            location="Jakarta, Indonesia",
            work_mode="hybrid",
            employment_type="full_time",
            seniority="mid",
            exp_min_years=2,
            exp_max_years=4,
            exp_label="2-4 thn",
            estimated_monthly_idr=15_000_000,
            salary_display="Rp 15 jt/bln",
            requirements_excerpt="Figma",
            apply_url="https://boards.greenhouse.io/xendit/jobs/1",
            normalized_url="https://boards.greenhouse.io/xendit/jobs/1",
            fingerprint="xendit::product designer",
            date_posted="2026-12-03",
        )
        log = SourceLog(role_slug="ui-ux-design", source_name="greenhouse:xendit", tier=1, status="ok", raw_fetched=1)
        ingest_res = wc.post_ingest("2026-12-03", "cloud", [job], [log])
        assert ingest_res == {"inserted_jobs": 1, "dedup_skipped": 0, "announced_guilds": 1}

        pending_res = wc.get_pending_catchup("2026-12-03")
        assert pending_res["run_date"] == "2026-12-03"
        assert pending_res["pending_sources"] == ["jobspy:linkedin"]

        with pytest.raises(ValueError):
            wc.post_ingest("2026-12-03", "invalid_mode", [], [])

    assert [req[0] for req in seen_requests] == ["GET", "POST", "POST", "GET"]
    assert all(req[2] == "Bearer secret-token-123" for req in seen_requests)
    assert seen_requests[3][1] == "https://worker.example/api/internal/pending-catchup?date=2026-12-03"
    assert seen_requests[2][3]["run_mode"] == "cloud"
    assert seen_requests[2][3]["jobs"][0]["id"] == "job-1"
    assert seen_requests[2][3]["source_logs"][0]["source_name"] == "greenhouse:xendit"

    def err_handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(401, json={"error": "Unauthorized"})

    with httpx.Client(transport=httpx.MockTransport(err_handler)) as err_http:
        err_wc = WorkerClient("https://worker.example", "bad-token", client=err_http)
        with pytest.raises(httpx.HTTPStatusError):
            err_wc.get_sources()


def test_cli_mode_seed_loads_yaml_and_posts_worker_schema(monkeypatch):
    from src import cli
    from src.client import WorkerClient

    posted_payloads: list[dict] = []

    def worker_handler(request: httpx.Request) -> httpx.Response:
        assert request.method == "POST"
        assert request.url.path == "/api/internal/seed"
        assert request.headers.get("Authorization") == "Bearer seed-token"
        body = json.loads(request.content.decode("utf-8"))
        posted_payloads.append(body)
        return httpx.Response(
            200,
            json={"seeded_roles": len(body["roles"]), "seeded_sources": len(body["sources"])},
        )

    http_client = httpx.Client(transport=httpx.MockTransport(worker_handler))
    monkeypatch.setenv("WORKER_BASE_URL", "https://worker.example")
    monkeypatch.setenv("INTERNAL_API_TOKEN", "seed-token")
    monkeypatch.setattr(
        cli,
        "WorkerClient",
        lambda base_url, token: WorkerClient(base_url, token, client=http_client),
    )

    exit_code = cli.main(["--mode", "seed"])
    assert exit_code == 0
    assert len(posted_payloads) == 1

    payload = posted_payloads[0]
    expected_roles = yaml.safe_load((SCRAPER_DIR / "config" / "roles.yaml").read_text(encoding="utf-8"))["roles"]
    expected_sources = yaml.safe_load((SCRAPER_DIR / "config" / "seed_sources.yaml").read_text(encoding="utf-8"))["sources"]

    assert [r["slug"] for r in payload["roles"]] == [r["slug"] for r in expected_roles]
    for role in payload["roles"]:
        assert set(role.keys()) == {
            "slug",
            "display_name",
            "keywords",
            "exclude_keywords",
            "queries",
            "sort_order",
            "priority",
        }
        assert isinstance(role["sort_order"], int)
        assert isinstance(role["priority"], int)

    assert len(payload["sources"]) == len(expected_sources)
    for src in payload["sources"]:
        assert set(src.keys()) == {"adapter", "slug_or_key", "display_name", "tier", "config", "is_active"}
        assert src["tier"] in (1, 2)
        assert src["is_active"] in (0, 1)
        assert isinstance(src["config"], dict)


def test_cli_mode_cloud_fetches_sources_enriches_caps_and_posts_ingest(monkeypatch):
    from src import cli
    from src.client import WorkerClient
    import src.sources.tier2 as tier2_mod

    worker_requests: list[tuple[str, str, dict | None]] = []
    source_auth_headers: list[str] = []

    # 24 eligible UI/UX jobs across companies, plus 1 stale, 1 seen, 1 non-ID onsite
    gh_jobs = []
    for i in range(1, 25):
        gh_jobs.append(
            {
                "id": i,
                "title": f"Product Designer {i}",
                "location": {"name": "Jakarta, Indonesia"},
                "absolute_url": f"https://boards.greenhouse.io/xendit/jobs/{i}",
                "updated_at": "2026-12-02T03:00:00Z",
                "content": "<p>Requirements:</p><ul><li>2-4 years Figma</li></ul>",
            }
        )
    # Stale (>30 days) and non-Indonesia onsite should be filtered out
    gh_jobs.append(
        {
            "id": 901,
            "title": "Product Designer Old",
            "location": {"name": "Jakarta, Indonesia"},
            "absolute_url": "https://boards.greenhouse.io/xendit/jobs/901",
            "updated_at": "2026-09-01T00:00:00Z",
            "content": "<p>Requirements: 2 years</p>",
        }
    )
    gh_jobs.append(
        {
            "id": 902,
            "title": "Product Designer SF",
            "location": {"name": "San Francisco, CA"},
            "absolute_url": "https://boards.greenhouse.io/xendit/jobs/902",
            "updated_at": "2026-12-02T00:00:00Z",
            "content": "<p>Onsite SF</p>",
        }
    )

    def worker_handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content.decode("utf-8")) if request.content else None
        worker_requests.append((request.method, request.url.path, body))
        if request.url.path == "/api/internal/sources":
            return httpx.Response(
                200,
                json={
                    "roles": _sample_roles_api(),
                    "sources": _sample_sources_api()[:2] + _sample_sources_api()[3:],  # greenhouse + linkedin + glints
                    "seen_hashes": ["url::ui-ux-design::https://boards.greenhouse.io/xendit/jobs/1"],
                },
            )
        if request.url.path == "/api/internal/ingest":
            return httpx.Response(200, json={"inserted_jobs": len(body["jobs"]), "dedup_skipped": 1, "announced_guilds": 1})
        return httpx.Response(404)

    def source_handler(request: httpx.Request) -> httpx.Response:
        source_auth_headers.append(request.headers.get("Authorization", ""))
        url = str(request.url)
        if "boards-api.greenhouse.io" in url:
            return httpx.Response(200, json={"jobs": gh_jobs})
        if "glints.com" in url:
            return httpx.Response(403, text="<html><title>Just a moment...</title></html>")
        return httpx.Response(404)

    def fake_scrape_jobs(**kwargs):
        return pd.DataFrame(
            [
                {
                    "site": "linkedin",
                    "title": "Business Analyst",
                    "company": "Bank Digital",
                    "location": "Jakarta, Indonesia",
                    "job_url": "https://linkedin.com/jobs/view/ba-1",
                    "description": "Requirements:\n- 1-3 years business analysis",
                    "date_posted": "2026-12-02",
                    "is_remote": False,
                }
            ]
        )

    monkeypatch.setattr(tier2_mod, "_scrape_jobs_fn", lambda: fake_scrape_jobs)
    monkeypatch.setenv("WORKER_BASE_URL", "https://worker.example")
    monkeypatch.setenv("INTERNAL_API_TOKEN", "cloud-secret-token")

    worker_http = httpx.Client(transport=httpx.MockTransport(worker_handler))
    source_http = httpx.Client(transport=httpx.MockTransport(source_handler))
    monkeypatch.setattr(
        cli,
        "WorkerClient",
        lambda base_url, token: WorkerClient(base_url, token, client=worker_http),
    )

    with WorkerClient("https://worker.example", "cloud-secret-token", client=worker_http) as wc:
        res = cli.run_cloud(
            wc,
            run_date=date(2026, 12, 3),
            source_client=source_http,
            now_utc=datetime(2026, 12, 3, 2, 0, 0, tzinfo=timezone.utc),
        )

    assert res["announced_guilds"] == 1
    assert [r[:2] for r in worker_requests] == [
        ("GET", "/api/internal/sources"),
        ("POST", "/api/internal/ingest"),
    ]
    # Never leak Worker Bearer token to external job boards
    assert all(h == "" for h in source_auth_headers)

    ingest_body = worker_requests[1][2]
    assert ingest_body["run_date"] == "2026-12-03"
    assert ingest_body["run_mode"] == "cloud"
    assert "force" not in ingest_body

    ux_jobs = [j for j in ingest_body["jobs"] if j["role_slug"] == "ui-ux-design"]
    ba_jobs = [j for j in ingest_body["jobs"] if j["role_slug"] == "business-analyst"]
    # max_per_company=2 caps Xendit at 2 even when 23 fresh Xendit jobs exist
    assert len(ux_jobs) == 2
    assert all(j["id"] and j["normalized_url"] and j["fingerprint"] for j in ingest_body["jobs"])
    assert len(ba_jobs) == 1
    assert ba_jobs[0]["source"] == "jobspy:linkedin"

    logs_by_key = {(l["role_slug"], l["source_name"]): l for l in ingest_body["source_logs"]}
    assert len(logs_by_key) == 6  # 2 roles * 3 sources
    assert logs_by_key[("ui-ux-design", "greenhouse:xendit")]["dedup_skipped"] == 1
    assert logs_by_key[("ui-ux-design", "greenhouse:xendit")]["newly_added"] == 2
    assert logs_by_key[("ui-ux-design", "glints")]["status"] == "blocked"
    assert logs_by_key[("ui-ux-design", "glints")]["needs_local_catchup"] == 1
    assert logs_by_key[("business-analyst", "glints")]["needs_local_catchup"] == 1


def test_run_cloud_daily_lock_noop_and_force_override(monkeypatch):
    from src import cli, sources
    from src.client import WorkerClient

    worker_requests: list[tuple[str, str, str, dict | None]] = []
    run_sources_calls: list[int] = []

    def fake_run_sources(sources_list, role_configs, **kwargs):
        run_sources_calls.append(len(sources_list))
        return [], []

    monkeypatch.setattr(sources, "run_sources", fake_run_sources)

    def worker_handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content.decode("utf-8")) if request.content else None
        worker_requests.append((request.method, request.url.path, request.url.query.decode(), body))
        if request.url.path == "/api/internal/sources":
            return httpx.Response(
                200,
                json={
                    "run_date": request.url.params.get("date") or "2026-12-03",
                    "cloud_run_completed_today": True,
                    "roles": _sample_roles_api(),
                    "sources": _sample_sources_api(),
                    "seen_hashes": [],
                },
            )
        if request.url.path == "/api/internal/ingest":
            return httpx.Response(200, json={"inserted_jobs": 0, "dedup_skipped": 0, "announced_guilds": 0})
        return httpx.Response(404)

    worker_http = httpx.Client(transport=httpx.MockTransport(worker_handler))
    monkeypatch.setenv("WORKER_BASE_URL", "https://worker.example")
    monkeypatch.setenv("INTERNAL_API_TOKEN", "tok")
    monkeypatch.setattr(cli, "WorkerClient", lambda base_url, token: WorkerClient(base_url, token, client=worker_http))

    # 1. Without --force: exits as noop without calling run_sources or /api/internal/ingest
    with WorkerClient("https://worker.example", "tok", client=worker_http) as wc:
        noop_res = cli.run_cloud(wc, run_date=date(2026, 12, 3))
    assert noop_res == {
        "status": "noop",
        "reason": "already_completed_today",
        "run_date": "2026-12-03",
    }
    assert run_sources_calls == []
    assert worker_requests == [("GET", "/api/internal/sources", "date=2026-12-03", None)]

    # Also verify via CLI main without --force
    assert cli.main(["--mode", "cloud", "--date", "2026-12-03"]) == 0
    assert run_sources_calls == []

    # 2. With --force: bypasses lock, runs sources, and forwards force=True to /api/internal/ingest
    assert cli.main(["--mode", "cloud", "--date", "2026-12-03", "--force"]) == 0
    assert len(run_sources_calls) == 1
    ingest_calls = [r for r in worker_requests if r[1] == "/api/internal/ingest"]
    assert len(ingest_calls) == 1
    assert ingest_calls[0][3]["force"] is True


def test_should_run_catchup_wib_schedule_rules():
    from src.local_runner import should_run_catchup

    # Thursday 09:04 WIB -> too early
    ok, _ = should_run_catchup(datetime(2026, 12, 3, 9, 4, tzinfo=WIB))
    assert ok is False

    # Thursday 09:05 WIB -> allowed
    ok, _ = should_run_catchup(datetime(2026, 12, 3, 9, 5, tzinfo=WIB))
    assert ok is True

    # Friday 18:45 WIB -> allowed
    ok, _ = should_run_catchup(datetime(2026, 12, 4, 18, 45, tzinfo=WIB))
    assert ok is True

    # Aware UTC 02:05 == 09:05 WIB -> allowed
    ok, _ = should_run_catchup(datetime(2026, 12, 3, 2, 5, tzinfo=timezone.utc))
    assert ok is True

    # Aware UTC 02:04 == 09:04 WIB -> too early
    ok, _ = should_run_catchup(datetime(2026, 12, 3, 2, 4, tzinfo=timezone.utc))
    assert ok is False

    # Saturday & Sunday -> blocked even at midday
    sat_ok, _ = should_run_catchup(datetime(2026, 12, 5, 12, 0, tzinfo=WIB))
    sun_ok, _ = should_run_catchup(datetime(2026, 12, 6, 12, 0, tzinfo=WIB))
    assert sat_ok is False
    assert sun_ok is False


def test_local_catchup_skips_cleanly_without_scraping_when_ineligible_or_empty(monkeypatch):
    from src import cli, local_runner, sources
    from src.client import WorkerClient

    worker_calls: list[str] = []
    scrape_calls: list[str] = []

    def fail_if_scraped(*args, **kwargs):
        scrape_calls.append("called")
        raise AssertionError("run_sources must not be called when catch-up is skipped or empty")

    monkeypatch.setattr(sources, "run_sources", fail_if_scraped)

    def worker_handler(request: httpx.Request) -> httpx.Response:
        worker_calls.append(f"{request.method} {request.url.path}?{request.url.query.decode()}")
        if request.url.path == "/api/internal/pending-catchup":
            return httpx.Response(
                200,
                json={
                    "run_date": "2026-12-03",
                    "pending_sources": [],
                    "sources": _sample_sources_api(),
                    "roles": _sample_roles_api(),
                    "seen_hashes": [],
                },
            )
        raise AssertionError(f"Unexpected Worker request: {request.url}")

    worker_http = httpx.Client(transport=httpx.MockTransport(worker_handler))
    wc = WorkerClient("https://worker.example", "tok", client=worker_http)

    # 1. Weekend
    res_sat = local_runner.run_local_catchup(
        wc,
        now_wib=datetime(2026, 12, 5, 11, 0, tzinfo=WIB),
        check_network_fn=lambda: (_ for _ in ()).throw(AssertionError("should not check network on weekend")),
    )
    assert res_sat["status"] == "skipped"
    assert worker_calls == []

    # 2. Before 09:05 WIB
    res_early = local_runner.run_local_catchup(
        wc,
        now_wib=datetime(2026, 12, 3, 9, 4, tzinfo=WIB),
        check_network_fn=lambda: (_ for _ in ()).throw(AssertionError("should not check network before 09:05")),
    )
    assert res_early["status"] == "skipped"
    assert worker_calls == []

    # 3. Network offline
    res_offline = local_runner.run_local_catchup(
        wc,
        now_wib=datetime(2026, 12, 3, 10, 0, tzinfo=WIB),
        check_network_fn=lambda: False,
    )
    assert res_offline["status"] == "skipped"
    assert worker_calls == []

    # 4. Empty pending_sources via CLI main -> fast <1s exit 0 with zero scraping & zero ingest
    monkeypatch.setenv("WORKER_BASE_URL", "https://worker.example")
    monkeypatch.setenv("INTERNAL_API_TOKEN", "tok")
    monkeypatch.setattr(cli, "WorkerClient", lambda base_url, token: WorkerClient(base_url, token, client=worker_http))
    monkeypatch.setattr(local_runner, "check_network", lambda: True)
    monkeypatch.setattr(local_runner, "now_wib_dt", lambda: datetime(2026, 12, 3, 10, 0, tzinfo=WIB))

    t0 = time.perf_counter()
    exit_code = cli.main(["--mode", "local-catchup"])
    elapsed = time.perf_counter() - t0

    assert exit_code == 0
    assert elapsed < 1.0
    assert worker_calls == ["GET /api/internal/pending-catchup?date=2026-12-03"]
    assert scrape_calls == []


def test_local_catchup_scrapes_only_pending_tier2_caps_10_and_posts_local_catchup(monkeypatch):
    from src import local_runner
    from src.client import WorkerClient
    import src.sources.tier2 as tier2_mod

    worker_requests: list[tuple[str, str, dict | None]] = []
    scraped_sites: list[str] = []
    external_urls_called: list[str] = []

    def worker_handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content.decode("utf-8")) if request.content else None
        worker_requests.append((request.method, request.url.path, body))
        if request.url.path == "/api/internal/pending-catchup":
            return httpx.Response(
                200,
                json={
                    "run_date": "2026-12-03",
                    "pending_sources": ["jobspy:linkedin"],
                    "sources": _sample_sources_api(),
                    "roles": _sample_roles_api(),
                    "seen_hashes": [],
                },
            )
        if request.url.path == "/api/internal/ingest":
            return httpx.Response(
                200,
                json={"inserted_jobs": len(body["jobs"]), "dedup_skipped": 0, "announced_guilds": 0},
            )
        return httpx.Response(404)

    def source_handler(request: httpx.Request) -> httpx.Response:
        external_urls_called.append(str(request.url))
        return httpx.Response(500)

    def fake_scrape_jobs(**kwargs):
        site = kwargs["site_name"][0]
        scraped_sites.append(site)
        # Emit 14 eligible Product Designer jobs across 14 companies so cap=10 is exercised
        rows = [
            {
                "site": site,
                "title": "Product Designer",
                "company": f"Startup {i}",
                "location": "Jakarta, Indonesia",
                "job_url": f"https://linkedin.com/jobs/view/{i}",
                "description": "Requirements:\n- 2-3 years Figma",
                "date_posted": "2026-12-02",
                "is_remote": False,
            }
            for i in range(1, 15)
        ]
        return pd.DataFrame(rows)

    monkeypatch.setattr(tier2_mod, "_scrape_jobs_fn", lambda: fake_scrape_jobs)
    worker_http = httpx.Client(transport=httpx.MockTransport(worker_handler))
    source_http = httpx.Client(transport=httpx.MockTransport(source_handler))

    with WorkerClient("https://worker.example", "tok", client=worker_http) as wc:
        result = local_runner.run_local_catchup(
            wc,
            now_wib=datetime(2026, 12, 3, 10, 30, tzinfo=WIB),
            check_network_fn=lambda: True,
            source_client=source_http,
        )

    assert result["status"] == "completed"
    assert result["pending_sources"] == ["jobspy:linkedin"]
    # Must scrape ONLY linkedin, never greenhouse/indeed/glints
    assert scraped_sites
    assert set(scraped_sites) == {"linkedin"}
    assert external_urls_called == []

    assert [r[:2] for r in worker_requests] == [
        ("GET", "/api/internal/pending-catchup"),
        ("POST", "/api/internal/ingest"),
    ]
    ingest_body = worker_requests[1][2]
    assert ingest_body["run_date"] == "2026-12-03"
    assert ingest_body["run_mode"] == "local_catchup"
    ux_jobs = [j for j in ingest_body["jobs"] if j["role_slug"] == "ui-ux-design"]
    assert len(ux_jobs) == 10
    assert {l["source_name"] for l in ingest_body["source_logs"]} == {"jobspy:linkedin"}
    assert all(l["status"] == "ok" and l["needs_local_catchup"] == 0 for l in ingest_body["source_logs"])


def test_local_catchup_posts_source_logs_even_when_zero_jobs_found(monkeypatch):
    from src import local_runner
    from src.client import WorkerClient
    import src.sources.tier2 as tier2_mod

    ingest_calls: list[dict] = []

    def worker_handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/api/internal/pending-catchup":
            return httpx.Response(
                200,
                json={
                    "run_date": "2026-12-03",
                    "pending_sources": ["jobspy:linkedin"],
                    "sources": _sample_sources_api(),
                    "roles": _sample_roles_api(),
                    "seen_hashes": [],
                },
            )
        if request.url.path == "/api/internal/ingest":
            body = json.loads(request.content.decode("utf-8"))
            ingest_calls.append(body)
            return httpx.Response(200, json={"inserted_jobs": 0, "dedup_skipped": 0, "announced_guilds": 0})
        return httpx.Response(404)

    monkeypatch.setattr(tier2_mod, "_scrape_jobs_fn", lambda: (lambda **kwargs: pd.DataFrame()))
    worker_http = httpx.Client(transport=httpx.MockTransport(worker_handler))

    with WorkerClient("https://worker.example", "tok", client=worker_http) as wc:
        result = local_runner.run_local_catchup(
            wc,
            now_wib=datetime(2026, 12, 3, 11, 0, tzinfo=WIB),
            check_network_fn=lambda: True,
        )

    assert result["status"] == "completed"
    assert len(ingest_calls) == 1
    assert ingest_calls[0]["run_mode"] == "local_catchup"
    assert ingest_calls[0]["jobs"] == []
    assert len(ingest_calls[0]["source_logs"]) == 2
    assert all(l["status"] == "ok" and l["needs_local_catchup"] == 0 for l in ingest_calls[0]["source_logs"])


def test_cli_missing_credentials_returns_nonzero_and_dotenv_fallback(tmp_path, monkeypatch):
    from src import cli

    monkeypatch.delenv("WORKER_BASE_URL", raising=False)
    monkeypatch.delenv("INTERNAL_API_TOKEN", raising=False)
    monkeypatch.chdir(tmp_path)
    monkeypatch.setattr(cli, "DEFAULT_DOTENV_PATHS", (tmp_path / ".env",))

    assert cli.main(["--mode", "seed"]) == 1

    # Now create a temporary .env and verify fallback fills missing env vars
    (tmp_path / ".env").write_text(
        'WORKER_BASE_URL="https://from-dotenv.workers.dev"\nINTERNAL_API_TOKEN=dotenv-secret\n',
        encoding="utf-8",
    )
    base_url, token = cli.resolve_worker_credentials()
    assert base_url == "https://from-dotenv.workers.dev"
    assert token == "dotenv-secret"

    # Also support Windows UTF-8 BOM .env files cleanly
    (tmp_path / ".env").write_bytes(
        b"\xef\xbb\xbfWORKER_BASE_URL=https://bom-dotenv.workers.dev\nINTERNAL_API_TOKEN=bom-secret\n"
    )
    bom_url, bom_token = cli.resolve_worker_credentials()
    assert bom_url == "https://bom-dotenv.workers.dev"
    assert bom_token == "bom-secret"


def test_task9_assets_and_security_hygiene():
    workflow_path = REPO_ROOT / ".github" / "workflows" / "daily-discovery.yml"
    ps1_path = SCRAPER_DIR / "scripts" / "register_local_catchup.ps1"
    readme_path = REPO_ROOT / "README.md"
    env_example_path = REPO_ROOT / ".env.example"

    assert workflow_path.is_file()
    workflow_text = workflow_path.read_text(encoding="utf-8")
    workflow_yaml = yaml.safe_load(workflow_text)
    on_block = workflow_yaml.get("on") or workflow_yaml.get(True)
    assert "workflow_dispatch" in on_block
    assert any(item.get("cron") == "10 2 * * 1-5" for item in on_block["schedule"])
    assert "3.13" in workflow_text
    assert "requirements.txt" in workflow_text
    assert "python -m src.cli --mode cloud" in workflow_text
    assert "WORKER_BASE_URL" in workflow_text
    assert "INTERNAL_API_TOKEN" in workflow_text

    assert ps1_path.is_file()
    ps1_text = ps1_path.read_text(encoding="utf-8")
    assert "pythonw.exe" in ps1_text
    assert "--mode local-catchup" in ps1_text
    assert "Register-ScheduledTask" in ps1_text
    assert "AtLogOn" in ps1_text
    assert "Monday" in ps1_text and "Friday" in ps1_text

    assert readme_path.is_file()
    readme_text = readme_path.read_text(encoding="utf-8")
    for required_topic in (
        "Public Bot",
        "wrangler d1 migrations apply",
        "register-commands.ts",
        "--mode seed",
        "WORKER_BASE_URL",
        "INTERNAL_API_TOKEN",
        "register_local_catchup.ps1",
    ):
        assert required_topic in readme_text

    assert env_example_path.is_file()
    env_text = env_example_path.read_text(encoding="utf-8")
    assert "WORKER_BASE_URL=" in env_text
    assert "INTERNAL_API_TOKEN=" in env_text

    for py_file in (SCRAPER_DIR / "src").rglob("*.py"):
        src_text = py_file.read_text(encoding="utf-8")
        assert "StealthyFetcher" not in src_text
        assert "StealthySession" not in src_text


def test_discover_enrich_and_ingest_assigns_single_most_specific_role(monkeypatch):
    from src import cli
    from src.client import WorkerClient
    from src.models import RawJob

    ingested: list[dict] = []

    def worker_handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content.decode("utf-8")) if request.content else None
        if request.url.path == "/api/internal/ingest":
            ingested.append(body)
            return httpx.Response(200, json={"inserted_jobs": len(body["jobs"]), "dedup_skipped": 0, "announced_guilds": 0})
        return httpx.Response(404)

    monkeypatch.setattr(
        cli.sources,
        "run_sources",
        lambda *args, **kwargs: (
            [
                RawJob(
                    job_id="gh-1",
                    source="greenhouse:acme",
                    company="Acme",
                    title="Full Stack Web Developer",
                    location="Jakarta, Indonesia",
                    description="Requirements: 2+ years React & Node",
                    url="https://boards.greenhouse.io/acme/jobs/1",
                    date_posted="2026-12-02",
                    region="indonesia",
                ),
                RawJob(
                    job_id="gh-2",
                    source="greenhouse:acme",
                    company="Beta",
                    title="Software Engineer",
                    location="Jakarta, Indonesia",
                    description="Requirements: 2+ years Python",
                    url="https://boards.greenhouse.io/acme/jobs/2",
                    date_posted="2026-12-02",
                    region="indonesia",
                ),
            ],
            [{"source_name": "greenhouse:acme", "tier": 1, "status": "ok", "count": 2}],
        ),
    )

    roles_payload = [
        {
            "slug": "programmer",
            "display_name": "Programmer",
            "keywords": ["programmer", "software developer", "software engineer"],
            "exclude_keywords": [],
            "queries": ["Software Engineer"],
            "sort_order": 10,
            "priority": 90,
        },
        {
            "slug": "web-dev",
            "display_name": "Web Developer",
            "keywords": ["web developer"],
            "exclude_keywords": [],
            "queries": ["Web Developer"],
            "sort_order": 9,
            "priority": 60,
        },
        {
            "slug": "full-stack",
            "display_name": "Full Stack",
            "keywords": ["full stack", "full stack web developer"],
            "exclude_keywords": [],
            "queries": ["Full Stack Developer"],
            "sort_order": 6,
            "priority": 40,
        },
    ]

    wc = WorkerClient(
        "https://worker.example",
        "token",
        client=httpx.Client(transport=httpx.MockTransport(worker_handler)),
    )
    cli.discover_enrich_and_ingest(
        wc,
        sources_list=[],
        raw_roles=roles_payload,
        raw_seen_hashes=set(),
        run_date=date(2026, 12, 3),
        run_mode="cloud",
        cap=20,
    )

    assert len(ingested) == 1
    jobs = ingested[0]["jobs"]
    assert [(j["title"], j["role_slug"]) for j in jobs] == [
        ("Software Engineer", "programmer"),
        ("Full Stack Web Developer", "full-stack"),
    ]
    logs_by_role = {l["role_slug"]: l for l in ingested[0]["source_logs"]}
    assert logs_by_role["full-stack"]["raw_fetched"] == 2
    assert logs_by_role["full-stack"]["matched_role"] == 1
    assert logs_by_role["web-dev"]["raw_fetched"] == 2
    assert logs_by_role["web-dev"]["matched_role"] == 0
    assert logs_by_role["programmer"]["raw_fetched"] == 2
    assert logs_by_role["programmer"]["matched_role"] == 1
