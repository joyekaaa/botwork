from collections.abc import Callable
from datetime import date, datetime
import socket
from typing import Any

import httpx

from .cli import WIB, discover_enrich_and_ingest
from .client import WorkerClient

DEFAULT_CONNECTIVITY_HOST = "boards-api.greenhouse.io"
DEFAULT_CONNECTIVITY_PORT = 443


def now_wib_dt() -> datetime:
    """Return current timezone-aware datetime in WIB (UTC+7)."""
    return datetime.now(WIB)


def _to_wib(dt: datetime) -> datetime:
    return dt.astimezone(WIB) if dt.tzinfo is not None else dt.replace(tzinfo=WIB)


def should_run_catchup(
    now_wib: datetime,
    min_hour: int = 9,
    min_minute: int = 5,
) -> tuple[bool, str]:
    """Enforce Mon-Fri >= 09:05 WIB catch-up schedule window."""
    local_dt = _to_wib(now_wib)
    if local_dt.weekday() >= 5:
        return False, f"Weekend in WIB ({local_dt.strftime('%A')}); catch-up runs Mon-Fri only."
    if (local_dt.hour, local_dt.minute) < (min_hour, min_minute):
        return (
            False,
            f"Before {min_hour:02d}:{min_minute:02d} WIB (now {local_dt.strftime('%H:%M')} WIB); waiting for cloud discovery.",
        )
    return True, "Eligible for local catch-up"


def check_network(
    host: str = DEFAULT_CONNECTIVITY_HOST,
    port: int = DEFAULT_CONNECTIVITY_PORT,
    timeout: float = 2.0,
) -> bool:
    """Perform a brief TCP connectivity check before querying Worker."""
    try:
        with socket.create_connection((host, port), timeout=timeout):
            return True
    except OSError:
        return False


def run_local_catchup(
    client: WorkerClient,
    *,
    now_wib: datetime | None = None,
    min_hour: int = 9,
    min_minute: int = 5,
    check_network_fn: Callable[[], bool] | None = None,
    source_client: httpx.Client | None = None,
    now_utc: datetime | None = None,
) -> dict[str, Any]:
    """Retry only cloud-blocked Tier 2 sources on residential IP when pending_sources is non-empty."""
    local_dt = _to_wib(now_wib if now_wib is not None else now_wib_dt())
    run_date_str = local_dt.date().isoformat()

    eligible, reason = should_run_catchup(local_dt, min_hour=min_hour, min_minute=min_minute)
    if not eligible:
        return {"status": "skipped", "reason": reason, "run_date": run_date_str}

    net_check = check_network_fn if check_network_fn is not None else check_network
    if not net_check():
        return {"status": "skipped", "reason": "No network connectivity", "run_date": run_date_str}

    pending = client.get_pending_catchup(run_date_str)
    pending_sources = [
        str(src).strip()
        for src in (pending.get("pending_sources") or [])
        if str(src).strip()
    ]
    effective_date_str = str(pending.get("run_date") or run_date_str)

    if not pending_sources:
        return {
            "status": "noop",
            "reason": "No pending Tier 2 catch-up sources",
            "run_date": effective_date_str,
            "pending_sources": [],
        }

    ingest_res = discover_enrich_and_ingest(
        client,
        sources_list=pending.get("sources") or [],
        raw_roles=pending.get("roles") or [],
        raw_seen_hashes=pending.get("seen_hashes") or [],
        run_date=date.fromisoformat(effective_date_str),
        run_mode="local_catchup",
        cap=10,
        max_per_company=2,
        only_tier2_keys=set(pending_sources),
        source_client=source_client,
        now_utc=now_utc,
    )
    return {
        "status": "completed",
        "run_date": effective_date_str,
        "pending_sources": pending_sources,
        **ingest_res,
    }
