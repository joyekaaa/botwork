import argparse
from datetime import date, datetime, timedelta, timezone
import json
import logging
import os
from pathlib import Path
import sys
from typing import Any

import httpx
import yaml

from . import enricher, sources
from .client import WorkerClient
from .models import RoleConfig

WIB = timezone(timedelta(hours=7), name="WIB")
SCRAPER_DIR = Path(__file__).resolve().parent.parent
DEFAULT_ROLES_PATH = SCRAPER_DIR / "config" / "roles.yaml"
DEFAULT_SOURCES_PATH = SCRAPER_DIR / "config" / "seed_sources.yaml"
DEFAULT_DOTENV_PATHS = (
    Path.cwd() / ".env",
    SCRAPER_DIR / ".env",
    SCRAPER_DIR.parent / ".env",
)

logger = logging.getLogger("job_radar.cli")


def _configure_logging() -> None:
    if logger.handlers:
        return
    handler: logging.Handler = (
        logging.StreamHandler(sys.stderr) if sys.stderr is not None else logging.NullHandler()
    )
    handler.setFormatter(logging.Formatter("%(asctime)s [%(levelname)s] %(message)s"))
    logger.addHandler(handler)
    logger.setLevel(logging.INFO)


def today_wib(now_wib: datetime | None = None) -> date:
    """Return the current calendar date in WIB (UTC+7)."""
    if now_wib is None:
        return datetime.now(WIB).date()
    return (now_wib.astimezone(WIB) if now_wib.tzinfo is not None else now_wib).date()


def _read_dotenv_vars(paths: tuple[Path, ...] | None = None) -> dict[str, str]:
    loaded: dict[str, str] = {}
    for env_path in (DEFAULT_DOTENV_PATHS if paths is None else paths):
        if not env_path.is_file():
            continue
        for raw_line in env_path.read_text(encoding="utf-8-sig").splitlines():
            line = raw_line.strip()
            if not line or line.startswith("#"):
                continue
            if line.startswith("export "):
                line = line[7:].strip()
            if "=" not in line:
                continue
            key, val = line.split("=", 1)
            key = key.strip()
            val = val.strip()
            if len(val) >= 2 and val[0] == val[-1] and val[0] in {"'", '"'}:
                val = val[1:-1]
            if key and key not in loaded:
                loaded[key] = val
    return loaded


def resolve_worker_credentials() -> tuple[str, str]:
    """Read WORKER_BASE_URL and INTERNAL_API_TOKEN from environment or local .env files."""
    base_url = os.environ.get("WORKER_BASE_URL", "").strip()
    token = os.environ.get("INTERNAL_API_TOKEN", "").strip()
    if not base_url or not token:
        dotenv_vars = _read_dotenv_vars()
        base_url = base_url or dotenv_vars.get("WORKER_BASE_URL", "").strip()
        token = token or dotenv_vars.get("INTERNAL_API_TOKEN", "").strip()
    missing: list[str] = []
    if not base_url:
        missing.append("WORKER_BASE_URL")
    if not token:
        missing.append("INTERNAL_API_TOKEN")
    if missing:
        raise ValueError(f"Missing required environment variable(s): {', '.join(missing)}")
    return base_url, token


def load_seed_payload(
    roles_path: Path = DEFAULT_ROLES_PATH,
    sources_path: Path = DEFAULT_SOURCES_PATH,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Load roles.yaml and seed_sources.yaml into the exact Worker POST /api/internal/seed schema."""
    roles_doc = yaml.safe_load(roles_path.read_text(encoding="utf-8")) or {}
    sources_doc = yaml.safe_load(sources_path.read_text(encoding="utf-8")) or {}

    roles: list[dict[str, Any]] = []
    for idx, entry in enumerate(roles_doc.get("roles") or []):
        roles.append(
            {
                "slug": str(entry["slug"]).strip(),
                "display_name": str(entry["display_name"]).strip(),
                "keywords": [str(k) for k in (entry.get("keywords") or [])],
                "exclude_keywords": [str(k) for k in (entry.get("exclude_keywords") or [])],
                "queries": [str(q) for q in (entry.get("queries") or [])],
                "sort_order": int(idx if entry.get("sort_order") is None else entry["sort_order"]),
                "priority": int(50 if entry.get("priority") is None else entry["priority"]),
            }
        )

    seed_sources: list[dict[str, Any]] = []
    for entry in sources_doc.get("sources") or []:
        raw_cfg = entry.get("config")
        raw_active = entry.get("is_active")
        seed_sources.append(
            {
                "adapter": str(entry["adapter"]).strip(),
                "slug_or_key": str(entry["slug_or_key"]).strip(),
                "display_name": str(entry["display_name"]).strip(),
                "tier": 2 if int(entry.get("tier", 1)) == 2 else 1,
                "config": dict(raw_cfg) if isinstance(raw_cfg, dict) else {},
                "is_active": 1 if (raw_active is None or raw_active) else 0,
            }
        )

    return roles, seed_sources


def parse_role_configs(raw_roles: list[dict[str, Any]]) -> list[RoleConfig]:
    """Convert Worker role JSON dicts into deduplicated RoleConfig dataclasses."""
    parsed: list[RoleConfig] = []
    seen_slugs: set[str] = set()
    for idx, item in enumerate(raw_roles):
        slug = str(item.get("slug") or "").strip()
        if not slug or slug in seen_slugs:
            continue
        seen_slugs.add(slug)
        parsed.append(
            RoleConfig(
                slug=slug,
                display_name=str(item.get("display_name") or slug).strip(),
                keywords=[str(k) for k in (item.get("keywords") or [])],
                exclude_keywords=[str(k) for k in (item.get("exclude_keywords") or [])],
                queries=[str(q) for q in (item.get("queries") or [])],
                sort_order=int(idx if item.get("sort_order") is None else item["sort_order"]),
                priority=int(50 if item.get("priority") is None else item["priority"]),
            )
        )
    return parsed


def discover_enrich_and_ingest(
    client: WorkerClient,
    *,
    sources_list: list[dict[str, Any]],
    raw_roles: list[dict[str, Any]],
    raw_seen_hashes: list[str] | set[str],
    run_date: date,
    run_mode: str,
    cap: int,
    max_per_company: int = 2,
    force: bool = False,
    only_tier2_keys: set[str] | None = None,
    source_client: httpx.Client | None = None,
    now_utc: datetime | None = None,
) -> dict[str, Any]:
    """Run source discovery, enrich/select per active role, and POST /api/internal/ingest."""
    role_configs = parse_role_configs(raw_roles)
    seen_hashes = {str(h) for h in raw_seen_hashes if h}

    if not role_configs:
        return client.post_ingest(run_date.isoformat(), run_mode, [], [], force=force)

    raw_jobs, source_stats = sources.run_sources(
        sources_list,
        role_configs,
        client=source_client,
        only_tier2_keys=only_tier2_keys,
        now_utc=now_utc,
    )

    raw_counts_by_source: dict[str, int] = {}
    for job in raw_jobs:
        raw_counts_by_source[job.source] = raw_counts_by_source.get(job.source, 0) + 1

    assigned_by_role = enricher.assign_roles(raw_jobs, role_configs)

    jobs_payload: list[dict[str, Any]] = []
    logs_payload: list[dict[str, Any]] = []
    for role in role_configs:
        selected, logs_by_src = enricher.enrich_and_select_for_role(
            assigned_by_role.get(role.slug, []),
            role,
            seen_hashes,
            today=run_date,
            cap=cap,
            max_per_company=max_per_company,
            source_stats=source_stats,
            raw_counts_by_source=raw_counts_by_source,
        )
        jobs_payload.extend(job.to_ingest_dict() for job in selected)
        logs_payload.extend(log.to_ingest_dict() for log in logs_by_src.values())

    return client.post_ingest(run_date.isoformat(), run_mode, jobs_payload, logs_payload, force=force)


def run_seed(
    client: WorkerClient,
    *,
    roles_path: Path = DEFAULT_ROLES_PATH,
    sources_path: Path = DEFAULT_SOURCES_PATH,
) -> dict[str, Any]:
    """Seed Worker D1 roles and sources_registry from YAML configuration."""
    roles, seed_sources = load_seed_payload(roles_path=roles_path, sources_path=sources_path)
    return client.post_seed(roles, seed_sources)


def run_cloud(
    client: WorkerClient,
    *,
    run_date: date | None = None,
    force: bool = False,
    source_client: httpx.Client | None = None,
    now_utc: datetime | None = None,
) -> dict[str, Any]:
    """Execute full cloud discovery across active Worker sources and post ingest payload."""
    effective_date = run_date or today_wib()
    run_date_iso = effective_date.isoformat()
    snapshot = client.get_sources(run_date=run_date_iso)
    if snapshot.get("cloud_run_completed_today") and not force:
        return {
            "status": "noop",
            "reason": "already_completed_today",
            "run_date": run_date_iso,
        }
    return discover_enrich_and_ingest(
        client,
        sources_list=snapshot.get("sources") or [],
        raw_roles=snapshot.get("roles") or [],
        raw_seen_hashes=snapshot.get("seen_hashes") or [],
        run_date=effective_date,
        run_mode="cloud",
        cap=20,
        max_per_company=2,
        force=force,
        source_client=source_client,
        now_utc=now_utc,
    )


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Job Radar Discord scraper CLI")
    parser.add_argument(
        "--mode",
        required=True,
        choices=["seed", "cloud", "local-catchup"],
        help="Execution mode: seed, cloud, or local-catchup",
    )
    parser.add_argument(
        "--date",
        default=None,
        help="Optional run date override in YYYY-MM-DD (WIB)",
    )
    parser.add_argument(
        "--force",
        action="store_true",
        help="Force cloud run even if today's cloud run already completed",
    )
    return parser


def main(argv: list[str] | None = None) -> int:
    _configure_logging()
    parser = build_parser()
    args = parser.parse_args(argv)

    override_date: date | None = None
    if args.date:
        try:
            override_date = date.fromisoformat(args.date)
        except ValueError as exc:
            logger.error("Invalid --date %r: %s", args.date, exc)
            return 1

    try:
        base_url, token = resolve_worker_credentials()
    except ValueError as exc:
        logger.error("%s", exc)
        return 1

    try:
        with WorkerClient(base_url, token) as client:
            if args.mode == "seed":
                result = run_seed(client)
            elif args.mode == "cloud":
                result = run_cloud(client, run_date=override_date, force=args.force)
            else:
                from .local_runner import now_wib_dt, run_local_catchup

                now_dt = (
                    datetime(override_date.year, override_date.month, override_date.day, 9, 5, tzinfo=WIB)
                    if override_date is not None
                    else now_wib_dt()
                )
                result = run_local_catchup(client, now_wib=now_dt)
    except Exception as exc:
        logger.error("CLI mode %s failed: %s", args.mode, exc)
        return 1

    logger.info("Mode %s finished: %s", args.mode, json.dumps(result, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
