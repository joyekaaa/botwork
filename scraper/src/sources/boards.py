from datetime import datetime, timezone
import io
import json
import os
import re
from typing import Any
from urllib.parse import quote_plus, urljoin
import xml.etree.ElementTree as ET
import zipfile

import httpx
from scrapling.parser import Selector

from ..dedup import normalize_url
from ..models import RawJob, RoleConfig
from ._common import (
    DEFAULT_HEADERS,
    SourceBlockedError,
    check_response_blocked,
    detect_region,
    extract_queries_from_roles,
    has_turnstile_or_block_marker,
    parse_date_str,
    parse_utc_datetime,
    stable_hash_id,
    strip_html,
)

_DEFAULT_BOARD_QUERIES = ["UI/UX Designer", "Product Designer", "Business Analyst"]
_DEFAULT_RJ_URLS = [
    "https://remotejobify.app/remote-jobs/indonesia/design/",
    "https://remotejobify.app/remote-jobs/indonesia/product/",
    "https://remotejobify.app/remote-jobs/indonesia/data/",
    "https://remotejobify.app/remote-jobs/indonesia/operations/",
]

_RJ_JOB_HREF_RE = re.compile(r"^/jobs/([a-f0-9-]+)/?$")
_RJ_QUOTED_LOC_RE = re.compile(r"[“\"]([^”\"]+)[”\"]")
_RJ_EMP_RE = re.compile(r"\b(Full-time|Part-time|Contract|Freelance|Internship)\b", re.IGNORECASE)

_HC_HEADER_RE = re.compile(r"^### \[(.+?)\]\((https?://[^\s)]+)\)", re.MULTILINE)
_HC_COMPANY_RE = re.compile(r"^\*\*([^*]+)\*\*\s*$", re.MULTILINE)
_HC_META_RE = re.compile(r"^- \*\*([^:*]+):\*\*\s*(.+)$", re.MULTILINE)


def fetch_kalibrr_jobs(
    queries: list[str],
    client: httpx.Client,
    country: str = "Indonesia",
    limit_per_query: int = 25,
    source_name: str = "kalibrr",
) -> list[RawJob]:
    """Fetch Indonesian jobs from Kalibrr's public job board search API."""
    jobs: list[RawJob] = []
    seen_ids: set[str] = set()
    for q in queries:
        url = (
            f"https://www.kalibrr.com/kjs/job_board/search"
            f"?limit={limit_per_query}&offset=0&country={quote_plus(country)}&text={quote_plus(q)}"
        )
        resp = client.get(url, headers=DEFAULT_HEADERS, timeout=15.0)
        check_response_blocked(resp)
        resp.raise_for_status()
        for item in resp.json().get("jobs", []):
            if not isinstance(item, dict):
                continue
            jid = f"kalibrr-{item.get('id')}"
            if jid in seen_ids:
                continue
            seen_ids.add(jid)

            g_loc = (item.get("google_location") or {}).get("address_components") or {}
            city = g_loc.get("city") or g_loc.get("region") or ""
            loc_country = g_loc.get("country") or country
            loc_str = ", ".join(p for p in [str(city), str(loc_country)] if p) or country

            is_wfh = bool(item.get("is_work_from_home"))
            is_hybrid = bool(item.get("is_hybrid"))
            tenure = str(item.get("tenure") or "")
            emp_type = f"{tenure} {'hybrid' if is_hybrid else ''}".strip()

            comp_code = ((item.get("company_info") or {}).get("code")) or "company"
            job_url = str(
                item.get("apply_redirect_url")
                or f"https://www.kalibrr.com/c/{comp_code}/jobs/{item.get('id')}/{item.get('slug', '')}"
            )
            desc = f"{strip_html(item.get('description', ''))}\n{strip_html(item.get('qualifications', ''))}".strip()
            sal_min = item.get("base_salary")
            sal_max = item.get("maximum_salary")

            jobs.append(
                RawJob(
                    job_id=jid,
                    source=source_name,
                    company=str(item.get("company_name") or "Unknown"),
                    title=str(item.get("name") or ""),
                    location=loc_str,
                    description=desc,
                    url=job_url,
                    date_posted=parse_date_str(item.get("activation_date")),
                    salary_min=float(sal_min) if sal_min else None,
                    salary_max=float(sal_max) if sal_max else None,
                    salary_currency=item.get("salary_currency") or ("IDR" if (sal_min or sal_max) else None),
                    salary_interval=item.get("salary_interval") or ("monthly" if (sal_min or sal_max) else None),
                    employment_type=emp_type,
                    is_remote=is_wfh,
                    region="indonesia",
                )
            )
    return jobs


def _parse_himalayas_locations(raw: Any) -> str:
    if not raw or not isinstance(raw, list):
        return "Remote - Worldwide"
    names: list[str] = []
    for entry in raw:
        if isinstance(entry, str) and entry.strip():
            names.append(entry.strip())
        elif isinstance(entry, dict):
            name = str(entry.get("name") or entry.get("alpha2") or entry.get("slug") or "").strip()
            if name:
                names.append(name)
    return f"Remote ({', '.join(names)})" if names else "Remote - Worldwide"


def _normalize_himalayas_interval(raw: Any, has_salary: bool) -> str | None:
    val = str(raw or "").strip().lower()
    if val in {"year", "yr", "yearly", "annual", "annually"}:
        return "yearly"
    if val in {"month", "mo", "monthly"}:
        return "monthly"
    if val in {"hour", "hr", "hourly"}:
        return "hourly"
    return "yearly" if has_salary else None


def fetch_himalayas_jobs(
    client: httpx.Client,
    queries: list[str] | None = None,
    limit_per_query: int = 20,
    include_indonesia_query: bool = True,
    timeout: float = 15.0,
    source_name: str = "himalayas",
) -> list[RawJob]:
    """Fetch remote jobs via the public Himalayas JSON search API."""
    search_terms = list(queries or _DEFAULT_BOARD_QUERIES)
    cap = max(1, min(20, int(limit_per_query)))
    headers = dict(DEFAULT_HEADERS)
    api_key = os.environ.get("HIMALAYAS_API_KEY", "").strip()
    if api_key:
        headers["Authorization"] = f"Bearer {api_key}"

    endpoints = [
        f"https://himalayas.app/jobs/api/search?q={quote_plus(q)}&limit={cap}"
        for q in search_terms
    ]
    if include_indonesia_query:
        endpoints.append(f"https://himalayas.app/jobs/api/search?q=Designer&country=Indonesia&limit={cap}")

    jobs: list[RawJob] = []
    seen_ids: set[str] = set()
    any_ok = False
    last_exc: Exception | None = None

    for url in endpoints:
        try:
            resp = client.get(url, headers=headers, timeout=timeout)
            check_response_blocked(resp)
            resp.raise_for_status()
            payload = resp.json()
            any_ok = True
        except Exception as exc:
            last_exc = exc
            continue

        for item in payload.get("jobs", []):
            if not isinstance(item, dict):
                continue
            raw_id = str(
                item.get("guid")
                or item.get("applicationLink")
                or f"{item.get('companyName', '')}-{item.get('title', '')}"
            )
            jid = f"himalayas-{raw_id}"
            if jid in seen_ids:
                continue
            seen_ids.add(jid)

            loc_str = _parse_himalayas_locations(item.get("locationRestrictions"))
            raw_emp = item.get("employmentType")
            emp_type = ", ".join(str(x) for x in raw_emp if x) if isinstance(raw_emp, list) else str(raw_emp or "")
            sal_min = item.get("minSalary")
            sal_max = item.get("maxSalary")
            has_sal = bool(sal_min or sal_max)
            desc = strip_html(item.get("description") or item.get("excerpt") or "")
            app_link = str(item.get("applicationLink") or "").strip()
            guid = str(item.get("guid") or "").strip()
            job_url = app_link or (guid if guid.startswith("http") else "https://himalayas.app/jobs")

            jobs.append(
                RawJob(
                    job_id=jid,
                    source=source_name,
                    company=str(item.get("companyName") or "Unknown"),
                    title=str(item.get("title") or ""),
                    location=loc_str,
                    description=desc,
                    url=job_url,
                    date_posted=parse_date_str(item.get("pubDate")),
                    salary_min=float(sal_min) if sal_min else None,
                    salary_max=float(sal_max) if sal_max else None,
                    salary_currency=(
                        str(item.get("currency")).upper()
                        if item.get("currency")
                        else ("USD" if has_sal else None)
                    ),
                    salary_interval=_normalize_himalayas_interval(item.get("salaryPeriod"), has_sal),
                    employment_type=emp_type,
                    is_remote=True,
                    region=detect_region(loc_str, source_name),
                )
            )

    if not any_ok and last_exc is not None:
        raise last_exc
    return jobs


def _parse_hiringcafe_markdown(text: str) -> list[dict[str, str]]:
    chunks = re.split(r"(?m)(?=^### \[)", text or "")
    parsed: list[dict[str, str]] = []
    for raw_chunk in chunks:
        chunk = re.sub(r"\n+---\s*$", "", raw_chunk.strip())
        hdr = _HC_HEADER_RE.match(chunk)
        if not hdr:
            continue
        title, raw_url = hdr.group(1).strip(), hdr.group(2).strip()
        comp_m = _HC_COMPANY_RE.search(chunk)
        company = comp_m.group(1).strip() if comp_m else "Unknown"
        meta = {k.strip().lower(): v.strip() for k, v in _HC_META_RE.findall(chunk)}

        body_lines: list[str] = []
        for line in chunk.splitlines():
            s = line.strip()
            if not s or s.startswith("### [") or _HC_COMPANY_RE.match(s) or s.startswith("- **") or s == "---":
                continue
            body_lines.append(s)

        parsed.append(
            {
                "title": title,
                "url": normalize_url(raw_url) or raw_url,
                "company": company,
                "location": meta.get("location", "Remote"),
                "workplace": meta.get("workplace", ""),
                "compensation": meta.get("compensation", ""),
                "employment_type": meta.get("employment type", ""),
                "seniority": meta.get("seniority", ""),
                "posted": meta.get("posted", ""),
                "job_id": meta.get("job id", ""),
                "summary": " ".join(body_lines),
            }
        )
    return parsed


def fetch_hiringcafe_jobs(
    client: httpx.Client,
    searches: list[dict[str, Any]] | None = None,
    endpoint: str = "https://hiring.cafe/api/mcp",
    timeout: float = 20.0,
    source_name: str = "hiringcafe",
) -> list[RawJob]:
    """Fetch ATS-sourced jobs via HiringCafe's public MCP JSON-RPC endpoint."""
    queries = list(
        searches
        or [
            {"search": "UI/UX Designer", "location": "Indonesia", "posted_within_days": 30, "limit": 20, "max_per_company": 2},
            {"search": "Product Designer", "location": "Indonesia", "posted_within_days": 30, "limit": 20, "max_per_company": 2},
            {"search": "Business Analyst", "location": "Indonesia", "posted_within_days": 30, "limit": 20, "max_per_company": 2},
            {"search": "Product Designer", "workplace_types": ["Remote"], "posted_within_days": 14, "limit": 20, "max_per_company": 2},
            {"search": "UI/UX Designer", "workplace_types": ["Remote"], "posted_within_days": 14, "limit": 20, "max_per_company": 2},
            {"search": "Business Analyst", "workplace_types": ["Remote"], "posted_within_days": 14, "limit": 20, "max_per_company": 2},
        ]
    )
    headers = {
        **DEFAULT_HEADERS,
        "Content-Type": "application/json",
        "Accept": "application/json, text/event-stream",
    }

    jobs: list[RawJob] = []
    seen_ids: set[str] = set()
    any_ok = False
    last_exc: Exception | None = None

    for idx, args in enumerate(queries, start=1):
        try:
            resp = client.post(
                endpoint,
                headers=headers,
                json={"jsonrpc": "2.0", "id": idx, "method": "tools/call", "params": {"name": "search_jobs", "arguments": args}},
                timeout=timeout,
            )
            check_response_blocked(resp)
            resp.raise_for_status()
            payload = resp.json()
            if "error" in payload:
                raise RuntimeError(str(payload["error"]))
            any_ok = True
        except Exception as exc:
            last_exc = exc
            continue

        content = (payload.get("result") or {}).get("content") or []
        md_text = "\n".join(c.get("text", "") for c in content if isinstance(c, dict))
        for item in _parse_hiringcafe_markdown(md_text):
            hc_id = item["job_id"] or stable_hash_id(item["url"])
            jid = f"hc-{hc_id}"
            if jid in seen_ids:
                continue
            seen_ids.add(jid)

            workplace = item["workplace"]
            emp_combined = f"{item['employment_type']} {workplace}".strip()
            desc_parts = [item["summary"]]
            if item["compensation"]:
                desc_parts.append(f"Compensation: {item['compensation']}")
            if item["seniority"]:
                desc_parts.append(f"Seniority: {item['seniority']}")
            desc = " | ".join(p for p in desc_parts if p)

            jobs.append(
                RawJob(
                    job_id=jid,
                    source=source_name,
                    company=item["company"],
                    title=item["title"],
                    location=item["location"],
                    description=desc,
                    url=item["url"],
                    date_posted=parse_date_str(item["posted"]),
                    employment_type=emp_combined,
                    is_remote=(workplace.lower() == "remote"),
                    region=detect_region(item["location"], source_name),
                )
            )

    if not any_ok and last_exc is not None:
        raise last_exc
    return jobs


def fetch_remotive_jobs(
    client: httpx.Client,
    limit: int = 80,
    source_name: str = "remotive",
) -> list[RawJob]:
    """Fetch remote jobs from Remotive's public API."""
    resp = client.get(f"https://remotive.com/api/remote-jobs?limit={int(limit)}", headers=DEFAULT_HEADERS, timeout=15.0)
    check_response_blocked(resp)
    resp.raise_for_status()
    jobs: list[RawJob] = []
    for item in resp.json().get("jobs", []):
        if not isinstance(item, dict):
            continue
        loc = str(item.get("candidate_required_location") or "Remote")
        jobs.append(
            RawJob(
                job_id=f"remotive-{item.get('id')}",
                source=source_name,
                company=str(item.get("company_name") or ""),
                title=str(item.get("title") or ""),
                location=loc,
                description=strip_html(item.get("description", "")),
                url=str(item.get("url") or ""),
                date_posted=parse_date_str(item.get("publication_date")),
                employment_type=str(item.get("job_type") or ""),
                is_remote=True,
                region=detect_region(loc, source_name),
            )
        )
    return jobs


def fetch_remoteok_jobs(
    client: httpx.Client,
    source_name: str = "remoteok",
) -> list[RawJob]:
    """Fetch remote jobs from RemoteOK's public JSON feed."""
    resp = client.get("https://remoteok.com/api", headers=DEFAULT_HEADERS, timeout=15.0)
    check_response_blocked(resp)
    resp.raise_for_status()
    items = resp.json()
    jobs: list[RawJob] = []
    for item in items if isinstance(items, list) else []:
        if not isinstance(item, dict) or not item.get("position"):
            continue
        sal_min = item.get("salary_min") or None
        sal_max = item.get("salary_max") or None
        loc = str(item.get("location") or "Remote")
        jobs.append(
            RawJob(
                job_id=f"remoteok-{item.get('id')}",
                source=source_name,
                company=str(item.get("company") or ""),
                title=str(item.get("position") or ""),
                location=loc,
                description=strip_html(item.get("description", "")),
                url=str(item.get("url") or ""),
                date_posted=parse_date_str(item.get("date")),
                salary_min=float(sal_min) if sal_min else None,
                salary_max=float(sal_max) if sal_max else None,
                salary_currency="USD" if (sal_min or sal_max) else None,
                salary_interval="yearly" if (sal_min or sal_max) else None,
                is_remote=True,
                region=detect_region(loc, source_name),
            )
        )
    return jobs


def fetch_jobicy_jobs(
    client: httpx.Client,
    count: int = 50,
    source_name: str = "jobicy",
) -> list[RawJob]:
    """Fetch remote jobs from Jobicy's public v2 API."""
    resp = client.get(f"https://jobicy.com/api/v2/remote-jobs?count={int(count)}", headers=DEFAULT_HEADERS, timeout=15.0)
    check_response_blocked(resp)
    resp.raise_for_status()
    jobs: list[RawJob] = []
    for item in resp.json().get("jobs", []):
        if not isinstance(item, dict):
            continue
        loc = str(item.get("jobGeo") or "Remote")
        sal_min = item.get("annualSalaryMin") or None
        sal_max = item.get("annualSalaryMax") or None
        raw_type = item.get("jobType")
        emp_type = ", ".join(str(x) for x in raw_type) if isinstance(raw_type, list) else str(raw_type or "")
        jobs.append(
            RawJob(
                job_id=f"jobicy-{item.get('id')}",
                source=source_name,
                company=str(item.get("companyName") or ""),
                title=str(item.get("jobTitle") or ""),
                location=loc,
                description=strip_html(item.get("jobDescription", "")),
                url=str(item.get("url") or ""),
                date_posted=parse_date_str(item.get("pubDate")),
                salary_min=float(sal_min) if sal_min else None,
                salary_max=float(sal_max) if sal_max else None,
                salary_currency=str(item.get("salaryCurrency") or "") or None,
                salary_interval="yearly" if (sal_min or sal_max) else None,
                employment_type=emp_type,
                is_remote=True,
                region=detect_region(loc, source_name),
            )
        )
    return jobs


def fetch_halodesigners_jobs(
    client: httpx.Client,
    list_url: str = "https://www.halodesigners.com/job",
    max_detail_fetches: int = 20,
    source_name: str = "halodesigners",
) -> list[RawJob]:
    """Fetch Indonesian UI/UX & Product Design jobs (including internships) via Scrapling Selector."""
    resp = client.get(list_url, headers=DEFAULT_HEADERS, timeout=15.0, follow_redirects=True)
    check_response_blocked(resp)
    resp.raise_for_status()

    sel = Selector(resp.text)
    jobs: list[RawJob] = []
    seen_hrefs: set[str] = set()
    detail_count = 0

    for a in sel.css("a[href]"):
        href = str(a.attrib.get("href") or "")
        if "/new-jobs/" not in href or href in seen_hrefs:
            continue
        seen_hrefs.add(href)

        tokens = [
            t.strip()
            for t in a.get_all_text(separator="\n", strip=True).splitlines()
            if t.strip() and t.strip() not in {"Featured", "·"}
        ]
        if len(tokens) < 2:
            continue
        title = tokens[0]
        company = tokens[1]
        date_str = tokens[2] if len(tokens) > 2 else ""
        emp_type = tokens[3] if len(tokens) > 3 else ""
        work_mode_tok = tokens[4] if len(tokens) > 4 else ""
        location = tokens[5] if len(tokens) > 5 else work_mode_tok

        canonical_url = urljoin(list_url, href)
        apply_url = canonical_url
        desc = f"{title} at {company} ({emp_type} {work_mode_tok} {location})."

        if detail_count < max_detail_fetches:
            detail_count += 1
            try:
                det = client.get(canonical_url, headers=DEFAULT_HEADERS, timeout=12.0, follow_redirects=True)
                if det.status_code == 200:
                    dsel = Selector(det.text)
                    for apply_a in dsel.css("a[href]"):
                        ah = str(apply_a.attrib.get("href") or "").strip()
                        if ah.startswith("http") and "halodesign" not in ah and "webflow" not in ah:
                            if apply_a.get_all_text(separator=" ", strip=True).lower() == "apply":
                                apply_url = ah
                                break
                    det_text = re.sub(
                        r"\s+",
                        " ",
                        dsel.get_all_text(ignore_tags=("script", "style", "nav", "footer"), separator=" ", strip=True),
                    ).strip()
                    if det_text:
                        desc = det_text[:4500]
            except Exception:
                pass

        slug_id = href.rstrip("/").split("/")[-1]
        is_remote = "remote" in f"{work_mode_tok} {location}".lower()
        combined_emp = f"{emp_type} {work_mode_tok}".strip()
        jobs.append(
            RawJob(
                job_id=f"hd-{slug_id}",
                source=source_name,
                company=company,
                title=title,
                location=location or "Indonesia",
                description=desc,
                url=apply_url,
                date_posted=date_str,
                employment_type=combined_emp,
                is_remote=is_remote,
                region=detect_region(location, source_name),
            )
        )
    if not jobs:
        reason = has_turnstile_or_block_marker(resp.text)
        if reason:
            raise SourceBlockedError(reason)
    return jobs


def fetch_remotejobify_jobs(
    client: httpx.Client,
    category_urls: list[str] | None = None,
    max_detail_fetches: int = 15,
    source_name: str = "remotejobify",
) -> list[RawJob]:
    """Fetch remote jobs accessible from Indonesia (including internships) via Scrapling Selector."""
    urls = list(category_urls or _DEFAULT_RJ_URLS)
    jobs: list[RawJob] = []
    seen_ids: set[str] = set()
    detail_count = 0
    any_ok = False
    last_exc: Exception | None = None

    for cat_url in urls:
        try:
            resp = client.get(cat_url, headers=DEFAULT_HEADERS, timeout=15.0, follow_redirects=True)
            check_response_blocked(resp)
            resp.raise_for_status()
        except Exception as exc:
            last_exc = exc
            continue

        sel = Selector(resp.text)
        matched_any_on_page = False
        page_jobs: list[RawJob] = []
        for li in sel.css("li"):
            links = li.css("a[href]")
            job_a = next(
                (a for a in links if _RJ_JOB_HREF_RE.match(str(a.attrib.get("href") or "").split("?")[0])),
                None,
            )
            if not job_a:
                continue

            job_href = str(job_a.attrib.get("href") or "").split("?")[0]
            uuid_match = _RJ_JOB_HREF_RE.match(job_href)
            if not uuid_match:
                continue
            matched_any_on_page = True
            jid = f"rj-{uuid_match.group(1)}"
            if jid in seen_ids:
                continue
            seen_ids.add(jid)

            title = job_a.get_all_text(separator=" ", strip=True)
            comp_a = next(
                (a for a in links if str(a.attrib.get("href") or "").startswith("/companies/")),
                None,
            )
            company = comp_a.get_all_text(separator=" ", strip=True) if comp_a else "Unknown"

            detail_url = urljoin(cat_url, job_href)
            apply_url = detail_url
            for ext_a in links:
                href = str(ext_a.attrib.get("href") or "").strip()
                if href.startswith("http") and "remotejobify.app" not in href:
                    apply_url = href
                    break

            card_text = li.get_all_text(separator=" | ", strip=True)
            loc_match = _RJ_QUOTED_LOC_RE.search(card_text)
            loc = loc_match.group(1).strip() if loc_match else "Remote - Worldwide"
            emp_match = _RJ_EMP_RE.search(card_text)
            emp_type = emp_match.group(1) if emp_match else ""
            card_l = card_text.lower()
            is_remote = not (
                ("hybrid" in card_l or "onsite" in card_l)
                and "remote" not in card_l
                and "open worldwide" not in card_l
            )

            desc = f"{title} at {company} ({loc}). {emp_type}".strip()
            if detail_count < max_detail_fetches:
                detail_count += 1
                try:
                    det = client.get(detail_url, headers=DEFAULT_HEADERS, timeout=12.0, follow_redirects=True)
                    if det.status_code == 200:
                        dsel = Selector(det.text)
                        containers = dsel.css("main") or dsel.css("body") or [dsel]
                        det_text = re.sub(
                            r"\s+",
                            " ",
                            containers[0].get_all_text(
                                ignore_tags=("script", "style", "nav", "footer"),
                                separator=" ",
                                strip=True,
                            ),
                        ).strip()
                        if det_text:
                            desc = det_text[:4500]
                except Exception:
                    pass

            page_jobs.append(
                RawJob(
                    job_id=jid,
                    source=source_name,
                    company=company,
                    title=title,
                    location=loc,
                    description=desc,
                    url=apply_url,
                    employment_type=emp_type,
                    is_remote=is_remote,
                    region=detect_region(loc, source_name),
                )
            )

        if not matched_any_on_page:
            reason = has_turnstile_or_block_marker(resp.text)
            if reason:
                last_exc = SourceBlockedError(reason)
                continue
        any_ok = True
        jobs.extend(page_jobs)

    if not any_ok and last_exc is not None:
        raise last_exc
    return jobs


def _read_js_string(src: str, start: int) -> tuple[str, int]:
    quote = src[start]
    i = start + 1
    n = len(src)
    chars: list[str] = []
    simple_escapes = {
        "n": "\n",
        "r": "\r",
        "t": "\t",
        "b": "\b",
        "f": "\f",
        "\\": "\\",
        "/": "/",
        "'": "'",
        '"': '"',
    }
    while i < n:
        ch = src[i]
        if ch == quote:
            return "".join(chars), i + 1
        if ch == "\\" and i + 1 < n:
            nxt = src[i + 1]
            if nxt in simple_escapes:
                chars.append(simple_escapes[nxt])
                i += 2
                continue
            if nxt == "u" and i + 5 < n and re.fullmatch(r"[0-9a-fA-F]{4}", src[i + 2 : i + 6]):
                chars.append(chr(int(src[i + 2 : i + 6], 16)))
                i += 6
                continue
            if nxt == "x" and i + 3 < n and re.fullmatch(r"[0-9a-fA-F]{2}", src[i + 2 : i + 4]):
                chars.append(chr(int(src[i + 2 : i + 4], 16)))
                i += 4
                continue
            chars.append(nxt)
            i += 2
            continue
        chars.append(ch)
        i += 1
    return "".join(chars), n


def _strip_trailing_comma(out: list[str]) -> None:
    idx = len(out) - 1
    while idx >= 0 and out[idx].isspace():
        idx -= 1
    if idx >= 0 and out[idx] == ",":
        out[idx] = ""


def _js_literal_to_json(src: str) -> str:
    """Convert a dehydrated JS object literal (unquoted keys, single quotes, void 0, new Date) to JSON."""
    out: list[str] = []
    i = 0
    n = len(src)
    prev_sig = ""

    while i < n:
        ch = src[i]
        if ch.isspace():
            out.append(ch)
            i += 1
            continue
        if ch in ('"', "'"):
            s_val, i = _read_js_string(src, i)
            out.append(json.dumps(s_val))
            prev_sig = '"'
            continue
        if ch in "{}[],:":
            if ch in "}]":
                _strip_trailing_comma(out)
            out.append(ch)
            prev_sig = ch
            i += 1
            continue
        new_date_m = re.match(r"new\s+Date\s*\(", src[i:]) if ch == "n" else None
        if new_date_m:
            arg_start = i + new_date_m.end()
            depth = 1
            j = arg_start
            while j < n and depth > 0:
                if src[j] in ('"', "'"):
                    _, j = _read_js_string(src, j)
                elif src[j] == "(":
                    depth += 1
                    j += 1
                elif src[j] == ")":
                    depth -= 1
                    j += 1
                else:
                    j += 1
            inner = src[arg_start : j - 1].strip()
            out.append(_js_literal_to_json(inner) if inner else "null")
            prev_sig = '"'
            i = j
            continue
        void_m = re.match(r"void\s+0\b", src[i:]) if ch == "v" else None
        if void_m:
            out.append("null")
            prev_sig = "l"
            i += void_m.end()
            continue
        if ch.isalpha() or ch in ("_", "$"):
            j = i + 1
            while j < n and (src[j].isalnum() or src[j] in ("_", "$")):
                j += 1
            ident = src[i:j]
            k = j
            while k < n and src[k].isspace():
                k += 1
            if k < n and src[k] == ":" and prev_sig in ("{", ","):
                out.append(json.dumps(ident))
                prev_sig = '"'
            elif ident in {"undefined", "NaN", "Infinity"}:
                out.append("null")
                prev_sig = "l"
            else:
                out.append(ident)
                prev_sig = ident[-1]
            i = j
            continue
        out.append(ch)
        prev_sig = ch
        i += 1
    return "".join(out)


def _extract_vacancy_js_objects(html_text: str) -> list[dict[str, Any]]:
    sel = Selector(html_text)
    scripts = [str(sc.text or "") for sc in sel.css("script") if (sc.text or "").strip()]
    chunks = scripts if scripts else [html_text]
    items: list[dict[str, Any]] = []

    for chunk in chunks:
        stack: list[int] = []
        i = 0
        n = len(chunk)
        while i < n:
            ch = chunk[i]
            if ch in ('"', "'"):
                _, i = _read_js_string(chunk, i)
                continue
            if ch == "`":
                i += 1
                while i < n:
                    if chunk[i] == "\\" and i + 1 < n:
                        i += 2
                    elif chunk[i] == "`":
                        i += 1
                        break
                    else:
                        i += 1
                continue
            if ch == "{":
                stack.append(i)
            elif ch == "}" and stack:
                start = stack.pop()
                block = chunk[start : i + 1]
                if "vacancies" in block and "collectionName" in block:
                    try:
                        parsed = json.loads(_js_literal_to_json(block))
                    except Exception:
                        parsed = None
                    if isinstance(parsed, dict) and parsed.get("collectionName") == "vacancies":
                        items.append(parsed)
            i += 1
    return items


def fetch_idnremote_jobs(
    client: httpx.Client,
    url: str = "https://idnremote.com/",
    now_utc: datetime | None = None,
    source_name: str = "idnremote",
) -> list[RawJob]:
    """Fetch published, non-expired remote Indonesia jobs from idnremote.com dehydrated data."""
    resp = client.get(url, headers=DEFAULT_HEADERS, timeout=15.0, follow_redirects=True)
    check_response_blocked(resp)
    resp.raise_for_status()

    ref_now = now_utc or datetime.now(timezone.utc)
    if ref_now.tzinfo is None:
        ref_now = ref_now.replace(tzinfo=timezone.utc)

    raw_items = _extract_vacancy_js_objects(resp.text)
    if not raw_items:
        reason = has_turnstile_or_block_marker(resp.text)
        if reason:
            raise SourceBlockedError(reason)

    jobs: list[RawJob] = []
    seen_ids: set[str] = set()
    for item in raw_items:
        if str(item.get("vacancy_status") or "").strip().lower() != "published":
            continue
        expires_dt = parse_utc_datetime(item.get("expires_at"))
        if expires_dt is not None and expires_dt <= ref_now:
            continue

        vac_id = str(item.get("id") or "").strip()
        title = str(item.get("title") or "").strip()
        if not vac_id or not title or vac_id in seen_ids:
            continue
        seen_ids.add(vac_id)

        apply_payload = str(item.get("apply_payload") or "").strip()
        company = str(item.get("company_name") or "Unknown").strip()
        loc = str(item.get("company_location") or "Indonesia").strip()
        desc = strip_html(str(item.get("desc_plain") or ""))
        published = parse_date_str(item.get("published_at"))

        jobs.append(
            RawJob(
                job_id=f"idnremote-{vac_id}",
                source=source_name,
                company=company,
                title=title,
                location=loc,
                description=desc or f"{title} at {company} ({loc}).",
                url=apply_payload or url,
                date_posted=published,
                is_remote=True,
                region="indonesia",
            )
        )
    return jobs


def _xml_local(tag: str) -> str:
    return tag.rsplit("}", 1)[-1]


def _parse_cell_ref(ref: str) -> tuple[str, int] | None:
    m = re.match(r"^([A-Z]+)(\d+)$", (ref or "").strip())
    if not m:
        return None
    return m.group(1), int(m.group(2))


def _read_xlsx_shared_strings(zf: zipfile.ZipFile) -> list[str]:
    if "xl/sharedStrings.xml" not in zf.namelist():
        return []
    root = ET.fromstring(zf.read("xl/sharedStrings.xml"))
    strings: list[str] = []
    for si in root:
        if _xml_local(si.tag) != "si":
            continue
        parts = [el.text or "" for el in si.iter() if _xml_local(el.tag) == "t"]
        strings.append("".join(parts))
    return strings


def _read_xlsx_rels(zf: zipfile.ZipFile, sheet_path: str) -> dict[str, str]:
    folder, _, fname = sheet_path.rpartition("/")
    rels_path = f"{folder}/_rels/{fname}.rels" if folder else f"_rels/{fname}.rels"
    if rels_path not in zf.namelist():
        return {}
    root = ET.fromstring(zf.read(rels_path))
    rels: dict[str, str] = {}
    for rel in root:
        if _xml_local(rel.tag) != "Relationship":
            continue
        rid = rel.attrib.get("Id", "")
        target = rel.attrib.get("Target", "")
        if rid and target:
            rels[rid] = target
    return rels


def fetch_gsheet_directory_jobs(
    client: httpx.Client,
    sheet_id: str,
    gid: str = "0",
    source_name: str = "gsheet",
) -> list[RawJob]:
    """Fetch public startup directory Google Sheet as XLSX and extract valid https:// hyperlink roles."""
    export_url = f"https://docs.google.com/spreadsheets/d/{sheet_id}/export?format=xlsx&gid={gid}"
    resp = client.get(export_url, headers=DEFAULT_HEADERS, timeout=20.0, follow_redirects=True)
    check_response_blocked(resp, require_non_empty=True)
    resp.raise_for_status()

    with zipfile.ZipFile(io.BytesIO(resp.content)) as zf:
        names = zf.namelist()
        if "xl/worksheets/sheet1.xml" in names:
            sheet_path = "xl/worksheets/sheet1.xml"
        else:
            candidates = sorted(n for n in names if re.fullmatch(r"xl/worksheets/sheet\d+\.xml", n))
            if not candidates:
                return []
            sheet_path = candidates[0]

        shared_strings = _read_xlsx_shared_strings(zf)
        rels = _read_xlsx_rels(zf, sheet_path)
        sheet_root = ET.fromstring(zf.read(sheet_path))

    hyperlinks_by_ref: dict[str, str] = {}
    for hl in sheet_root.iter():
        if _xml_local(hl.tag) != "hyperlink":
            continue
        ref = hl.attrib.get("ref", "").strip()
        rid = next((v for k, v in hl.attrib.items() if _xml_local(k) == "id"), "")
        target = rels.get(rid, "").strip()
        if ref and target:
            start_ref = ref.split(":", 1)[0].strip()
            hyperlinks_by_ref[start_ref] = target

    col_map: dict[str, str] = {}
    jobs: list[RawJob] = []

    for row_el in sheet_root.iter():
        if _xml_local(row_el.tag) != "row":
            continue
        row_num = int(row_el.attrib.get("r") or 0)
        row_cells: dict[str, str] = {}
        for cell in row_el:
            if _xml_local(cell.tag) != "c":
                continue
            parsed_ref = _parse_cell_ref(cell.attrib.get("r", ""))
            if not parsed_ref:
                continue
            col_letters, c_row = parsed_ref
            if not row_num:
                row_num = c_row
            ctype = cell.attrib.get("t", "")
            val = ""
            if ctype == "s":
                v_el = next((ch for ch in cell if _xml_local(ch.tag) == "v"), None)
                if v_el is not None and v_el.text is not None and v_el.text.strip().isdigit():
                    idx = int(v_el.text.strip())
                    if 0 <= idx < len(shared_strings):
                        val = shared_strings[idx]
            elif ctype == "inlineStr":
                val = "".join(el.text or "" for el in cell.iter() if _xml_local(el.tag) == "t")
            else:
                v_el = next((ch for ch in cell if _xml_local(ch.tag) == "v"), None)
                if v_el is not None and v_el.text is not None:
                    val = v_el.text
            row_cells[col_letters] = val.strip()

        if not col_map:
            norm = {col: text.strip().lower() for col, text in row_cells.items() if text.strip()}
            if "company" in norm.values() and any("role" in v for v in norm.values()):
                for col, hdr in norm.items():
                    if hdr == "company":
                        col_map["company"] = col
                    elif "role" in hdr:
                        col_map["roles"] = col
                    elif "location" in hdr:
                        col_map["location"] = col
                    elif "email" in hdr:
                        col_map["email"] = col
                    elif "careers" in hdr or "apply" in hdr:
                        col_map["careers"] = col
            continue

        company = row_cells.get(col_map.get("company", ""), "").strip()
        roles_raw = row_cells.get(col_map.get("roles", ""), "").strip()
        if not company or not roles_raw:
            continue

        careers_col = col_map.get("careers", "")
        apply_url = hyperlinks_by_ref.get(f"{careers_col}{row_num}", "").strip() if careers_col else ""
        if not apply_url and careers_col:
            raw_cell_link = row_cells.get(careers_col, "").strip()
            if raw_cell_link.lower().startswith("https://"):
                apply_url = raw_cell_link
        if not apply_url.lower().startswith("https://"):
            continue

        loc = row_cells.get(col_map.get("location", ""), "").strip() or "Remote - Global"
        pub_email = row_cells.get(col_map.get("email", ""), "").strip()
        is_remote = any(tok in loc.lower() for tok in ("remote", "global", "worldwide", "anywhere"))
        region = detect_region(loc, source_name)

        for idx, role in enumerate(r.strip() for r in roles_raw.split(";") if r.strip()):
            desc_parts = [f"{role} at {company}.", f"Locations / eligibility: {loc}."]
            if pub_email:
                desc_parts.append(f"Public email: {pub_email}.")
            desc_parts.append(f"Careers: {apply_url}")
            jobs.append(
                RawJob(
                    job_id=f"gsheet-{sheet_id}-{gid}-{row_num}-{idx}",
                    source=source_name,
                    company=company,
                    title=role,
                    location=loc,
                    description=" ".join(desc_parts),
                    url=apply_url,
                    is_remote=is_remote,
                    region=region,
                )
            )
    return jobs


def run_board_source(
    adapter: str,
    slug_or_key: str,
    source_name: str,
    config: dict[str, Any],
    roles: list[RoleConfig],
    client: httpx.Client,
    now_utc: datetime | None = None,
) -> list[RawJob]:
    """Dispatch a Tier 1 job-board or directory source config entry to its adapter."""
    role_queries = extract_queries_from_roles(roles, fallback=_DEFAULT_BOARD_QUERIES)

    if adapter == "kalibrr":
        queries = list(config.get("queries") or role_queries)
        return fetch_kalibrr_jobs(
            queries,
            client,
            country=str(config.get("country") or "Indonesia"),
            limit_per_query=int(config.get("limit_per_query") or 25),
            source_name=source_name,
        )
    if adapter == "himalayas":
        queries = list(config.get("queries") or role_queries)
        return fetch_himalayas_jobs(
            client,
            queries=queries,
            limit_per_query=int(config.get("limit_per_query") or 20),
            include_indonesia_query=bool(config.get("include_indonesia_query", True)),
            source_name=source_name,
        )
    if adapter == "hiringcafe":
        searches = config.get("searches")
        if not searches:
            searches = [
                {"search": q, "location": "Indonesia", "posted_within_days": 30, "limit": 20, "max_per_company": 2}
                for q in role_queries
            ] + [
                {"search": q, "workplace_types": ["Remote"], "posted_within_days": 14, "limit": 20, "max_per_company": 2}
                for q in role_queries
            ]
        return fetch_hiringcafe_jobs(
            client,
            searches=list(searches),
            endpoint=str(config.get("endpoint") or "https://hiring.cafe/api/mcp"),
            source_name=source_name,
        )
    if adapter == "remotive":
        return fetch_remotive_jobs(client, limit=int(config.get("limit") or 80), source_name=source_name)
    if adapter == "remoteok":
        return fetch_remoteok_jobs(client, source_name=source_name)
    if adapter == "jobicy":
        return fetch_jobicy_jobs(client, count=int(config.get("count") or 50), source_name=source_name)
    if adapter == "halodesigners":
        return fetch_halodesigners_jobs(
            client,
            list_url=str(config.get("url") or "https://www.halodesigners.com/job"),
            max_detail_fetches=int(config.get("max_detail_fetches") or 20),
            source_name=source_name,
        )
    if adapter == "remotejobify":
        return fetch_remotejobify_jobs(
            client,
            category_urls=config.get("category_urls"),
            max_detail_fetches=int(config.get("max_detail_fetches") or 15),
            source_name=source_name,
        )
    if adapter == "idnremote":
        return fetch_idnremote_jobs(
            client,
            url=str(config.get("url") or "https://idnremote.com/"),
            now_utc=now_utc,
            source_name=source_name,
        )
    if adapter == "gsheet_directory":
        sheet_id = str(config.get("sheet_id") or "").strip()
        if not sheet_id:
            raise ValueError(f"gsheet_directory source {source_name!r} missing sheet_id")
        return fetch_gsheet_directory_jobs(
            client,
            sheet_id=sheet_id,
            gid=str(config.get("gid") or "0"),
            source_name=source_name,
        )
    raise ValueError(f"Unsupported board adapter: {adapter}")
