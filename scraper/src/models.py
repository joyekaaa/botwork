from dataclasses import dataclass, field
from typing import Any


@dataclass
class RoleConfig:
    """Target job role configuration with matching/exclusion keywords and discovery queries."""

    slug: str
    display_name: str
    keywords: list[str] = field(default_factory=list)
    exclude_keywords: list[str] = field(default_factory=list)
    queries: list[str] = field(default_factory=list)
    sort_order: int = 0
    priority: int = 50


@dataclass
class RawJob:
    """Normalized raw job posting emitted by any Tier 1 or Tier 2 source adapter."""

    job_id: str
    source: str
    company: str
    title: str
    location: str
    description: str
    url: str
    date_posted: str = ""
    salary_min: float | None = None
    salary_max: float | None = None
    salary_currency: str | None = None
    salary_interval: str | None = None
    employment_type: str = ""
    is_remote: bool = False
    region: str = "global"


@dataclass
class EnrichedJob:
    """Geo-eligible, tagged, and quota-selected job matching Worker ingest schema."""

    id: str
    role_slug: str
    source: str
    company: str
    title: str
    location: str
    work_mode: str
    employment_type: str
    seniority: str
    exp_min_years: int | None
    exp_max_years: int | None
    exp_label: str
    estimated_monthly_idr: int | None
    salary_display: str
    requirements_excerpt: str
    apply_url: str
    normalized_url: str
    fingerprint: str
    date_posted: str | None = None

    def to_ingest_dict(self) -> dict[str, Any]:
        """Serialize job into the Worker POST /api/internal/ingest payload schema."""
        return {
            "id": self.id,
            "role_slug": self.role_slug,
            "source": self.source,
            "company": self.company,
            "title": self.title,
            "location": self.location,
            "work_mode": self.work_mode,
            "employment_type": self.employment_type,
            "seniority": self.seniority,
            "exp_min_years": self.exp_min_years,
            "exp_max_years": self.exp_max_years,
            "exp_label": self.exp_label,
            "estimated_monthly_idr": self.estimated_monthly_idr,
            "salary_display": self.salary_display,
            "requirements_excerpt": self.requirements_excerpt,
            "apply_url": self.apply_url,
            "normalized_url": self.normalized_url,
            "fingerprint": self.fingerprint,
            "date_posted": self.date_posted,
        }


@dataclass
class SourceLog:
    """Per-(role, source) execution and funnel metrics matching Worker source_logs schema."""

    role_slug: str
    source_name: str
    tier: int
    status: str = "ok"
    raw_fetched: int = 0
    matched_role: int = 0
    dedup_skipped: int = 0
    newly_added: int = 0
    needs_local_catchup: int = 0
    error_summary: str | None = None

    def to_ingest_dict(self) -> dict[str, Any]:
        """Serialize source log into the Worker source_logs payload schema."""
        return {
            "role_slug": self.role_slug,
            "source_name": self.source_name,
            "tier": 2 if self.tier == 2 else 1,
            "status": self.status,
            "raw_fetched": max(0, int(self.raw_fetched)),
            "matched_role": max(0, int(self.matched_role)),
            "dedup_skipped": max(0, int(self.dedup_skipped)),
            "newly_added": max(0, int(self.newly_added)),
            "needs_local_catchup": 1 if self.needs_local_catchup else 0,
            "error_summary": self.error_summary,
        }
