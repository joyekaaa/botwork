import json
import math
import random
import time
from typing import Any
from urllib.parse import quote_plus, urljoin

import httpx
from scrapling.parser import Selector

from ..models import RawJob, RoleConfig
from ._common import (
    DEFAULT_HEADERS,
    SourceBlockedError,
    check_response_blocked,
    detect_region,
    extract_jsonld_job_postings_from_selector,
    extract_jsonld_location,
    extract_queries_from_roles,
    has_turnstile_or_block_marker,
    looks_like_block_error,
    parse_date_str,
    stable_hash_id,
    strip_html,
)

_DEFAULT_TIER2_QUERIES = ["UI/UX Designer", "Product Designer", "Business Analyst"]


def _scrape_jobs_fn():
    from jobspy import scrape_jobs

    return scrape_jobs


def _parse_bool_cell(val: Any) -> bool:
    """Parse JobSpy/JSON boolean values without treating NaN or 'False' strings as True."""
    if val is None:
        return False
    if isinstance(val, bool):
        return val
    if isinstance(val, (int, float)):
        if val != val:
            return False
        return val == 1
    norm = str(val).strip().lower()
    if norm in {"true", "1", "yes"}:
        return True
    if norm in {"false", "0", "no", "", "nan", "none", "nat", "<na>"}:
        return False
    return False


def _safe_float(val: Any) -> float | None:
    if val is None or isinstance(val, bool):
        return None
    try:
        num = float(val)
    except (TypeError, ValueError):
        return None
    return num if math.isfinite(num) else None


def _df_to_postings(
    df: Any,
    source_name: str,
    default_loc: str,
    default_remote: bool,
    forced_region: str | None = None,
    seen_urls: set[str] | None = None,
) -> list[RawJob]:
    jobs: list[RawJob] = []
    if df is None or getattr(df, "empty", True):
        return jobs

    rows = df.to_dict(orient="records") if hasattr(df, "to_dict") else []
    for row in rows:
        url = str(row.get("job_url") or "").strip()
        title = str(row.get("title") or "").strip()
        company = str(row.get("company") or "").strip()
        if not title or not url:
            continue
        if seen_urls is not None:
            if url in seen_urls:
                continue
            seen_urls.add(url)

        raw_loc = row.get("location")
        loc = str(raw_loc).strip() if raw_loc is not None and str(raw_loc).strip() and str(raw_loc).lower() != "nan" else default_loc
        sal_min = _safe_float(row.get("min_amount"))
        sal_max = _safe_float(row.get("max_amount"))
        curr_raw = row.get("currency")
        iv_raw = row.get("interval")
        curr = str(curr_raw).strip() if curr_raw and str(curr_raw).lower() != "nan" else None
        iv = str(iv_raw).strip() if iv_raw and str(iv_raw).lower() != "nan" else None
        emp_raw = row.get("job_type")
        emp_type = str(emp_raw).strip() if emp_raw and str(emp_raw).lower() != "nan" else ""
        desc_raw = row.get("description")
        desc = str(desc_raw) if desc_raw and str(desc_raw).lower() != "nan" else ""
        date_raw = row.get("date_posted")
        date_str = "" if (date_raw is None or str(date_raw).lower() in ("nan", "nat", "none")) else parse_date_str(date_raw)

        jobs.append(
            RawJob(
                job_id=f"jobspy-{stable_hash_id(url)}",
                source=source_name,
                company=company or "Unknown",
                title=title,
                location=loc,
                description=desc,
                url=url,
                date_posted=date_str,
                salary_min=sal_min,
                salary_max=sal_max,
                salary_currency=curr,
                salary_interval=iv,
                employment_type=emp_type,
                is_remote=_parse_bool_cell(row.get("is_remote")) or default_remote or "remote" in loc.lower(),
                region=detect_region(loc, source_name, forced_region),
            )
        )
    return jobs


def fetch_jobspy_site_jobs(
    site_name: str,
    roles: list[RoleConfig],
    config: dict[str, Any] | None = None,
    source_name: str | None = None,
) -> list[RawJob]:
    """Run best-effort JobSpy scraping for a single Tier 2 site across active role queries."""
    cfg = config or {}
    site = str(cfg.get("site_name") or site_name).strip().lower()
    src = source_name or f"jobspy:{site}"
    queries = list(cfg.get("queries") or extract_queries_from_roles(roles, fallback=_DEFAULT_TIER2_QUERIES))
    regions = list(cfg.get("regions") or (["indonesia"] if site == "seek" else ["indonesia", "remote_global"]))

    results_wanted = int(cfg.get("results_per_query") or (8 if site == "linkedin" else 12))
    hours_old = int(cfg.get("hours_old") or 96)
    country_indeed = str(cfg.get("country_indeed") or "Indonesia")
    fetch_description = bool(cfg.get("fetch_description", False))
    delay_min = float(cfg.get("delay_min_sec") or 0.0)
    delay_max = float(cfg.get("delay_max_sec") or 0.0)
    proxies = list(cfg.get("proxies") or [])

    scrape_fn = _scrape_jobs_fn()
    jobs: list[RawJob] = []
    seen_urls: set[str] = set()
    any_ok = False
    blocked_exc: Exception | None = None
    last_exc: Exception | None = None
    call_idx = 0

    region_specs = {
        "indonesia": (False, "indonesia", "Indonesia"),
        "remote_global": (True, "global", "Worldwide" if site == "linkedin" else "Remote"),
    }

    for region_key in regions:
        if blocked_exc is not None:
            break
        default_remote, forced_region, default_loc = region_specs.get(
            region_key,
            (False, "indonesia", "Indonesia"),
        )
        for query in queries:
            if site == "linkedin" and call_idx > 0 and delay_max > 0:
                time.sleep(random.uniform(delay_min, delay_max))
            call_idx += 1

            search_term = (
                f"{query} remote"
                if site == "linkedin" and default_remote and "remote" not in query.lower()
                else query
            )
            kwargs: dict[str, Any] = {
                "site_name": [site],
                "search_term": search_term,
                "location": default_loc,
                "results_wanted": results_wanted,
                "hours_old": hours_old,
            }
            if site == "linkedin":
                kwargs["linkedin_fetch_description"] = fetch_description
            else:
                kwargs["is_remote"] = default_remote
                if site == "indeed":
                    kwargs["country_indeed"] = country_indeed
            if proxies:
                kwargs["proxies"] = proxies

            try:
                df = scrape_fn(**kwargs)
                any_ok = True
                jobs.extend(
                    _df_to_postings(
                        df,
                        source_name=src,
                        default_loc=default_loc,
                        default_remote=default_remote,
                        forced_region=forced_region,
                        seen_urls=seen_urls,
                    )
                )
            except Exception as exc:
                last_exc = exc
                if looks_like_block_error(exc):
                    blocked_exc = exc
                    break

    if blocked_exc is not None:
        raise SourceBlockedError(str(blocked_exc), partial_jobs=jobs)
    if not any_ok and last_exc is not None:
        raise last_exc
    return jobs


def _find_job_lists_in_dict(node: Any) -> list[dict[str, Any]]:
    """Locate job item dicts inside nested API or __NEXT_DATA__ JSON structures."""
    if isinstance(node, list):
        return [item for item in node if isinstance(item, dict) and (item.get("title") or item.get("role") or item.get("name"))]
    if not isinstance(node, dict):
        return []
    for key in ("jobsInPage", "docs", "jobs", "results", "items"):
        val = node.get(key)
        if isinstance(val, list):
            items = [item for item in val if isinstance(item, dict)]
            if items or key in ("jobsInPage", "docs", "jobs"):
                return items
    for val in node.values():
        if isinstance(val, (dict, list)):
            found = _find_job_lists_in_dict(val)
            if found:
                return found
    return []


def _extract_next_data_json(sel: Selector) -> dict[str, Any] | None:
    for script in sel.css("script"):
        if str(script.attrib.get("id") or "") == "__NEXT_DATA__":
            raw = str(script.text or "").strip()
            if not raw:
                continue
            try:
                parsed = json.loads(raw)
                return parsed if isinstance(parsed, dict) else None
            except json.JSONDecodeError:
                return None
    return None


def _item_location(item: dict[str, Any], default_loc: str = "Indonesia") -> str:
    parts: list[str] = []
    for key in ("city", "location", "province", "country"):
        val = item.get(key)
        if isinstance(val, dict):
            name = str(val.get("name") or "").strip()
            if name and name not in parts:
                parts.append(name)
        elif isinstance(val, str) and val.strip() and val.strip() not in parts:
            parts.append(val.strip())
    return ", ".join(parts) or default_loc


def _json_items_to_raw_jobs(
    items: list[dict[str, Any]],
    source_name: str,
    base_url: str,
    seen_ids: set[str],
) -> list[RawJob]:
    jobs: list[RawJob] = []
    for item in items:
        title = str(item.get("title") or item.get("role") or item.get("name") or "").strip()
        if not title:
            continue
        raw_id = str(item.get("id") or item.get("_id") or item.get("slug") or stable_hash_id(f"{title}-{len(seen_ids)}"))
        jid = f"{source_name}-{raw_id}"
        if jid in seen_ids:
            continue
        seen_ids.add(jid)

        comp_raw = item.get("company") or item.get("companyName")
        if isinstance(comp_raw, dict):
            company = str(comp_raw.get("name") or "Unknown").strip()
        else:
            company = str(comp_raw or "Unknown").strip()

        loc = _item_location(item, "Indonesia")
        workplace = str(item.get("workplaceType") or item.get("workMode") or "").strip()
        is_remote = _parse_bool_cell(item.get("isRemote")) or "remote" in f"{workplace} {loc}".lower()

        raw_emp = item.get("employmentTypes") or item.get("employmentType") or item.get("jobType")
        if isinstance(raw_emp, list):
            emp_base = ", ".join(str(x) for x in raw_emp if x)
        else:
            emp_base = str(raw_emp or "")
        emp_type = f"{emp_base} {workplace}".strip()

        raw_url = str(item.get("url") or item.get("applyUrl") or item.get("jobUrl") or "").strip()
        if not raw_url:
            slug = str(item.get("slug") or raw_id).strip()
            if source_name == "glints":
                raw_url = f"https://glints.com/id/opportunities/jobs/{slug}"
            elif source_name == "dealls":
                raw_url = f"https://dealls.com/loker/{slug}"
            else:
                raw_url = base_url

        sal_obj = item.get("salary") if isinstance(item.get("salary"), dict) else {}
        raw_sal_min = item.get("minSalary") if item.get("minSalary") is not None else sal_obj.get("min")
        raw_sal_max = item.get("maxSalary") if item.get("maxSalary") is not None else sal_obj.get("max")
        sal_min = _safe_float(raw_sal_min)
        sal_max = _safe_float(raw_sal_max)
        has_sal = bool(sal_min or sal_max)
        desc = strip_html(str(item.get("description") or "")) or f"{title} at {company} ({loc}). {emp_type}".strip()
        date_posted = parse_date_str(item.get("publishedAt") or item.get("updatedAt") or item.get("createdAt"))

        jobs.append(
            RawJob(
                job_id=jid,
                source=source_name,
                company=company,
                title=title,
                location=loc,
                description=desc,
                url=raw_url,
                date_posted=date_posted,
                salary_min=sal_min,
                salary_max=sal_max,
                salary_currency=("IDR" if has_sal else None),
                salary_interval=("monthly" if has_sal else None),
                employment_type=emp_type,
                is_remote=is_remote,
                region=detect_region(loc, source_name, "indonesia"),
            )
        )
    return jobs


def _jsonld_to_raw_jobs(
    postings: list[dict[str, Any]],
    source_name: str,
    base_url: str,
    seen_ids: set[str],
) -> list[RawJob]:
    jobs: list[RawJob] = []
    for jp in postings:
        title = str(jp.get("title") or "").strip()
        if not title:
            continue
        job_url = str(jp.get("url") or base_url).strip()
        jid = f"{source_name}-jld-{stable_hash_id(f'{job_url}|{title}')}"
        if jid in seen_ids:
            continue
        seen_ids.add(jid)
        org = jp.get("hiringOrganization")
        company = str(org.get("name") if isinstance(org, dict) else (org or "Unknown")).strip()
        loc = extract_jsonld_location(jp.get("jobLocation")) or "Indonesia"
        is_tele = str(jp.get("jobLocationType") or "").upper() == "TELECOMMUTE"
        jobs.append(
            RawJob(
                job_id=jid,
                source=source_name,
                company=company,
                title=title,
                location=loc,
                description=strip_html(jp.get("description", "")),
                url=job_url,
                date_posted=parse_date_str(jp.get("datePosted")),
                employment_type=str(jp.get("employmentType") or ""),
                is_remote=is_tele or "remote" in loc.lower(),
                region=detect_region(loc, source_name, "indonesia"),
            )
        )
    return jobs


def _fetch_tier2_board(
    source_name: str,
    urls: list[str],
    card_href_substrings: tuple[str, ...],
    client: httpx.Client,
) -> list[RawJob]:
    jobs: list[RawJob] = []
    seen_ids: set[str] = set()
    any_ok = False
    blocked_exc: Exception | None = None
    last_exc: Exception | None = None

    for url in urls:
        try:
            resp = client.get(url, headers=DEFAULT_HEADERS, timeout=15.0, follow_redirects=True)
            check_response_blocked(resp, require_non_empty=True)
            resp.raise_for_status()
        except Exception as exc:
            last_exc = exc
            if looks_like_block_error(exc):
                blocked_exc = exc
                break
            continue

        content_type = (resp.headers.get("content-type") or "").lower()
        text = (resp.text or "").strip()

        if "json" in content_type or text.startswith("{") or text.startswith("["):
            try:
                payload = resp.json()
            except ValueError as exc:
                last_exc = exc
                continue
            any_ok = True
            items = _find_job_lists_in_dict(payload)
            jobs.extend(_json_items_to_raw_jobs(items, source_name, url, seen_ids))
            continue

        sel = Selector(resp.text)
        next_data = _extract_next_data_json(sel)
        if next_data is not None:
            items = _find_job_lists_in_dict(next_data)
            if not items:
                reason = has_turnstile_or_block_marker(resp.text)
                if reason:
                    blocked_exc = SourceBlockedError(reason)
                    break
            any_ok = True
            jobs.extend(_json_items_to_raw_jobs(items, source_name, url, seen_ids))
            continue

        jsonld_posts = extract_jsonld_job_postings_from_selector(sel)
        if jsonld_posts:
            parsed_jsonld = _jsonld_to_raw_jobs(jsonld_posts, source_name, url, seen_ids)
            if parsed_jsonld:
                any_ok = True
                jobs.extend(parsed_jsonld)
                continue

        card_links = [
            a
            for a in sel.css("a[href]")
            if any(sub in str(a.attrib.get("href") or "") for sub in card_href_substrings)
        ]
        if card_links:
            parsed_cards: list[RawJob] = []
            matched_card = False
            for a in card_links:
                href = str(a.attrib.get("href") or "").strip()
                full_url = urljoin(url, href)
                text_lines = [t.strip() for t in a.get_all_text(separator="\n", strip=True).splitlines() if t.strip()]
                if not text_lines:
                    continue
                matched_card = True
                title = text_lines[0]
                company = text_lines[1] if len(text_lines) > 1 else "Unknown"
                loc = text_lines[2] if len(text_lines) > 2 else "Indonesia"
                jid = f"{source_name}-html-{stable_hash_id(full_url)}"
                if jid in seen_ids:
                    continue
                seen_ids.add(jid)
                parsed_cards.append(
                    RawJob(
                        job_id=jid,
                        source=source_name,
                        company=company,
                        title=title,
                        location=loc,
                        description=f"{title} at {company} ({loc}).",
                        url=full_url,
                        is_remote="remote" in loc.lower(),
                        region="indonesia",
                    )
                )
            if matched_card:
                any_ok = True
                jobs.extend(parsed_cards)
                continue

        # HTML response with 0 job items: flag Turnstile/interstitial or empty SPA anti-bot gate
        reason = has_turnstile_or_block_marker(resp.text)
        blocked_exc = SourceBlockedError(
            reason or f"{source_name} returned empty/anti-bot HTML without job data"
        )
        break

    if blocked_exc is not None:
        raise SourceBlockedError(str(blocked_exc), partial_jobs=jobs)
    if not any_ok and last_exc is not None:
        raise last_exc
    return jobs


def fetch_glints_jobs(
    roles: list[RoleConfig],
    client: httpx.Client,
    config: dict[str, Any] | None = None,
    source_name: str = "glints",
) -> list[RawJob]:
    """Best-effort plain httpx + Scrapling Selector fetcher for Glints Indonesia."""
    cfg = config or {}
    queries = list(cfg.get("queries") or extract_queries_from_roles(roles, fallback=_DEFAULT_TIER2_QUERIES))
    country = str(cfg.get("country") or "ID")
    custom_url = str(cfg.get("url") or "").strip()
    if custom_url:
        urls = [custom_url]
    else:
        urls = [
            f"https://glints.com/id/opportunities/jobs/explore?keyword={quote_plus(q)}&country={quote_plus(country)}"
            for q in queries
        ]
    return _fetch_tier2_board(source_name, urls, ("/opportunities/jobs/",), client)


def fetch_dealls_jobs(
    roles: list[RoleConfig],
    client: httpx.Client,
    config: dict[str, Any] | None = None,
    source_name: str = "dealls",
) -> list[RawJob]:
    """Best-effort plain httpx + Scrapling Selector fetcher for Dealls Indonesia."""
    cfg = config or {}
    queries = list(cfg.get("queries") or extract_queries_from_roles(roles, fallback=_DEFAULT_TIER2_QUERIES))
    custom_url = str(cfg.get("url") or "").strip()
    if custom_url:
        urls = [custom_url]
    else:
        urls = [
            f"https://api.sejutacita.id/v1/explore-job/job?page=1&limit=20&search={quote_plus(q)}"
            for q in queries
        ]
    return _fetch_tier2_board(source_name, urls, ("/loker/", "/lowongan/"), client)


def run_tier2_source(
    adapter: str,
    slug_or_key: str,
    source_name: str,
    config: dict[str, Any],
    roles: list[RoleConfig],
    client: httpx.Client,
) -> list[RawJob]:
    """Dispatch a Tier 2 source config entry with graceful block detection."""
    if adapter == "jobspy":
        return fetch_jobspy_site_jobs(slug_or_key, roles, config=config, source_name=source_name)
    if adapter == "glints":
        return fetch_glints_jobs(roles, client, config=config, source_name=source_name)
    if adapter == "dealls":
        return fetch_dealls_jobs(roles, client, config=config, source_name=source_name)
    raise ValueError(f"Unsupported Tier 2 adapter: {adapter}")
