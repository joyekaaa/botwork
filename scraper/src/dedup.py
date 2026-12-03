import re
from urllib.parse import parse_qsl, urlencode, urlparse, urlunparse

_TRACKING_PARAMS = frozenset({"ref", "source", "trk", "fbclid", "gclid", "gh_src", "mc_cid", "mc_eid"})


def normalize_url(url: str) -> str:
    """Normalize a job URL matching Worker normalizeSubmittedUrl."""
    if not url or not url.strip():
        return ""
    parsed = urlparse(url.strip())
    kept_query = sorted(
        (k, v)
        for k, v in parse_qsl(parsed.query, keep_blank_values=False)
        if not k.lower().startswith("utm_") and k.lower() not in _TRACKING_PARAMS
    )
    path = (parsed.path.rstrip("/") or "/") if parsed.netloc else parsed.path.rstrip("/")
    return urlunparse(
        (
            parsed.scheme.lower(),
            parsed.netloc.lower(),
            path,
            "",
            urlencode(kept_query),
            "",
        )
    )


def _norm_fp_part(value: str) -> str:
    return re.sub(r"[^a-z0-9]+", " ", (value or "").lower()).strip()


def make_fingerprint(company: str, title: str) -> str:
    """Build normalized company::title fingerprint aligned with Worker makeJobFingerprint."""
    return f"{_norm_fp_part(company)}::{_norm_fp_part(title)}"


def make_url_seen_hash(norm_url: str, role_slug: str) -> str:
    """Build Worker seen_fingerprints key for normalized URL."""
    return f"url::{role_slug}::{norm_url}"


def make_fp_seen_hash(fp: str, role_slug: str) -> str:
    """Build Worker seen_fingerprints key for company::title fingerprint."""
    return f"fp::{role_slug}::{fp}"


def is_seen(norm_url: str, fp: str, role_slug: str, seen_hashes: set[str]) -> bool:
    """Check whether either dual dedup key (url:: or fp::) exists in seen_hashes for role_slug."""
    if norm_url and make_url_seen_hash(norm_url, role_slug) in seen_hashes:
        return True
    if fp and fp != "::" and make_fp_seen_hash(fp, role_slug) in seen_hashes:
        return True
    return False
