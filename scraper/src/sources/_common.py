from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
import hashlib
import html
import json
import math
import re
from typing import Any

import httpx
from scrapling.parser import Selector

from ..models import RawJob, RoleConfig

DEFAULT_HEADERS = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) JobRadarDiscord/1.0",
}

_SCRIPT_STYLE_RE = re.compile(r"<(script|style)\b[^>]*>.*?</\1>", re.IGNORECASE | re.DOTALL)
_TAG_RE = re.compile(r"<[^>]+>")

_ID_LOC_TOKENS = (
    "indonesia",
    "jakarta",
    "bandung",
    "surabaya",
    "yogyakarta",
    "jogja",
    "bali",
    "denpasar",
    "tangerang",
    "bekasi",
    "semarang",
    "medan",
    "depok",
    "bogor",
    "makassar",
    "palembang",
    "batam",
    "jabodetabek",
    ", id",
)

_INDONESIA_ONLY_SOURCES = frozenset({"kalibrr", "halodesigners", "idnremote", "glints", "dealls", "jobspy:seek"})

_INTERSTITIAL_HTML_MARKERS = (
    "cf-challenge-running",
    "cf-browser-verification",
    "/cdn-cgi/challenge-platform",
    "enable javascript and cookies to continue",
    "checking your browser before accessing",
)

_TURNSTILE_HTML_MARKERS = (
    "challenges.cloudflare.com/turnstile",
    "cf-turnstile",
)

_BLOCKED_TITLE_RE = re.compile(
    r"<title[^>]*>\s*(?:just a moment\.{0,3}|attention required[^<]*|access denied|403 forbidden|"
    r"verify you are human|sign in|log in|login)\b[^<]*</title>",
    re.IGNORECASE,
)

_LOGIN_PATH_RE = re.compile(r"/(?:login|signin|sign-in|auth/login)(?:[/?#]|$)", re.IGNORECASE)

_BLOCK_ERR_TOKENS = (
    "403",
    "429",
    "999",
    "blocked",
    "captcha",
    "turnstile",
    "cloudflare",
    "forbidden",
    "too many requests",
    "timeout",
    "timed out",
)


class SourceBlockedError(RuntimeError):
    """Raised when an upstream source returns an anti-bot, rate-limit, or login block."""

    def __init__(self, message: str, partial_jobs: list[RawJob] | None = None) -> None:
        super().__init__(message)
        self.partial_jobs: list[RawJob] = list(partial_jobs or [])


def stable_hash_id(value: str, length: int = 12) -> str:
    """Return a deterministic short hex digest for synthetic job IDs."""
    return hashlib.sha1(value.encode("utf-8")).hexdigest()[:length]


def strip_html(raw: str | None) -> str:
    """Strip HTML tags and decode HTML entities into clean single-spaced text."""
    if not raw:
        return ""
    no_scripts = _SCRIPT_STYLE_RE.sub(" ", str(raw))
    unescaped = html.unescape(no_scripts)
    no_tags = _TAG_RE.sub(" ", unescaped)
    return re.sub(r"\s+", " ", no_tags).strip()


def detect_region(location: str, source: str = "", configured_region: str | None = None) -> str:
    """Classify job region as 'indonesia' or 'global'."""
    if configured_region in {"indonesia", "global"}:
        return configured_region
    src_l = source.lower()
    if src_l in _INDONESIA_ONLY_SOURCES or src_l.startswith("kalibrr") or src_l.startswith("jobspy:seek"):
        return "indonesia"
    loc_l = (location or "").lower()
    if any(tok in loc_l for tok in _ID_LOC_TOKENS) or loc_l.strip() == "id":
        return "indonesia"
    return "global"


def has_turnstile_or_block_marker(html_text: str) -> str | None:
    """Return block reason when an empty-result HTML page has Turnstile or interstitial markers."""
    lower = (html_text or "").lower()
    for marker in (*_INTERSTITIAL_HTML_MARKERS, *_TURNSTILE_HTML_MARKERS):
        if marker in lower:
            return f"Anti-bot/Turnstile challenge detected ({marker})"
    if _BLOCKED_TITLE_RE.search(html_text or ""):
        return "Anti-bot or login wall page title detected"
    return None


def is_blocked_html(
    html_text: str,
    final_url: str = "",
    request_url: str = "",
    *,
    check_turnstile: bool = False,
) -> str | None:
    """Return block reason string if HTML looks like a WAF/CAPTCHA/login gate, else None."""
    lower = (html_text or "").lower()
    markers = (*_INTERSTITIAL_HTML_MARKERS, *_TURNSTILE_HTML_MARKERS) if check_turnstile else _INTERSTITIAL_HTML_MARKERS
    for marker in markers:
        if marker in lower:
            return f"Anti-bot/Turnstile challenge detected ({marker})"
    if _BLOCKED_TITLE_RE.search(html_text or ""):
        return "Anti-bot or login wall page title detected"
    if "accounts.google.com" in final_url.lower() and "accounts.google.com" not in request_url.lower():
        return "Redirected to Google Sign-In wall"
    if final_url and _LOGIN_PATH_RE.search(final_url) and not _LOGIN_PATH_RE.search(request_url or ""):
        return f"Redirected to login page ({final_url})"
    return None


def check_response_blocked(resp: httpx.Response, *, require_non_empty: bool = False) -> None:
    """Raise SourceBlockedError when HTTP status or HTML body indicates blocking/rate-limiting."""
    if resp.status_code in (401, 403, 429, 999):
        raise SourceBlockedError(f"HTTP {resp.status_code} from {resp.url}")

    content_type = (resp.headers.get("content-type") or "").lower()
    is_binary = any(tok in content_type for tok in ("spreadsheetml", "zip", "octet-stream", "pdf"))
    if is_binary:
        if require_non_empty and not resp.content:
            raise SourceBlockedError(f"Empty binary response from {resp.url}")
        return

    text = resp.text or ""
    if require_non_empty and not text.strip():
        raise SourceBlockedError(f"Empty response body from {resp.url}")

    if "html" in content_type or not content_type or text.lstrip().startswith("<"):
        req_url = str(resp.request.url) if resp.request is not None else ""
        reason = is_blocked_html(text, str(resp.url), req_url, check_turnstile=(resp.status_code != 200))
        if reason:
            raise SourceBlockedError(reason)
        if resp.status_code == 503 and "cloudflare" in text.lower():
            raise SourceBlockedError("HTTP 503 Cloudflare challenge")


def looks_like_block_error(exc: Exception) -> bool:
    """Return True if an arbitrary exception message indicates blocking, rate-limit, or timeout."""
    if isinstance(exc, (SourceBlockedError, TimeoutError, httpx.TimeoutException)):
        return True
    msg = str(exc).lower()
    return any(tok in msg for tok in _BLOCK_ERR_TOKENS)


def parse_utc_datetime(raw: Any) -> datetime | None:
    """Parse ISO strings, compact YYYYMMDD dates, or epoch seconds/ms into UTC datetime."""
    if raw is None or isinstance(raw, bool):
        return None
    if isinstance(raw, (int, float)):
        num = float(raw)
        if not math.isfinite(num):
            return None
        if num.is_integer() and 19000101 <= int(num) <= 21991231:
            try:
                return datetime.strptime(str(int(num)), "%Y%m%d").replace(tzinfo=timezone.utc)
            except ValueError:
                return None
        ts = num / 1000.0 if abs(num) >= 1e12 else num
        try:
            return datetime.fromtimestamp(ts, tz=timezone.utc)
        except (OverflowError, OSError, ValueError):
            return None

    s = str(raw).strip()
    if not s:
        return None
    if s.isdigit():
        if len(s) == 8:
            try:
                dt = datetime.strptime(s, "%Y%m%d").replace(tzinfo=timezone.utc)
            except ValueError:
                return None
            return dt if 1900 <= dt.year <= 2199 else None
        num = float(s)
        ts = num / 1000.0 if num >= 1e12 else num
        try:
            return datetime.fromtimestamp(ts, tz=timezone.utc)
        except (OverflowError, OSError, ValueError):
            return None

    if s.endswith("Z"):
        s = s[:-1] + "+00:00"
    try:
        dt = datetime.fromisoformat(s)
    except ValueError:
        try:
            dt = parsedate_to_datetime(s)
        except (TypeError, ValueError):
            return None
    if dt.tzinfo is None:
        return dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


def parse_date_str(raw: Any) -> str:
    """Parse a date field into YYYY-MM-DD when structured, returning '' if missing/invalid."""
    if raw is None or isinstance(raw, bool):
        return ""
    dt = parse_utc_datetime(raw)
    if dt is not None:
        return dt.strftime("%Y-%m-%d")
    s = str(raw).strip()
    if not s or (s.isdigit() and len(s) == 8):
        return ""
    return s[:10]


def extract_queries_from_roles(
    roles: list[RoleConfig],
    fallback: list[str] | None = None,
) -> list[str]:
    """Collect deduplicated discovery search queries across active RoleConfig entries."""
    queries: list[str] = []
    seen: set[str] = set()
    for role in roles:
        candidates = role.queries or [role.display_name]
        for q in candidates:
            cleaned = str(q or "").strip()
            low = cleaned.lower()
            if cleaned and low not in seen:
                seen.add(low)
                queries.append(cleaned)
    if queries:
        return queries
    return list(fallback or [])


def extract_jsonld_items(node: Any) -> list[dict[str, Any]]:
    """Recursively collect schema.org JobPosting dicts from parsed JSON-LD structures."""
    found: list[dict[str, Any]] = []
    if isinstance(node, list):
        for el in node:
            found.extend(extract_jsonld_items(el))
    elif isinstance(node, dict):
        t = node.get("@type")
        is_jp = (isinstance(t, str) and t.lower() == "jobposting") or (
            isinstance(t, list) and any(isinstance(x, str) and x.lower() == "jobposting" for x in t)
        )
        if is_jp:
            found.append(node)
        if "@graph" in node:
            found.extend(extract_jsonld_items(node["@graph"]))
    return found


def extract_jsonld_location(raw_loc: Any) -> str:
    """Extract readable location string from JSON-LD jobLocation field."""
    if not raw_loc:
        return ""
    if isinstance(raw_loc, str):
        return raw_loc.strip()
    if isinstance(raw_loc, list):
        parts: list[str] = []
        for item in raw_loc:
            val = extract_jsonld_location(item)
            if val and val not in parts:
                parts.append(val)
        return " / ".join(parts)
    if isinstance(raw_loc, dict):
        addr = raw_loc.get("address")
        if isinstance(addr, str):
            return addr.strip()
        if isinstance(addr, dict):
            country = addr.get("addressCountry")
            if isinstance(country, dict):
                country = country.get("name") or ""
            parts = [
                str(p).strip()
                for p in (addr.get("addressLocality"), addr.get("addressRegion"), country)
                if isinstance(p, str) and p.strip()
            ]
            if parts:
                return ", ".join(dict.fromkeys(parts))
        name = raw_loc.get("name")
        if isinstance(name, str):
            return name.strip()
    return ""


def extract_jsonld_job_postings_from_selector(sel: Selector) -> list[dict[str, Any]]:
    """Extract schema.org JobPosting dicts from <script type='application/ld+json'> tags via Selector."""
    postings: list[dict[str, Any]] = []
    for script in sel.css("script"):
        stype = str(script.attrib.get("type") or "").strip().lower()
        if stype != "application/ld+json":
            continue
        raw_json = str(script.text or "").strip()
        if not raw_json:
            continue
        try:
            parsed = json.loads(raw_json)
        except json.JSONDecodeError:
            continue
        postings.extend(extract_jsonld_items(parsed))
    return postings
