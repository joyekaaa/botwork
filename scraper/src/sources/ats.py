import re
import time
from typing import Any
from urllib.parse import quote_plus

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
    has_turnstile_or_block_marker,
    parse_date_str,
    stable_hash_id,
    strip_html,
)

_DEFAULT_DETAIL_HINTS = ("design", "ux", "ui", "analyst")


def _to_float(raw: Any) -> float | None:
    if raw is None or isinstance(raw, bool):
        return None
    try:
        return float(raw)
    except (TypeError, ValueError):
        return None


def _derive_company_name(config: dict[str, Any], slug_or_key: str, display_name: str = "") -> str:
    company = str(config.get("company") or "").strip()
    if company:
        return company
    cleaned_disp = re.sub(r"\s*\([^)]+\)\s*$", "", display_name or "").strip()
    if cleaned_disp:
        return cleaned_disp
    base = slug_or_key.split("/")[0].replace("-", " ").replace("_", " ").strip()
    return base.title() if base else "Unknown"


def fetch_greenhouse_jobs(
    slug: str,
    company: str,
    client: httpx.Client,
    region: str | None = None,
    source_name: str | None = None,
) -> list[RawJob]:
    """Fetch jobs from Greenhouse public boards API."""
    url = f"https://boards-api.greenhouse.io/v1/boards/{quote_plus(slug)}/jobs?content=true"
    resp = client.get(url, headers=DEFAULT_HEADERS, timeout=15.0)
    check_response_blocked(resp)
    resp.raise_for_status()
    payload = resp.json()

    src = source_name or f"greenhouse:{slug}"
    jobs: list[RawJob] = []
    for item in payload.get("jobs", []):
        if not isinstance(item, dict):
            continue
        loc = str((item.get("location") or {}).get("name") or "")
        desc = strip_html(item.get("content", ""))
        jobs.append(
            RawJob(
                job_id=f"gh-{slug}-{item.get('id')}",
                source=src,
                company=company,
                title=str(item.get("title") or ""),
                location=loc,
                description=desc,
                url=str(item.get("absolute_url") or ""),
                date_posted=parse_date_str(item.get("updated_at") or item.get("first_published")),
                is_remote="remote" in loc.lower() or "anywhere" in loc.lower(),
                region=detect_region(loc, src, region),
            )
        )
    return jobs


def fetch_lever_jobs(
    slug: str,
    company: str,
    client: httpx.Client,
    region: str | None = None,
    source_name: str | None = None,
) -> list[RawJob]:
    """Fetch jobs from Lever public postings API."""
    url = f"https://api.lever.co/v0/postings/{quote_plus(slug)}?mode=json"
    resp = client.get(url, headers=DEFAULT_HEADERS, timeout=15.0)
    check_response_blocked(resp)
    resp.raise_for_status()
    items = resp.json()

    src = source_name or f"lever:{slug}"
    jobs: list[RawJob] = []
    for item in items if isinstance(items, list) else []:
        if not isinstance(item, dict):
            continue
        cats = item.get("categories") or {}
        loc = str(cats.get("location") or "")
        commitment = str(cats.get("commitment") or "")
        desc = str(item.get("descriptionPlain") or "") or strip_html(item.get("description", ""))
        workplace = str(item.get("workplaceType") or "").lower()
        jobs.append(
            RawJob(
                job_id=f"lever-{slug}-{item.get('id')}",
                source=src,
                company=company,
                title=str(item.get("text") or ""),
                location=loc,
                description=desc,
                url=str(item.get("hostedUrl") or ""),
                date_posted=parse_date_str(item.get("createdAt")),
                employment_type=commitment,
                is_remote=(workplace == "remote" or "remote" in loc.lower()),
                region=detect_region(loc, src, region),
            )
        )
    return jobs


def fetch_ashby_jobs(
    slug: str,
    company: str,
    client: httpx.Client,
    region: str | None = None,
    source_name: str | None = None,
) -> list[RawJob]:
    """Fetch jobs from Ashby public posting API."""
    url = f"https://api.ashbyhq.com/posting-api/job-board/{quote_plus(slug)}?includeCompensation=true"
    resp = client.get(url, headers=DEFAULT_HEADERS, timeout=15.0)
    check_response_blocked(resp)
    resp.raise_for_status()
    payload = resp.json()

    src = source_name or f"ashby:{slug}"
    jobs: list[RawJob] = []
    for item in payload.get("jobs", []):
        if not isinstance(item, dict):
            continue
        raw_loc = item.get("location")
        loc = str(raw_loc.get("name") if isinstance(raw_loc, dict) else (raw_loc or ""))
        desc = str(item.get("descriptionPlain") or "") or strip_html(item.get("descriptionHtml", ""))
        jobs.append(
            RawJob(
                job_id=f"ashby-{slug}-{item.get('id')}",
                source=src,
                company=company,
                title=str(item.get("title") or ""),
                location=loc,
                description=desc,
                url=str(item.get("jobUrl") or ""),
                date_posted=parse_date_str(item.get("publishedAt")),
                employment_type=str(item.get("employmentType") or ""),
                is_remote=bool(item.get("isRemote")) or "remote" in loc.lower(),
                region=detect_region(loc, src, region),
            )
        )
    return jobs


def fetch_smartrecruiters_jobs(
    slug: str,
    company: str,
    client: httpx.Client,
    country: str = "",
    region: str | None = None,
    source_name: str | None = None,
    roles: list[RoleConfig] | None = None,
    max_detail_fetches: int = 20,
) -> list[RawJob]:
    """Fetch postings from SmartRecruiters public API with selective detail description fetch."""
    url = f"https://api.smartrecruiters.com/v1/companies/{quote_plus(slug)}/postings?limit=50"
    if country:
        url += f"&country={quote_plus(country)}"
    resp = client.get(url, headers=DEFAULT_HEADERS, timeout=15.0)
    check_response_blocked(resp)
    resp.raise_for_status()

    detail_hints = tuple(
        {
            kw.strip().lower()
            for role in (roles or [])
            for kw in role.keywords
            if kw.strip()
        }
        or _DEFAULT_DETAIL_HINTS
    )

    src = source_name or f"smartrecruiters:{slug}"
    jobs: list[RawJob] = []
    detail_count = 0

    for item in resp.json().get("content", []):
        if not isinstance(item, dict):
            continue
        title = str(item.get("name") or "")
        loc_obj = item.get("location") or {}
        loc = str(
            loc_obj.get("fullLocation")
            or ", ".join(p for p in [str(loc_obj.get("city") or ""), str(loc_obj.get("country") or "")] if p)
        )
        is_remote = bool(loc_obj.get("remote")) or "remote" in loc.lower()
        is_hybrid = bool(loc_obj.get("hybrid"))
        emp_label = str(((item.get("typeOfEmployment") or {}).get("label")) or "")
        if is_hybrid and "hybrid" not in emp_label.lower():
            emp_label = f"{emp_label} hybrid".strip()

        desc = f"{title} at {company} ({loc})."
        ref_url = str(item.get("ref") or "").strip()
        title_l = title.lower()
        should_fetch_detail = any(h in title_l for h in detail_hints) or any(
            h in title_l for h in _DEFAULT_DETAIL_HINTS
        )
        if ref_url and should_fetch_detail and detail_count < max_detail_fetches:
            detail_count += 1
            try:
                detail = client.get(ref_url, headers=DEFAULT_HEADERS, timeout=10.0)
                if detail.status_code == 200:
                    sections = ((detail.json().get("jobAd") or {}).get("sections")) or {}
                    parts = [
                        strip_html(sec.get("text", ""))
                        for sec in sections.values()
                        if isinstance(sec, dict)
                    ]
                    joined = "\n".join(p for p in parts if p)
                    if joined:
                        desc = joined
            except Exception:
                pass

        jobs.append(
            RawJob(
                job_id=f"sr-{slug}-{item.get('id')}",
                source=src,
                company=company,
                title=title,
                location=loc or ("Indonesia" if region == "indonesia" else ""),
                description=desc,
                url=f"https://jobs.smartrecruiters.com/{slug}/{item.get('id')}",
                date_posted=parse_date_str(item.get("releasedDate")),
                employment_type=emp_label,
                is_remote=is_remote,
                region=detect_region(loc, src, region),
            )
        )
    return jobs


def fetch_workable_jobs(
    slug: str,
    company: str,
    client: httpx.Client,
    region: str | None = None,
    source_name: str | None = None,
) -> list[RawJob]:
    """Fetch postings from Workable public widget API."""
    url = f"https://apply.workable.com/api/v1/widget/accounts/{quote_plus(slug)}"
    resp = client.get(url, headers=DEFAULT_HEADERS, timeout=15.0)
    check_response_blocked(resp)
    resp.raise_for_status()

    src = source_name or f"workable:{slug}"
    jobs: list[RawJob] = []
    for item in resp.json().get("jobs", []):
        if not isinstance(item, dict):
            continue
        loc = ", ".join(p for p in [str(item.get("city") or ""), str(item.get("country") or "")] if p)
        emp_type = str(item.get("employment_type") or "")
        jobs.append(
            RawJob(
                job_id=f"workable-{slug}-{item.get('shortcode')}",
                source=src,
                company=company,
                title=str(item.get("title") or ""),
                location=loc or ("Indonesia" if region == "indonesia" else ""),
                description=f"{item.get('title', '')} at {company} ({loc}). Employment: {emp_type}".strip(),
                url=str(item.get("url") or f"https://apply.workable.com/{slug}/"),
                date_posted=parse_date_str(item.get("published_on")),
                employment_type=emp_type,
                is_remote=bool(item.get("telecommuting")) or "remote" in loc.lower(),
                region=detect_region(loc, src, region),
            )
        )
    return jobs


def fetch_workday_jobs(
    url: str,
    base_url: str,
    company: str,
    client: httpx.Client,
    search_text: str = "Indonesia",
    region: str | None = None,
    delay_sec: float = 0.0,
    source_name: str | None = None,
) -> list[RawJob]:
    """Fetch postings from Workday CXS endpoint."""
    if delay_sec > 0:
        time.sleep(delay_sec)
    headers = {**DEFAULT_HEADERS, "Content-Type": "application/json", "Accept": "application/json"}
    resp = client.post(
        url,
        headers=headers,
        json={"limit": 20, "offset": 0, "searchText": search_text},
        timeout=15.0,
    )
    check_response_blocked(resp)
    resp.raise_for_status()
    if not resp.text.strip():
        return []
    payload = resp.json()

    src = source_name or f"workday:{company}"
    jobs: list[RawJob] = []
    for item in payload.get("jobPostings", []):
        if not isinstance(item, dict):
            continue
        ext_path = str(item.get("externalPath") or "")
        loc = str(item.get("locationsText") or search_text)
        full_url = f"{base_url.rstrip('/')}{ext_path}" if ext_path.startswith("/") else (ext_path or base_url)
        jobs.append(
            RawJob(
                job_id=f"wd-{stable_hash_id(full_url)}",
                source=src,
                company=company,
                title=str(item.get("title") or ""),
                location=loc,
                description=f"{item.get('title', '')} at {company} ({loc}).",
                url=full_url,
                date_posted=str(item.get("postedOn") or ""),
                is_remote="remote" in loc.lower(),
                region=detect_region(loc, src, region),
            )
        )
    return jobs


def _resolve_workday_urls(config: dict[str, Any], slug_or_key: str) -> tuple[str, str]:
    cxs_url = str(config.get("url") or "").strip()
    base_url = str(config.get("base_url") or "").strip()
    if cxs_url:
        return cxs_url, base_url or cxs_url

    host = str(config.get("host") or "").strip()
    base_path = str(config.get("base_path") or "").strip()
    if not host:
        raise ValueError(f"Workday source {slug_or_key!r} missing url/host config")
    tenant = host.split(".")[0]
    if "/" in slug_or_key:
        site = slug_or_key.split("/", 1)[1]
    else:
        site = base_path.strip("/").split("/")[-1]
    cxs_url = f"https://{host}/wday/cxs/{tenant}/{site}/jobs"
    base_url = f"https://{host}{base_path}" if base_path else f"https://{host}/{site}"
    return cxs_url, base_url


def fetch_jsonld_career_page(
    url: str,
    company_name: str,
    client: httpx.Client,
    region: str | None = None,
    source_name: str | None = None,
) -> list[RawJob]:
    """Fetch schema.org JobPosting items from an HTML career page using Scrapling Selector."""
    resp = client.get(url, headers=DEFAULT_HEADERS, timeout=15.0, follow_redirects=True)
    check_response_blocked(resp)
    resp.raise_for_status()

    sel = Selector(resp.text)
    postings = extract_jsonld_job_postings_from_selector(sel)

    src = source_name or f"jsonld:{company_name}"
    jobs: list[RawJob] = []
    for idx, jp in enumerate(postings):
        title = str(jp.get("title") or "").strip()
        if not title:
            continue
        org_raw = jp.get("hiringOrganization")
        if isinstance(org_raw, dict):
            org = str(org_raw.get("name") or company_name).strip()
        elif isinstance(org_raw, str) and org_raw.strip():
            org = org_raw.strip()
        else:
            org = company_name

        loc_type = str(jp.get("jobLocationType") or "").upper()
        is_telecommute = loc_type == "TELECOMMUTE"
        parsed_loc = extract_jsonld_location(jp.get("jobLocation"))
        if is_telecommute:
            loc_str = parsed_loc if (parsed_loc and "remote" in parsed_loc.lower()) else (f"Remote - {parsed_loc}" if parsed_loc else "Remote")
        else:
            loc_str = parsed_loc or company_name

        base_sal = jp.get("baseSalary") if isinstance(jp.get("baseSalary"), dict) else {}
        val = base_sal.get("value") if isinstance(base_sal.get("value"), dict) else {}
        unit_text = str(val.get("unitText") or "").lower()
        interval = (
            "yearly"
            if "year" in unit_text
            else ("monthly" if "month" in unit_text else ("hourly" if "hour" in unit_text else ("weekly" if "week" in unit_text else None)))
        )
        sal_min = _to_float(val.get("minValue") if val.get("minValue") is not None else val.get("value"))
        sal_max = _to_float(val.get("maxValue"))

        raw_emp = jp.get("employmentType")
        emp_type = ", ".join(str(x) for x in raw_emp if x) if isinstance(raw_emp, list) else str(raw_emp or "")
        job_url = str(jp.get("url") or url).strip()

        jobs.append(
            RawJob(
                job_id=f"jsonld-{stable_hash_id(f'{job_url}|{title}|{idx}')}",
                source=src,
                company=org,
                title=title,
                location=loc_str,
                description=strip_html(jp.get("description", "")),
                url=job_url,
                date_posted=parse_date_str(jp.get("datePosted")),
                salary_min=sal_min,
                salary_max=sal_max,
                salary_currency=str(base_sal.get("currency") or "") or None,
                salary_interval=interval,
                employment_type=emp_type,
                is_remote=is_telecommute or "remote" in loc_str.lower(),
                region=detect_region(loc_str, src, region),
            )
        )
    if not jobs:
        reason = has_turnstile_or_block_marker(resp.text)
        if reason:
            raise SourceBlockedError(reason)
    return jobs


def run_ats_source(
    adapter: str,
    slug_or_key: str,
    source_name: str,
    config: dict[str, Any],
    roles: list[RoleConfig],
    client: httpx.Client,
    display_name: str = "",
) -> list[RawJob]:
    """Dispatch a Tier 1 ATS source config entry to the appropriate ATS fetcher."""
    company = _derive_company_name(config, slug_or_key, display_name)
    region = config.get("region")

    if adapter == "greenhouse":
        token = str(config.get("board_token") or config.get("slug") or slug_or_key)
        return fetch_greenhouse_jobs(token, company, client, region=region, source_name=source_name)
    if adapter == "lever":
        slug = str(config.get("slug") or slug_or_key)
        return fetch_lever_jobs(slug, company, client, region=region, source_name=source_name)
    if adapter == "ashby":
        slug = str(config.get("slug") or slug_or_key)
        return fetch_ashby_jobs(slug, company, client, region=region, source_name=source_name)
    if adapter == "smartrecruiters":
        slug = str(config.get("company_identifier") or config.get("slug") or slug_or_key)
        country = str(config.get("country") or "")
        return fetch_smartrecruiters_jobs(
            slug,
            company,
            client,
            country=country,
            region=region,
            source_name=source_name,
            roles=roles,
        )
    if adapter == "workable":
        slug = str(config.get("slug") or slug_or_key)
        return fetch_workable_jobs(slug, company, client, region=region, source_name=source_name)
    if adapter == "workday":
        cxs_url, base_url = _resolve_workday_urls(config, slug_or_key)
        return fetch_workday_jobs(
            cxs_url,
            base_url,
            company,
            client,
            search_text=str(config.get("search_text") or "Indonesia"),
            region=region,
            delay_sec=float(config.get("delay_sec") or 0.0),
            source_name=source_name,
        )
    if adapter == "jsonld":
        page_url = str(config.get("url") or "").strip()
        if not page_url:
            raise ValueError(f"JSON-LD source {source_name!r} missing url")
        return fetch_jsonld_career_page(page_url, company, client, region=region, source_name=source_name)
    raise ValueError(f"Unsupported ATS adapter: {adapter}")
