from datetime import datetime
from typing import Any

import httpx

from ..models import RawJob, RoleConfig
from ._common import DEFAULT_HEADERS, SourceBlockedError, looks_like_block_error
from .ats import (
    fetch_ashby_jobs,
    fetch_greenhouse_jobs,
    fetch_jsonld_career_page,
    fetch_lever_jobs,
    fetch_smartrecruiters_jobs,
    fetch_workable_jobs,
    fetch_workday_jobs,
    run_ats_source,
)
from .boards import (
    fetch_gsheet_directory_jobs,
    fetch_halodesigners_jobs,
    fetch_himalayas_jobs,
    fetch_hiringcafe_jobs,
    fetch_idnremote_jobs,
    fetch_jobicy_jobs,
    fetch_kalibrr_jobs,
    fetch_remotejobify_jobs,
    fetch_remoteok_jobs,
    fetch_remotive_jobs,
    run_board_source,
)
from .tier2 import fetch_dealls_jobs, fetch_glints_jobs, fetch_jobspy_site_jobs, run_tier2_source

ATS_ADAPTERS = frozenset(
    {"greenhouse", "lever", "ashby", "smartrecruiters", "workable", "workday", "jsonld"}
)
BOARD_ADAPTERS = frozenset(
    {
        "kalibrr",
        "himalayas",
        "hiringcafe",
        "remotive",
        "remoteok",
        "jobicy",
        "halodesigners",
        "remotejobify",
        "idnremote",
        "gsheet_directory",
    }
)
TIER2_ADAPTERS = frozenset({"jobspy", "glints", "dealls"})
SINGLE_NAME_ADAPTERS = frozenset(
    {
        "kalibrr",
        "halodesigners",
        "himalayas",
        "remotejobify",
        "hiringcafe",
        "remotive",
        "remoteok",
        "jobicy",
        "idnremote",
        "glints",
        "dealls",
    }
)


def canonical_source_name(source: dict[str, Any]) -> str:
    """Return canonical source_name shared with Worker daily_source_logs and pending_sources."""
    adapter = str(source.get("adapter") or "").strip().lower()
    slug_or_key = str(source.get("slug_or_key") or "").strip()
    if adapter in SINGLE_NAME_ADAPTERS:
        return adapter
    if adapter == "gsheet_directory":
        cfg = source.get("config") if isinstance(source.get("config"), dict) else {}
        key = slug_or_key or str(cfg.get("name") or "").strip()
        return f"gsheet:{key}" if key else "gsheet"
    return f"{adapter}:{slug_or_key}" if slug_or_key else adapter


def _matches_only_tier2_keys(
    source: dict[str, Any],
    source_name: str,
    only_tier2_keys: set[str],
) -> bool:
    adapter = str(source.get("adapter") or "").strip().lower()
    slug_or_key = str(source.get("slug_or_key") or "").strip()
    if source_name in only_tier2_keys:
        return True
    if slug_or_key and f"{adapter}:{slug_or_key}" in only_tier2_keys:
        return True
    if adapter == "jobspy" and slug_or_key and slug_or_key in only_tier2_keys:
        return True
    return False


def run_sources(
    sources: list[dict[str, Any]],
    roles: list[RoleConfig],
    client: httpx.Client | None = None,
    only_tier2_keys: set[str] | None = None,
    now_utc: datetime | None = None,
) -> tuple[list[RawJob], list[dict[str, Any]]]:
    """Execute Tier 1 & Tier 2 source adapters and return (raw_jobs, per_source_stats)."""
    own_client = client is None
    http = client or httpx.Client(headers=DEFAULT_HEADERS, timeout=15.0, follow_redirects=True)
    all_jobs: list[RawJob] = []
    stats: list[dict[str, Any]] = []

    try:
        for src in sources:
            if not src.get("is_active", 1):
                continue

            adapter = str(src.get("adapter") or "").strip().lower()
            slug_or_key = str(src.get("slug_or_key") or "").strip()
            config = src.get("config") if isinstance(src.get("config"), dict) else {}
            display_name = str(src.get("display_name") or "")
            source_name = canonical_source_name(src)
            tier = 2 if (src.get("tier") == 2 or adapter in TIER2_ADAPTERS) else 1

            if only_tier2_keys is not None and not _matches_only_tier2_keys(src, source_name, only_tier2_keys):
                continue

            try:
                if adapter in ATS_ADAPTERS:
                    items = run_ats_source(
                        adapter,
                        slug_or_key,
                        source_name,
                        config,
                        roles,
                        http,
                        display_name=display_name,
                    )
                elif adapter in BOARD_ADAPTERS:
                    items = run_board_source(
                        adapter,
                        slug_or_key,
                        source_name,
                        config,
                        roles,
                        http,
                        now_utc=now_utc,
                    )
                elif adapter in TIER2_ADAPTERS:
                    items = run_tier2_source(
                        adapter,
                        slug_or_key,
                        source_name,
                        config,
                        roles,
                        http,
                    )
                else:
                    stats.append(
                        {
                            "source_name": source_name,
                            "tier": tier,
                            "status": "error",
                            "count": 0,
                            "needs_local_catchup": False,
                            "error": f"Unknown adapter: {adapter}",
                        }
                    )
                    continue

                all_jobs.extend(items)
                stats.append(
                    {
                        "source_name": source_name,
                        "tier": tier,
                        "status": "ok",
                        "count": len(items),
                        "needs_local_catchup": False,
                        "error": "",
                    }
                )
            except SourceBlockedError as exc:
                if exc.partial_jobs:
                    all_jobs.extend(exc.partial_jobs)
                stats.append(
                    {
                        "source_name": source_name,
                        "tier": tier,
                        "status": "blocked",
                        "count": len(exc.partial_jobs),
                        "needs_local_catchup": tier == 2,
                        "error": str(exc),
                    }
                )
            except httpx.HTTPStatusError as exc:
                is_blocked_code = exc.response.status_code in (401, 403, 429, 999)
                status = "blocked" if is_blocked_code else "error"
                stats.append(
                    {
                        "source_name": source_name,
                        "tier": tier,
                        "status": status,
                        "count": 0,
                        "needs_local_catchup": tier == 2 and is_blocked_code,
                        "error": str(exc),
                    }
                )
            except (httpx.TimeoutException, TimeoutError) as exc:
                stats.append(
                    {
                        "source_name": source_name,
                        "tier": tier,
                        "status": "blocked" if tier == 2 else "timeout",
                        "count": 0,
                        "needs_local_catchup": tier == 2,
                        "error": str(exc),
                    }
                )
            except Exception as exc:
                if tier == 2 and looks_like_block_error(exc):
                    status = "blocked"
                    needs_catchup = True
                elif tier == 1 and ("timeout" in str(exc).lower() or "timed out" in str(exc).lower()):
                    status = "timeout"
                    needs_catchup = False
                else:
                    status = "error"
                    needs_catchup = False
                stats.append(
                    {
                        "source_name": source_name,
                        "tier": tier,
                        "status": status,
                        "count": 0,
                        "needs_local_catchup": needs_catchup,
                        "error": str(exc),
                    }
                )
    finally:
        if own_client:
            http.close()

    return all_jobs, stats


__all__ = [
    "ATS_ADAPTERS",
    "BOARD_ADAPTERS",
    "SourceBlockedError",
    "TIER2_ADAPTERS",
    "canonical_source_name",
    "fetch_ashby_jobs",
    "fetch_dealls_jobs",
    "fetch_glints_jobs",
    "fetch_greenhouse_jobs",
    "fetch_gsheet_directory_jobs",
    "fetch_halodesigners_jobs",
    "fetch_himalayas_jobs",
    "fetch_hiringcafe_jobs",
    "fetch_idnremote_jobs",
    "fetch_jobicy_jobs",
    "fetch_jobspy_site_jobs",
    "fetch_jsonld_career_page",
    "fetch_kalibrr_jobs",
    "fetch_lever_jobs",
    "fetch_remotejobify_jobs",
    "fetch_remoteok_jobs",
    "fetch_remotive_jobs",
    "fetch_smartrecruiters_jobs",
    "fetch_workable_jobs",
    "fetch_workday_jobs",
    "run_sources",
]
