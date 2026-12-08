from datetime import date, datetime
import hashlib
import re

from .dedup import (
    is_seen,
    make_fingerprint,
    make_fp_seen_hash,
    make_url_seen_hash,
    normalize_url,
)
from .models import EnrichedJob, RawJob, RoleConfig, SourceLog

DEFAULT_CURRENCY_TO_IDR: dict[str, int] = {
    "IDR": 1,
    "RP": 1,
    "USD": 15_500,
    "SGD": 11_500,
    "EUR": 16_500,
    "GBP": 19_500,
    "AUD": 10_000,
    "MYR": 3_500,
}

_NEGATED_REMOTE_RE = re.compile(r"\b(?:not|no|non)[-\s]+(?:a\s+)?remote\b", re.IGNORECASE)
_ONSITE_RE = re.compile(r"\b(on[\s-]?site|onsite|wfo|work\s+from\s+office|in[\s-]?office)\b", re.IGNORECASE)
_HYBRID_RE = re.compile(r"\b(hybrid|wfh/wfo|wfo/wfh)\b", re.IGNORECASE)
_REMOTE_RE = re.compile(
    r"\b(remote|wfa|wfh|work\s+from\s+anywhere|work\s+from\s+home|telecommute|fully\s+remote)\b",
    re.IGNORECASE,
)

_INTERNSHIP_RE = re.compile(
    r"\b(intern|internship|internships|magang|apprentice|apprenticeship|trainee|kampus\s+merdeka|msib|co[\s-]?op)\b",
    re.IGNORECASE,
)
_FREELANCE_RE = re.compile(r"\b(freelance|freelancer|pekerja\s+lepas|project[\s-]based)\b", re.IGNORECASE)
_CONTRACT_RE = re.compile(
    r"\b(pkwt|kontrak|contract|contractor|fixed[\s-]?term|temporary|outsourc\w*)\b",
    re.IGNORECASE,
)
_FULL_TIME_RE = re.compile(
    r"\b(full[\s-]?time|fulltime|permanent|pkwtt|karyawan\s+tetap|pegawai\s+tetap|regular)\b",
    re.IGNORECASE,
)

_LEAD_PLUS_RE = re.compile(
    r"\b(lead|staff|principal|head(?:\s+of)?|director|vp|vice\s+president|chief|avp|svp|manager|architect)\b",
    re.IGNORECASE,
)
_SENIOR_RE = re.compile(
    r"\b(senior|sr\.?|iii|iv|l5|l6|e4|e5|experienced)\b",
    re.IGNORECASE,
)
_MID_RE = re.compile(
    r"\b(mid[\s-]?level|mid|intermediate|middle|ii|l4)\b",
    re.IGNORECASE,
)
_JUNIOR_RE = re.compile(
    r"\b(junior|jr\.?|entry[\s-]?level|entry|fresh\s+grad(?:uate)?|graduate|associate)\b",
    re.IGNORECASE,
)
_SENIORITY_TAG_RE = re.compile(r"^(?:seniority|level|jenjang)\s*:\s*(.+)$", re.IGNORECASE | re.MULTILINE)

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
    "malang",
    "surakarta",
    "balikpapan",
    "pekanbaru",
    "padang",
    "manado",
    "jabodetabek",
    "wib",
    "utc+7",
    "gmt+7",
)
_ID_LOC_RE = re.compile(
    r"\b(?:" + "|".join(re.escape(tok) for tok in _ID_LOC_TOKENS) + r")\b",
    re.IGNORECASE,
)
_ID_COUNTRY_CODE_RE = re.compile(
    r"^\s*id\s*$|\(\s*id\s*\)|\bremote\s*[-–—/]\s*id\s*$",
    re.IGNORECASE,
)
_EXCLUDE_ID_RE = re.compile(
    r"\b(?:exclud(?:e|ing)\s+indonesia|not\s+(?:open\s+to\s+|available\s+in\s+|in\s+)?indonesia)\b",
    re.IGNORECASE,
)
_INCLUSIVE_REMOTE_RE = re.compile(
    r"\b(worldwide|anywhere|global|international|apac|asia[\s-]?pacific|southeast\s+asia|south\s+east\s+asia|asean|sea|asia)\b",
    re.IGNORECASE,
)
_GENERIC_REMOTE_STRIP_RE = re.compile(
    r"\b(fully\s+remote|remote|work\s+from\s+anywhere|work\s+from\s+home|wfa|wfh|telecommute|100%)\b",
    re.IGNORECASE,
)
_GEOLOCK_REGIONS = (
    r"us|usa|u\.s\.|united\s+states|eu|europe|emea|uk|united\s+kingdom|"
    r"canada|latam|australia|india|singapore|anz"
)
_HARD_GEOLOCK_RE = re.compile(
    rf"\b(?:"
    rf"(?:{_GEOLOCK_REGIONS})\s+only|"
    rf"(?:us|u\.s\.)\s+citizens?\s+only|"
    rf"(?:must|need\s+to|required\s+to)\s+(?:be\s+)?(?:located|based|reside|live)\s+in\s+(?:the\s+)?(?:{_GEOLOCK_REGIONS})|"
    rf"work\s+authorization\s+(?:in|for)\s+(?:the\s+)?(?:{_GEOLOCK_REGIONS})"
    rf")\b",
    re.IGNORECASE,
)

_AGE_PREFIX_RE = re.compile(r"(?:usia|umur|age|berusia|berumur)\s*(?:minimal|min\.?|maks\.?|maksimal|max\.?)?\s*$", re.IGNORECASE)
_NON_EXP_SUFFIX_RE = re.compile(
    r"^\s*(?:ago|yang\s+lalu|lalu|old|usia|umur|berdiri|founded|history|in\s+business)\b",
    re.IGNORECASE,
)
_EXP_RANGE_RE = re.compile(
    r"\b(\d{1,2})\s*(?:-|–|—|to|s\.?d\.?|sampai)\s*(\d{1,2})\s*(?:years?|yrs?|tahun|thn)\b",
    re.IGNORECASE,
)
_EXP_MIN_RE = re.compile(
    r"(?:(?:minimum|minimal|min\.?|at\s+least|setidaknya|paling\s+sedikit|>=)\s*(\d{1,2})\s*\+?|\b(\d{1,2})\s*\+)\s*(?:years?|yrs?|tahun|thn)\b",
    re.IGNORECASE,
)
_EXP_EXACT_RE = re.compile(r"\b(\d{1,2})\s*(?:years?|yrs?|tahun|thn)\b", re.IGNORECASE)

_IDR_RE = re.compile(
    r"\b(?:rp\.?\s*|idr\s*)(\d+(?:[\.,]\d+)*)\s*(jt|juta|m|rb|ribu)?(?:\s*[-–to]+\s*(?:\b(?:rp\.?\s*|idr\s*))?(\d+(?:[\.,]\d+)*)\s*(jt|juta|m|rb|ribu)?)?(?:\s*(?:/\s*|per\s+)(bln|bulan|month|monthly|mo|thn|tahun|year|yearly|yr)\b)?",
    re.IGNORECASE,
)
_JUTA_RE = re.compile(
    r"\b(\d+(?:[\.,]\d+)?)\s*(?:(?:-|–|to)\s*(\d+(?:[\.,]\d+)?))?\s*(jt|juta)(?:\s*(?:/\s*|per\s+)(bln|bulan|month|monthly|mo|thn|tahun|year|yearly|yr)\b)?",
    re.IGNORECASE,
)
_JUTA_SALARY_CONTEXT_RE = re.compile(
    r"\b(gaji|salary|compensation|benefit|allowance|uang\s+saku|stipend|tunjangan|upah|penghasilan|take\s+home|range|budget|idr|rp)\b",
    re.IGNORECASE,
)
_JUTA_NON_SALARY_FOLLOW_RE = re.compile(
    r"^\s*(?:users?|pengguna|downloads?|pelanggan|nasabah|customers?|views?|transaksi|followers?|subscribers?|populasi|penduduk)\b",
    re.IGNORECASE,
)
_FX_RE = re.compile(
    r"(\$|€|£|\b(?:usd|sgd|eur|gbp|aud|myr)\s*)(\d+(?:[,\.]\d+)*)\s*(k)?(?:\s*[-–to]+\s*(?:(?:\$|€|£|\b(?:usd|sgd|eur|gbp|aud|myr))\s*)?(\d+(?:[,\.]\d+)*)\s*(k)?)?(?:\s*(?:/\s*|per\s+)(year|yearly|yr|annual|annually|month|monthly|mo|week|weekly|wk|hr|hour|hourly)\b)?",
    re.IGNORECASE,
)
_FX_NON_SALARY_FOLLOW_RE = re.compile(
    r"^\s*(?:funding|raised|seed|series\s+[a-z]|valuation|revenue|arr|mrr|gmv|grant|users?|customers?)\b",
    re.IGNORECASE,
)
_FX_PERK_CONTEXT_RE = re.compile(
    r"\b(?:stipends?|budgets?|allowances?|reimbursements?|equipment|home\s+office|"
    r"learning|wellness|bonus(?:es)?|credits?|perks?|hardware|co-?working|"
    r"relocation|referral|sign[- ]?on|signing)\b",
    re.IGNORECASE,
)
_FX_SALARY_CONTEXT_RE = re.compile(
    r"\b(?:salary|compensation|pay|base|ote|rate|remuneration|gaji|range)\b",
    re.IGNORECASE,
)
_FX_BOUNDARY_RE = re.compile(r"[\r\n;]|(?<!\d)\.(?:\s|$)")
_FX_CURRENCY_SPLIT_RE = re.compile(r"\$|€|£|\b(?:usd|sgd|eur|gbp|aud|myr)\b", re.IGNORECASE)

_REQ_HEADER_NAMES = (
    r"(?:minimum|basic|preferred|key|job|role|required)?\s*"
    r"(?:(?:requirements?|qualifications?|skills?|experience|kualifikasi|persyaratan|syarat|kriteria)"
    r"(?:\s*(?:&|and|/|dan)\s*(?:requirements?|qualifications?|skills?|experience|kualifikasi|persyaratan|syarat|kriteria))*)"
    r"|what\s+we(?:'re|\s+are)\s+looking\s+for"
    r"|what\s+you(?:'ll)?\s+(?:bring|need)"
    r"|who\s+you\s+are"
    r"|ideal\s+candidate"
    r"|your\s+profile"
    r"|you\s+have"
)
_STOP_HEADER_NAMES = (
    r"benefits?(?:\s*(?:&|and)\s*perks)?|perks|compensation|salary(?:\s*(?:&|and)\s*benefits?)?|"
    r"what\s+we\s+offer|why\s+join(?:\s+us)?|about\s+(?:us|the\s+company|company)|company\s+overview|"
    r"how\s+to\s+apply|cara\s+melamar|application\s+process|equal\s+opportunity|eeo|diversity|disclaimer|"
    r"tunjangan|fasilitas|tentang\s+perusahaan"
)
_REQ_LINE_RE = re.compile(
    rf"^(?:[#*\->•\s])*({_REQ_HEADER_NAMES})\s*(?:[:\-–—]\s*(.*))?$",
    re.IGNORECASE,
)
_STOP_LINE_RE = re.compile(
    rf"^(?:[#*\->•\s])*({_STOP_HEADER_NAMES})\s*(?:[:\-–—].*)?$",
    re.IGNORECASE,
)
_REQ_INLINE_RE = re.compile(
    rf"\b({_REQ_HEADER_NAMES})\s*[:\-–—]\s*",
    re.IGNORECASE,
)
_STOP_INLINE_RE = re.compile(
    rf"\b({_STOP_HEADER_NAMES})\s*[:\-–—]\s*",
    re.IGNORECASE,
)

_TIER2_PREFIXES = ("jobspy:", "glints", "dealls")


def _contains_keyword(text_l: str, keyword: str) -> bool:
    kw = keyword.strip().lower()
    if not kw:
        return False
    return re.search(rf"(?<![a-z0-9]){re.escape(kw)}(?![a-z0-9])", text_l) is not None


def matches_role(job: RawJob, role: RoleConfig) -> bool:
    """Return True if job title matches role keywords and is not vetoed by exclude_keywords."""
    title_l = (job.title or "").lower()
    matched_pos = [kw.strip().lower() for kw in role.keywords if _contains_keyword(title_l, kw)]
    if not matched_pos:
        return False
    for ex in role.exclude_keywords:
        ex_l = ex.strip().lower()
        if not ex_l or not _contains_keyword(title_l, ex_l):
            continue
        if any(ex_l in pos for pos in matched_pos):
            continue
        return False
    return True


def assign_roles(raw_jobs: list[RawJob], roles: list[RoleConfig]) -> dict[str, list[RawJob]]:
    """Assign each raw job to at most one role with lowest (priority, sort_order, slug)."""
    ordered_roles = sorted(roles, key=lambda r: (r.priority, r.sort_order, r.slug))
    buckets: dict[str, list[RawJob]] = {r.slug: [] for r in roles}
    for job in raw_jobs:
        if not (job.title or "").strip() or not (job.url or "").strip():
            continue
        for role in ordered_roles:
            if matches_role(job, role):
                buckets[role.slug].append(job)
                break
    return buckets


def detect_work_mode(job: RawJob) -> str:
    """Classify work_mode as 'remote', 'hybrid', 'onsite', or 'unknown'."""
    header = _NEGATED_REMOTE_RE.sub(" ", f"{job.location} {job.employment_type} {job.title}")
    if _HYBRID_RE.search(header):
        return "hybrid"

    has_onsite = bool(_ONSITE_RE.search(header))
    has_remote = job.is_remote or bool(_REMOTE_RE.search(header))
    if has_onsite and has_remote:
        return "hybrid"
    if has_onsite:
        return "onsite"
    if has_remote:
        return "remote"

    desc_head = _NEGATED_REMOTE_RE.sub(" ", (job.description or "")[:1200])
    if _HYBRID_RE.search(desc_head):
        return "hybrid"
    d_onsite = bool(_ONSITE_RE.search(desc_head))
    d_remote = bool(_REMOTE_RE.search(desc_head))
    if d_onsite and d_remote:
        return "hybrid"
    if d_onsite:
        return "onsite"
    if d_remote:
        return "remote"
    return "unknown"


def _is_indonesia_location(loc_l: str) -> bool:
    if not loc_l or "idaho" in loc_l:
        return False
    if _ID_LOC_RE.search(loc_l):
        return True
    return bool(_ID_COUNTRY_CODE_RE.search(loc_l))


def is_geo_eligible(job: RawJob, work_mode: str) -> bool:
    """Accept Indonesia (any work mode) and unrestricted/APAC/SEA/Worldwide remote; reject geo-locked or non-ID onsite/hybrid."""
    loc_l = (job.location or "").lower()
    desc_l = (job.description or "").lower()
    title_l = (job.title or "").lower()

    if _EXCLUDE_ID_RE.search(f"{loc_l} {desc_l}"):
        return False

    if _is_indonesia_location(loc_l):
        return True

    if work_mode != "remote":
        return not loc_l.strip() and job.region == "indonesia"

    # Remote job outside explicitly named Indonesia location
    if _HARD_GEOLOCK_RE.search(f"{title_l}\n{loc_l}\n{desc_l}"):
        return False

    if _INCLUSIVE_REMOTE_RE.search(loc_l):
        return True

    # If location has specific non-remote qualifier (e.g. "Remote - US", "Remote - Europe", "Remote, Canada") -> reject
    cleaned_loc = _GENERIC_REMOTE_STRIP_RE.sub(" ", loc_l)
    cleaned_loc = re.sub(r"[\s\-–—,/()|]+", "", cleaned_loc)
    return len(cleaned_loc) == 0


def detect_employment_type(job: RawJob) -> str:
    """Tag employment_type as 'full_time', 'contract', 'freelance', 'internship', or 'unknown'."""
    primary = f"{job.title} {job.employment_type}"
    for text in (primary, (job.description or "")[:1500]):
        if _INTERNSHIP_RE.search(text):
            return "internship"
        if _FREELANCE_RE.search(text):
            return "freelance"
        if _CONTRACT_RE.search(text):
            return "contract"
        if _FULL_TIME_RE.search(text):
            return "full_time"
    return "unknown"


def detect_seniority(job: RawJob, employment_type: str) -> str:
    """Tag seniority as 'intern', 'junior', 'mid', 'senior', 'lead_plus', or 'unknown'."""
    title = job.title or ""
    if employment_type == "internship" or _INTERNSHIP_RE.search(title):
        return "intern"

    tag_matches = _SENIORITY_TAG_RE.findall((job.description or "")[:1500])
    signal_text = f"{title} {' '.join(tag_matches)}"

    if _LEAD_PLUS_RE.search(signal_text):
        return "lead_plus"
    if _SENIOR_RE.search(signal_text):
        return "senior"
    if _MID_RE.search(signal_text):
        return "mid"
    if _JUNIOR_RE.search(signal_text):
        return "junior"
    return "unknown"


def _scan_experience_in_text(text: str) -> tuple[int | None, int | None, str] | None:
    candidates: list[tuple[int, int, int | None, str]] = []

    def _valid_span(start: int, end: int, val: int) -> bool:
        if val > 20:
            return False
        if _AGE_PREFIX_RE.search(text[max(0, start - 24) : start]):
            return False
        if _NON_EXP_SUFFIX_RE.search(text[end : end + 24]):
            return False
        return True

    for m in _EXP_RANGE_RE.finditer(text):
        n1, n2 = int(m.group(1)), int(m.group(2))
        if n1 <= n2 and _valid_span(m.start(), m.end(), n2):
            label = f"{n1} thn" if n1 == n2 else f"{n1}-{n2} thn"
            candidates.append((m.start(), n1, n2, label))

    for m in _EXP_MIN_RE.finditer(text):
        n = int(m.group(1) or m.group(2))
        if _valid_span(m.start(), m.end(), n):
            candidates.append((m.start(), n, None, f"{n}+ thn"))

    for m in _EXP_EXACT_RE.finditer(text):
        n = int(m.group(1))
        if _valid_span(m.start(), m.end(), n):
            candidates.append((m.start(), n, n, f"{n} thn"))

    if not candidates:
        return None
    # Pick earliest match; if multiple regexes match same position, prefer range/min over exact
    candidates.sort(key=lambda item: (item[0], 0 if item[2] != item[1] else 1))
    _, exp_min, exp_max, label = candidates[0]
    return exp_min, exp_max, label


def extract_experience(text: str) -> tuple[int | None, int | None, str]:
    """Extract (exp_min_years, exp_max_years, exp_label) from JD text; defaults to 'Tidak dicantumkan'."""
    if not text or not text.strip():
        return None, None, "Tidak dicantumkan"
    excerpt = extract_requirements_excerpt(text)
    if excerpt:
        found = _scan_experience_in_text(excerpt)
        if found is not None:
            return found
    found = _scan_experience_in_text(text)
    return found if found is not None else (None, None, "Tidak dicantumkan")


def _normalize_number(raw: str, unit: str | None, allow_small: bool = False) -> float | None:
    if not raw:
        return None
    cleaned = raw.strip().rstrip(".,")
    if not cleaned:
        return None
    if "." in cleaned and "," in cleaned:
        cleaned = cleaned.replace(".", "").replace(",", ".")
    elif re.fullmatch(r"\d{1,3}(?:\.\d{3})+", cleaned):
        cleaned = cleaned.replace(".", "")
    elif re.fullmatch(r"\d{1,3}(?:,\d{3})+", cleaned):
        cleaned = cleaned.replace(",", "")
    else:
        cleaned = cleaned.replace(",", ".")
    try:
        val = float(cleaned)
    except ValueError:
        return None

    u = (unit or "").lower()
    if u in {"jt", "juta", "m"}:
        val *= 1_000_000
    elif u in {"rb", "ribu", "k"}:
        val *= 1_000
    elif val < 100 and not u and not allow_small:
        return None
    return val


def _to_monthly(amount: float, interval: str | None) -> float:
    iv = (interval or "").lower()
    if iv in {"year", "yr", "yearly", "annual", "annually", "thn", "tahun"}:
        return amount / 12.0
    if iv in {"hr", "hour", "hourly", "jam"}:
        return amount * 160.0
    if iv in {"week", "wk", "weekly", "minggu"}:
        return amount * 4.33
    return amount


def _format_idr_short(amount: int) -> str:
    if amount >= 1_000_000:
        millions = amount / 1_000_000
        if abs(millions - round(millions)) < 0.05:
            return f"Rp {int(round(millions))} jt"
        if abs(millions * 2 - round(millions * 2)) < 0.05:
            return f"Rp {millions:.1f} jt"
    return f"Rp {amount:,}".replace(",", ".")


def _format_salary_display(
    monthly_idr: int,
    *,
    min_monthly_idr: int | None = None,
    fx_curr: str | None = None,
    fx_amount: float | None = None,
    fx_interval: str | None = None,
) -> str:
    if fx_curr and fx_curr != "IDR" and fx_amount is not None:
        iv_l = (fx_interval or "").lower()
        if iv_l in {"year", "yr", "yearly", "annual", "annually", "thn", "tahun"}:
            iv_tag = "/yr"
        elif iv_l in {"hr", "hour", "hourly", "jam"}:
            iv_tag = "/hr"
        elif iv_l in {"week", "wk", "weekly", "minggu"}:
            iv_tag = "/wk"
        else:
            iv_tag = "/mo"
        return f"{fx_curr} {int(round(fx_amount)):,}{iv_tag} (~{_format_idr_short(monthly_idr)}/bln)"
    if min_monthly_idr is not None and min_monthly_idr > 0 and min_monthly_idr < monthly_idr:
        return f"{_format_idr_short(min_monthly_idr)} - {_format_idr_short(monthly_idr)}/bln"
    return f"{_format_idr_short(monthly_idr)}/bln"


def parse_salary(job: RawJob, rates: dict[str, int] | None = None) -> tuple[int | None, str]:
    """Estimate monthly IDR salary and build clean salary_display without rejecting low salaries."""
    rate_map = rates or DEFAULT_CURRENCY_TO_IDR
    best = job.salary_max if job.salary_max is not None else job.salary_min
    if best is not None and best > 0:
        curr = (job.salary_currency or "IDR").upper()
        rate = rate_map.get(curr, 1)
        interval = job.salary_interval
        if not interval and curr != "IDR" and best >= 20_000:
            interval = "yearly"
        monthly_idr = int(round(_to_monthly(float(best), interval) * rate))
        min_idr = (
            int(round(_to_monthly(float(job.salary_min), interval) * rate))
            if job.salary_min and job.salary_min > 0
            else None
        )
        return monthly_idr, _format_salary_display(
            monthly_idr,
            min_monthly_idr=min_idr,
            fx_curr=curr,
            fx_amount=float(best),
            fx_interval=interval,
        )

    text = f"{job.title}\n{job.description}"

    idr_match = _IDR_RE.search(text)
    if idr_match:
        n1, u1, n2, u2, iv = idr_match.groups()
        eff_u = u2 or u1
        v2 = _normalize_number(n2, eff_u) if n2 else None
        v1 = _normalize_number(n1, u1 or eff_u)
        val = v2 if v2 is not None else v1
        if val is not None and val >= 500_000:
            monthly_idr = int(round(_to_monthly(val, iv)))
            min_idr = int(round(_to_monthly(v1, iv))) if (v1 and v2 and v1 < v2) else None
            return monthly_idr, _format_salary_display(monthly_idr, min_monthly_idr=min_idr)

    for m in _JUTA_RE.finditer(text):
        if _JUTA_NON_SALARY_FOLLOW_RE.search(text[m.end() : m.end() + 24]):
            continue
        context_slice = text[max(0, m.start() - 48) : min(len(text), m.end() + 32)]
        has_iv = bool(m.group(4))
        if not has_iv and not _JUTA_SALARY_CONTEXT_RE.search(context_slice):
            continue
        n1, n2, u, iv = m.groups()
        v2 = _normalize_number(n2, u) if n2 else None
        v1 = _normalize_number(n1, u)
        val = v2 if v2 is not None else v1
        if val is not None and val >= 1_000_000:
            monthly_idr = int(round(_to_monthly(val, iv)))
            min_idr = int(round(_to_monthly(v1, iv))) if (v1 and v2 and v1 < v2) else None
            return monthly_idr, _format_salary_display(monthly_idr, min_monthly_idr=min_idr)

    for m in _FX_RE.finditer(text):
        if _FX_NON_SALARY_FOLLOW_RE.search(text[m.end() : m.end() + 24]):
            continue
        raw_before = text[max(0, m.start() - 50) : m.start()]
        raw_after = text[m.end() : min(len(text), m.end() + 60)]
        before_ctx = _FX_BOUNDARY_RE.split(raw_before)[-1]
        after_ctx = _FX_CURRENCY_SPLIT_RE.split(_FX_BOUNDARY_RE.split(raw_after)[0])[0]
        if _FX_PERK_CONTEXT_RE.search(f"{before_ctx} {after_ctx}"):
            continue
        sym, n1, k1, n2, k2, iv = m.groups()
        sym_u = sym.strip().upper()
        curr = (
            "USD"
            if sym_u in {"$", "USD"}
            else "EUR"
            if sym_u in {"€", "EUR"}
            else "GBP"
            if sym_u in {"£", "GBP"}
            else sym_u
        )
        rate = rate_map.get(curr, 15_500)
        eff_k = k2 or k1
        allow_small = bool(iv)
        val = (
            _normalize_number(n2, eff_k, allow_small=allow_small)
            if n2
            else _normalize_number(n1, k1 or eff_k, allow_small=allow_small)
        )
        if val is not None:
            if not iv and val < 20_000:
                header_ctx = raw_before if re.search(r":\s*[\r\n]+\s*$", raw_before) else before_ctx
                if not _FX_SALARY_CONTEXT_RE.search(f"{header_ctx} {after_ctx}"):
                    continue
            if not iv and val >= 20_000:
                iv = "yearly"
            monthly_idr = int(round(_to_monthly(val, iv) * rate))
            if monthly_idr >= 1_000_000:
                return monthly_idr, _format_salary_display(
                    monthly_idr,
                    fx_curr=curr,
                    fx_amount=val,
                    fx_interval=iv,
                )

    return None, "Undisclosed"


def _cap_excerpt(text: str, max_len: int) -> str:
    cleaned = re.sub(r"\n{3,}", "\n\n", text).strip()
    if len(cleaned) <= max_len:
        return cleaned
    if max_len <= 3:
        return cleaned[:max_len]
    cut = cleaned[: max_len - 3]
    last_break = max(cut.rfind("\n"), cut.rfind(". "), cut.rfind(" "))
    if last_break >= max_len // 2:
        cut = cut[:last_break]
    return f"{cut.rstrip()}..."


def extract_requirements_excerpt(description: str, max_len: int = 1500) -> str:
    """Extract the Requirements/Qualifications section from JD text and cap cleanly at max_len chars."""
    if not description or not description.strip():
        return ""

    normalized = description.replace("\r\n", "\n").replace("\r", "\n").strip()
    lines = normalized.splitlines()

    if len(lines) > 1:
        collected: list[str] = []
        capturing = False
        for line in lines:
            stripped = line.strip()
            if not capturing:
                m = _REQ_LINE_RE.match(stripped)
                if m:
                    capturing = True
                    collected.append(stripped)
                continue
            if _STOP_LINE_RE.match(stripped) and not _REQ_LINE_RE.match(stripped):
                break
            collected.append(stripped)

        if collected:
            return _cap_excerpt("\n".join(collected), max_len)

    inline_start = _REQ_INLINE_RE.search(normalized)
    if inline_start:
        rest = normalized[inline_start.start() :]
        inline_stop = _STOP_INLINE_RE.search(rest[len(inline_start.group(0)) :])
        if inline_stop:
            rest = rest[: len(inline_start.group(0)) + inline_stop.start()]
        return _cap_excerpt(rest, max_len)

    return _cap_excerpt(re.sub(r"[ \t]+", " ", normalized), max_len)


def parse_posted_date(raw_date: str | None) -> date | None:
    """Parse date_posted string into a calendar date if valid, otherwise return None."""
    if not raw_date or not raw_date.strip():
        return None
    s = raw_date.strip()
    if len(s) >= 10 and re.match(r"^\d{4}-\d{2}-\d{2}", s):
        try:
            return date.fromisoformat(s[:10])
        except ValueError:
            return None
    for fmt in ("%d %b %Y", "%d %B %Y", "%b %d, %Y", "%B %d, %Y", "%d/%m/%Y", "%Y/%m/%d"):
        try:
            return datetime.strptime(s, fmt).date()
        except ValueError:
            continue
    return None


def _infer_tier(source_name: str) -> int:
    low = source_name.lower()
    return 2 if any(low.startswith(pref) for pref in _TIER2_PREFIXES) else 1


def _make_job_id(role_slug: str, norm_url: str, fp: str, raw_id: str) -> str:
    seed = f"{role_slug}|{norm_url or raw_id}|{fp}"
    digest = hashlib.sha256(seed.encode("utf-8")).hexdigest()[:16]
    return f"job-{digest}"


def _metadata_richness(job: EnrichedJob) -> tuple[int, int]:
    signals = 0
    if job.estimated_monthly_idr is not None:
        signals += 2
    if job.exp_min_years is not None:
        signals += 1
    if job.work_mode != "unknown":
        signals += 1
    if job.employment_type != "unknown":
        signals += 1
    if len(job.requirements_excerpt) >= 40:
        signals += 1
    return signals, min(len(job.requirements_excerpt), 1500)


def _init_source_logs(
    role_slug: str,
    raw_jobs: list[RawJob],
    source_stats: list[dict] | None,
    raw_counts_by_source: dict[str, int] | None = None,
) -> dict[str, SourceLog]:
    logs: dict[str, SourceLog] = {}
    for stat in source_stats or []:
        name = str(stat.get("source_name") or stat.get("source") or "").strip()
        if not name:
            continue
        tier = 2 if stat.get("tier") == 2 else _infer_tier(name)
        logs[name] = SourceLog(
            role_slug=role_slug,
            source_name=name,
            tier=tier,
            status=str(stat.get("status") or "ok"),
            raw_fetched=max(0, int(stat.get("count") or 0)),
            needs_local_catchup=1 if stat.get("needs_local_catchup") else 0,
            error_summary=stat.get("error") or None,
        )

    local_counts: dict[str, int] = {}
    for job in raw_jobs:
        local_counts[job.source] = local_counts.get(job.source, 0) + 1
    raw_counts: dict[str, int] = dict(raw_counts_by_source or {})
    for src_name, cnt in local_counts.items():
        if cnt > raw_counts.get(src_name, 0):
            raw_counts[src_name] = cnt
    for src_name, cnt in raw_counts.items():
        if src_name not in logs:
            logs[src_name] = SourceLog(
                role_slug=role_slug,
                source_name=src_name,
                tier=_infer_tier(src_name),
                status="ok",
                raw_fetched=cnt,
            )
        elif cnt > logs[src_name].raw_fetched:
            logs[src_name].raw_fetched = cnt
    return logs


def enrich_and_select_for_role(
    raw_jobs: list[RawJob],
    role: RoleConfig,
    seen_hashes: set[str],
    today: date,
    cap: int = 20,
    max_per_company: int = 2,
    source_stats: list[dict] | None = None,
    raw_counts_by_source: dict[str, int] | None = None,
) -> tuple[list[EnrichedJob], dict[str, SourceLog]]:
    """Filter raw jobs by role/geo/staleness, tag Open Bot metadata, dedup, and cap per-role & per-company."""
    logs = _init_source_logs(role.slug, raw_jobs, source_stats, raw_counts_by_source)
    candidates: list[tuple[int, EnrichedJob]] = []

    for idx, raw in enumerate(raw_jobs):
        title = (raw.title or "").strip()
        apply_url = (raw.url or "").strip()
        if not title or not apply_url:
            continue
        if not matches_role(raw, role):
            continue

        work_mode = detect_work_mode(raw)
        if not is_geo_eligible(raw, work_mode):
            continue

        posted_dt = parse_posted_date(raw.date_posted)
        if posted_dt is not None and (today - posted_dt).days > 30:
            continue

        src_log = logs[raw.source]
        src_log.matched_role += 1

        company = (raw.company or "").strip() or "Unknown"
        norm_url = normalize_url(apply_url) or apply_url
        fp = make_fingerprint(company, title)
        if is_seen(norm_url, fp, role.slug, seen_hashes):
            src_log.dedup_skipped += 1
            continue

        emp_type = detect_employment_type(raw)
        seniority = detect_seniority(raw, emp_type)
        exp_min, exp_max, exp_label = extract_experience(f"{title}\n{raw.description}")
        est_idr, sal_display = parse_salary(raw)
        excerpt = extract_requirements_excerpt(raw.description)

        enriched = EnrichedJob(
            id=_make_job_id(role.slug, norm_url, fp, raw.job_id),
            role_slug=role.slug,
            source=raw.source,
            company=company,
            title=title,
            location=(raw.location or "").strip(),
            work_mode=work_mode,
            employment_type=emp_type,
            seniority=seniority,
            exp_min_years=exp_min,
            exp_max_years=exp_max,
            exp_label=exp_label,
            estimated_monthly_idr=est_idr,
            salary_display=sal_display,
            requirements_excerpt=excerpt,
            apply_url=apply_url,
            normalized_url=norm_url,
            fingerprint=fp,
            date_posted=posted_dt.isoformat() if posted_dt is not None else None,
        )
        candidates.append((idx, enriched))

    # Rank newest date_posted + richest metadata first so intra-batch dedup and quota keep the best copy
    candidates.sort(
        key=lambda item: (
            1 if item[1].date_posted else 0,
            item[1].date_posted or "",
            *_metadata_richness(item[1]),
            -item[0],
        ),
        reverse=True,
    )

    batch_seen: set[str] = set()
    unique_ranked: list[EnrichedJob] = []
    for _, job in candidates:
        if is_seen(job.normalized_url, job.fingerprint, role.slug, batch_seen):
            logs[job.source].dedup_skipped += 1
            continue
        batch_seen.add(make_url_seen_hash(job.normalized_url, role.slug))
        batch_seen.add(make_fp_seen_hash(job.fingerprint, role.slug))
        unique_ranked.append(job)

    selected: list[EnrichedJob] = []
    company_counts: dict[str, int] = {}
    for job in unique_ranked:
        if len(selected) >= cap:
            break
        comp_key = re.sub(r"\s+", " ", job.company.strip().lower())
        if company_counts.get(comp_key, 0) >= max_per_company:
            continue
        company_counts[comp_key] = company_counts.get(comp_key, 0) + 1
        selected.append(job)
        logs[job.source].newly_added += 1

    return selected, logs
