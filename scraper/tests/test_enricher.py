from datetime import date
from pathlib import Path
import yaml

from src.dedup import (
    is_seen,
    make_fingerprint,
    make_fp_seen_hash,
    make_url_seen_hash,
    normalize_url,
)
from src.enricher import (
    assign_roles,
    detect_employment_type,
    detect_seniority,
    detect_work_mode,
    enrich_and_select_for_role,
    extract_experience,
    extract_requirements_excerpt,
    is_geo_eligible,
    parse_salary,
)
from src.models import EnrichedJob, RawJob, RoleConfig, SourceLog

CONFIG_DIR = Path(__file__).resolve().parent.parent / "config"
TODAY = date(2026, 12, 3)


def make_role(slug: str = "ui-ux-design") -> RoleConfig:
    roles_data = yaml.safe_load((CONFIG_DIR / "roles.yaml").read_text(encoding="utf-8"))
    for entry in roles_data["roles"]:
        if entry["slug"] == slug:
            return RoleConfig(
                slug=entry["slug"],
                display_name=entry["display_name"],
                keywords=entry["keywords"],
                exclude_keywords=entry.get("exclude_keywords", []),
                queries=entry.get("queries", []),
                sort_order=entry.get("sort_order", 0),
                priority=entry.get("priority", 50),
            )
    raise ValueError(f"Unknown role slug: {slug}")


def make_raw_job(**overrides) -> RawJob:
    base = {
        "job_id": "raw-1",
        "source": "greenhouse:xendit",
        "company": "Xendit",
        "title": "Product Designer",
        "location": "Jakarta, Indonesia",
        "description": "Requirements:\n- 2-4 years experience in Figma\n- Design systems",
        "url": "https://boards.greenhouse.io/xendit/jobs/123",
        "date_posted": "2026-12-01",
        "salary_min": None,
        "salary_max": None,
        "salary_currency": None,
        "salary_interval": None,
        "employment_type": "Full-time",
        "is_remote": False,
        "region": "indonesia",
    }
    base.update(overrides)
    return RawJob(**base)


def test_seed_configs_sanitized_and_complete():
    roles_raw = (CONFIG_DIR / "roles.yaml").read_text(encoding="utf-8")
    sources_raw = (CONFIG_DIR / "seed_sources.yaml").read_text(encoding="utf-8")
    combined_raw = (roles_raw + "\n" + sources_raw).lower()

    for forbidden in ("master_profile", "tracker.csv", "joyekaps", "min_monthly_idr", "ba_exclude_seniority", "proxies"):
        assert forbidden not in combined_raw

    roles_cfg = yaml.safe_load(roles_raw)["roles"]
    by_slug = {r["slug"]: r for r in roles_cfg}
    expected_priorities = {
        "ui-ux-design": 20,
        "business-analyst": 20,
        "android-engineer": 10,
        "mobile-engineer": 20,
        "devops": 30,
        "full-stack": 40,
        "front-end": 50,
        "back-end": 50,
        "web-dev": 60,
        "programmer": 90,
    }
    assert set(by_slug.keys()) == set(expected_priorities.keys())
    for slug, expected_prio in expected_priorities.items():
        assert by_slug[slug]["priority"] == expected_prio
    assert len(by_slug["ui-ux-design"]["keywords"]) == 14
    assert len(by_slug["business-analyst"]["keywords"]) == 5
    assert "system analyst" in by_slug["business-analyst"]["exclude_keywords"]
    assert "senior" not in by_slug["business-analyst"]["exclude_keywords"]
    assert "intern" not in by_slug["business-analyst"]["exclude_keywords"]
    assert by_slug["programmer"]["keywords"] == ["programmer", "software developer", "software engineer"]

    sources_cfg = yaml.safe_load(sources_raw)["sources"]
    keys = {(s["adapter"], s["slug_or_key"]): s for s in sources_cfg}
    assert len(sources_cfg) >= 35
    assert ("greenhouse", "xendit") in keys
    assert ("lever", "ninjavan") in keys
    assert ("ashby", "linear") in keys
    assert ("smartrecruiters", "Grab") in keys
    assert ("workable", "amartha") in keys
    assert ("idnremote", "default") in keys
    gsheet = keys[("gsheet_directory", "startup-id-directory")]
    assert gsheet["tier"] == 1
    assert gsheet["config"]["sheet_id"] == "1X2Q1iSeAne_MUgziNt9Q7tzaciNszLyxS2n3faPCK-8"
    assert str(gsheet["config"]["gid"]) == "636614546"

    for tier2_pair in [
        ("jobspy", "linkedin"),
        ("jobspy", "indeed"),
        ("jobspy", "seek"),
        ("glints", "indonesia"),
        ("dealls", "indonesia"),
    ]:
        assert keys[tier2_pair]["tier"] == 2


def test_dedup_normalization_and_dual_seen_keys():
    u1 = normalize_url("HTTPS://Boards.Greenhouse.io/xendit/jobs/123/?utm_source=ig&ref=abc&gh_src=li&gh_jid=99")
    u2 = normalize_url("https://boards.greenhouse.io/xendit/jobs/123?gh_jid=99&trk=xyz")
    assert u1 == "https://boards.greenhouse.io/xendit/jobs/123?gh_jid=99"
    assert u1 == u2
    assert normalize_url("https://example.com") == "https://example.com/"
    assert normalize_url("https://example.com/?gh_src=linkedin&utm_medium=social") == "https://example.com/"

    fp = make_fingerprint("  PT. Grab   Indonesia ", " UI/UX   Designer ")
    assert fp == "pt grab indonesia::ui ux designer"
    assert make_fingerprint("PT. Grab", "UI/UX Designer") == "pt grab::ui ux designer"

    url_hash = make_url_seen_hash(u1, "ui-ux-design")
    fp_hash = make_fp_seen_hash(fp, "ui-ux-design")
    assert url_hash == f"url::ui-ux-design::{u1}"
    assert fp_hash == f"fp::ui-ux-design::{fp}"

    assert is_seen(u1, "other::title", "ui-ux-design", {url_hash}) is True
    assert is_seen("https://other.example/1", fp, "ui-ux-design", {fp_hash}) is True
    assert is_seen(u1, fp, "business-analyst", {url_hash, fp_hash}) is False
    assert is_seen("", "other::title", "ui-ux-design", {"url::ui-ux-design::"}) is False


def test_geo_eligibility_rules():
    # Accepted: Indonesia in all work modes
    assert is_geo_eligible(make_raw_job(location="Jakarta, Indonesia (Onsite)"), "onsite") is True
    assert is_geo_eligible(make_raw_job(location="Bandung, Indonesia"), "hybrid") is True
    assert is_geo_eligible(make_raw_job(location="Bali"), "unknown") is True
    assert is_geo_eligible(make_raw_job(location="Jakarta", is_remote=True), "remote") is True
    assert is_geo_eligible(make_raw_job(location="ID", is_remote=True), "remote") is True
    assert is_geo_eligible(make_raw_job(location="Remote (ID)", is_remote=True), "remote") is True

    # Accepted: Unrestricted / APAC / SEA / Worldwide remote
    for loc in (
        "Remote - Worldwide",
        "Anywhere",
        "Remote (Global)",
        "Remote - APAC",
        "Remote - Southeast Asia",
        "Remote",
    ):
        assert is_geo_eligible(make_raw_job(location=loc, is_remote=True, region="global"), "remote") is True

    # Rejected: Non-Indonesia onsite / hybrid / unknown & substring / Idaho traps
    assert is_geo_eligible(make_raw_job(location="San Francisco, CA (Onsite)", region="global"), "onsite") is False
    assert is_geo_eligible(make_raw_job(location="London, UK", region="global"), "hybrid") is False
    assert is_geo_eligible(make_raw_job(location="Singapore", region="global"), "unknown") is False
    assert is_geo_eligible(make_raw_job(location="Boise, ID", region="global"), "onsite") is False
    assert is_geo_eligible(make_raw_job(location="ID, USA", region="global"), "onsite") is False
    assert is_geo_eligible(make_raw_job(location="Remote - ID, USA", is_remote=True, region="global"), "remote") is False
    assert is_geo_eligible(make_raw_job(location="Remote (ID: 123)", is_remote=True, region="global"), "remote") is False
    assert is_geo_eligible(make_raw_job(location="Globalisation Hub, UK", region="global"), "onsite") is False
    assert is_geo_eligible(make_raw_job(location="Remote - Globalisation EU", is_remote=True, region="global"), "remote") is False

    # Rejected: Geo-locked remote (location & bottom of long description)
    for locked_loc in (
        "Remote - US Only",
        "Remote (EU Only)",
        "Remote - UK Only",
        "Remote - Canada Only",
        "Remote - EMEA Only",
        "Remote - LATAM Only",
    ):
        assert is_geo_eligible(make_raw_job(location=locked_loc, is_remote=True, region="global"), "remote") is False

    assert (
        is_geo_eligible(
            make_raw_job(
                location="Remote",
                description="Great team. Applicants must be US Citizens Only.",
                is_remote=True,
                region="global",
            ),
            "remote",
        )
        is False
    )

    long_tail_geolock = ("About the team and design craft. " * 100) + "\nEligibility: Candidates must be located in Singapore."
    assert (
        is_geo_eligible(
            make_raw_job(
                location="Remote",
                description=long_tail_geolock,
                is_remote=True,
                region="global",
            ),
            "remote",
        )
        is False
    )

    india_auth_tail = ("About the team. " * 100) + "\nRequires work authorization in India."
    assert (
        is_geo_eligible(
            make_raw_job(
                location="Remote",
                description=india_auth_tail,
                is_remote=True,
                region="global",
            ),
            "remote",
        )
        is False
    )


def test_open_bot_rules_keep_and_badge_all_levels_salaries_and_contracts():
    ux_role = make_role("ui-ux-design")
    ba_role = make_role("business-analyst")

    low_salary_ux = make_raw_job(
        job_id="low-sal",
        company="Studio Satu",
        title="Product Designer",
        description="Gaji Rp 6.000.000. Requirements:\n- Figma",
        employment_type="Full-time",
    )
    pkwt_ux = make_raw_job(
        job_id="pkwt",
        company="Studio Dua",
        title="UI/UX Designer (PKWT)",
        url="https://example.com/pkwt",
        description="Kontrak PKWT 12 bulan. Gaji Rp 8.500.000,-. Requirements:\n- 1-3 years experience",
        employment_type="PKWT",
    )
    intern_ux = make_raw_job(
        job_id="intern-ux",
        company="Studio Tiga",
        title="UI/UX Design Intern",
        url="https://example.com/intern",
        description="Program magang 6 bulan. Serving 10 juta users.",
        employment_type="Internship",
    )
    freelance_ux = make_raw_job(
        job_id="freelance-ux",
        company="Studio Empat",
        title="Freelance UX Designer",
        url="https://example.com/freelance",
        location="Remote - Worldwide",
        description="Project-based freelance designer.",
        employment_type="",
        is_remote=True,
    )

    ux_enriched, _ = enrich_and_select_for_role(
        [low_salary_ux, pkwt_ux, intern_ux, freelance_ux],
        ux_role,
        seen_hashes=set(),
        today=TODAY,
    )
    assert len(ux_enriched) == 4
    by_title = {j.title: j for j in ux_enriched}

    assert by_title["Product Designer"].estimated_monthly_idr == 6_000_000
    assert "6" in by_title["Product Designer"].salary_display
    assert by_title["Product Designer"].employment_type == "full_time"

    assert by_title["UI/UX Designer (PKWT)"].employment_type == "contract"
    assert by_title["UI/UX Designer (PKWT)"].estimated_monthly_idr == 8_500_000
    assert by_title["UI/UX Designer (PKWT)"].exp_min_years == 1
    assert by_title["UI/UX Designer (PKWT)"].exp_max_years == 3
    assert by_title["UI/UX Designer (PKWT)"].exp_label == "1-3 thn"

    assert by_title["UI/UX Design Intern"].employment_type == "internship"
    assert by_title["UI/UX Design Intern"].seniority == "intern"
    assert by_title["UI/UX Design Intern"].estimated_monthly_idr is None
    assert by_title["UI/UX Design Intern"].salary_display == "Undisclosed"

    assert by_title["Freelance UX Designer"].employment_type == "freelance"
    assert by_title["Freelance UX Designer"].work_mode == "remote"

    senior_ba = make_raw_job(
        job_id="sr-ba",
        company="Bank Alpha",
        title="Senior Business Analyst",
        url="https://example.com/sr-ba",
        description="Requirements:\n- 5+ tahun pengalaman analisis bisnis",
    )
    system_analyst = make_raw_job(
        job_id="sys-a",
        company="Bank Beta",
        title="System Analyst",
        url="https://example.com/sys-a",
    )
    biz_sys_analyst = make_raw_job(
        job_id="bsa",
        company="Bank Gamma",
        title="Business Systems Analyst",
        url="https://example.com/bsa",
    )
    sw_eng_design_sys = make_raw_job(
        job_id="swe-ds",
        company="Bank Delta",
        title="Software Engineer - Design Systems",
        url="https://example.com/swe-ds",
    )
    ux_with_swe, _ = enrich_and_select_for_role([sw_eng_design_sys], ux_role, seen_hashes=set(), today=TODAY)
    assert ux_with_swe == []

    ba_enriched, _ = enrich_and_select_for_role(
        [senior_ba, system_analyst, biz_sys_analyst],
        ba_role,
        seen_hashes=set(),
        today=TODAY,
    )
    ba_by_title = {j.title: j for j in ba_enriched}
    assert set(ba_by_title.keys()) == {"Senior Business Analyst", "Business Systems Analyst"}
    assert ba_by_title["Senior Business Analyst"].seniority == "senior"
    assert ba_by_title["Senior Business Analyst"].exp_min_years == 5
    assert ba_by_title["Senior Business Analyst"].exp_max_years is None
    assert ba_by_title["Senior Business Analyst"].exp_label == "5+ thn"


def test_experience_extraction_cases():
    assert extract_experience("Fresh graduate 0-1 thn experience in UI/UX") == (0, 1, "0-1 thn")
    assert extract_experience("Must have 1-3 years of product design experience") == (1, 3, "1-3 thn")
    assert extract_experience("Minimal 3+ tahun di bidang Business Analyst") == (3, None, "3+ thn")
    assert extract_experience("Minimum 4 years in analytics") == (4, None, "4+ thn")
    assert extract_experience("Founded 10 years ago. Minimal usia 22 tahun. Figma skills.") == (
        None,
        None,
        "Tidak dicantumkan",
    )


def test_requirements_excerpt_section_slicing_and_cap():
    jd = (
        "About Us\n"
        "We are a fast-growing fintech company across Indonesia.\n\n"
        "Requirements:\n"
        "- 2+ years in Product Design\n"
        "- Strong Figma and Design System expertise\n"
        "- Portfolio of shipped B2B products\n\n"
        "Benefits:\n"
        "- Health insurance and wellness stipend\n"
        "- Flexible annual leave\n"
    )
    excerpt = extract_requirements_excerpt(jd)
    assert "About Us" not in excerpt
    assert "Health insurance" not in excerpt
    assert "Strong Figma and Design System expertise" in excerpt
    assert len(excerpt) <= 1500

    huge_reqs = "Requirements:\n" + "\n".join(f"- Requirement skill item number {i} with detailed context" for i in range(80))
    capped = extract_requirements_excerpt(huge_reqs)
    assert len(capped) <= 1500
    assert capped.endswith("...")

    flat_jd = (
        "About Us We build payment rails. Qualifications: 1-3 years UX research and Figma. "
        "Benefits: Health insurance and remote stipend."
    )
    flat_excerpt = extract_requirements_excerpt(flat_jd)
    assert "About Us" not in flat_excerpt
    assert "Health insurance" not in flat_excerpt
    assert "Qualifications: 1-3 years UX research and Figma." in flat_excerpt


def test_no_stealth_fetcher_anywhere_in_scraper_src_or_requirements():
    scraper_dir = CONFIG_DIR.parent
    checked_files = [scraper_dir / "requirements.txt", *sorted((scraper_dir / "src").rglob("*.py"))]
    for path in checked_files:
        text = path.read_text(encoding="utf-8")
        assert "StealthyFetcher" not in text
        assert "StealthySession" not in text


def test_staleness_cutoff_30_days():
    ux_role = make_role("ui-ux-design")
    stale_31 = make_raw_job(
        job_id="stale",
        title="Product Designer",
        url="https://example.com/stale",
        date_posted="2026-11-02",  # 31 days before 2026-12-03
    )
    boundary_30 = make_raw_job(
        job_id="boundary",
        title="UI Designer",
        url="https://example.com/boundary",
        date_posted="2026-11-03",  # exactly 30 days before 2026-12-03
    )
    undated = make_raw_job(
        job_id="undated",
        title="UX Designer",
        url="https://example.com/undated",
        date_posted="",
    )

    selected, _ = enrich_and_select_for_role(
        [stale_31, boundary_30, undated],
        ux_role,
        seen_hashes=set(),
        today=TODAY,
    )
    assert {j.title for j in selected} == {"UI Designer", "UX Designer"}
    by_title = {j.title: j for j in selected}
    assert by_title["UI Designer"].date_posted == "2026-11-03"
    assert by_title["UX Designer"].date_posted is None


def test_quota_cap_company_limit_ingest_schema_and_funnel_counters():
    ux_role = make_role("ui-ux-design")

    # 22 distinct-company jobs + 3 extra jobs from MegaCorp (total 4 from MegaCorp -> max 2 kept)
    raw_jobs: list[RawJob] = []
    for i in range(1, 23):
        raw_jobs.append(
            make_raw_job(
                job_id=f"co-{i}",
                source="greenhouse:xendit" if i <= 10 else "kalibrr",
                company=f"Company {i}",
                title=f"Product Designer {i}",
                url=f"https://example.com/jobs/{i}",
                date_posted=f"2026-12-{1 + (i % 3):02d}",
                description=f"Requirements:\n- {i % 4 + 1} years Figma" + (" Gaji Rp 12 jt" if i % 2 == 0 else ""),
            )
        )
    for k in range(1, 5):
        raw_jobs.append(
            make_raw_job(
                job_id=f"mega-{k}",
                source="kalibrr",
                company="MegaCorp",
                title=f"UX Designer Mega {k}",
                url=f"https://example.com/mega/{k}",
                date_posted="2026-12-03",
                description="Requirements:\n- 2-3 years\n- Salary Rp 18 jt",
            )
        )

    # Pre-existing seen job matched via URL & another via fingerprint
    seen_hashes = {
        make_url_seen_hash(normalize_url("https://example.com/jobs/1"), "ui-ux-design"),
        make_fp_seen_hash(make_fingerprint("Company 2", "Product Designer 2"), "ui-ux-design"),
    }

    # Source with all matched jobs already seen (newly_added == 0) + blocked Tier 2 source
    raw_jobs.append(
        make_raw_job(
            job_id="seen-board-1",
            source="idnremote",
            company="Company 2",
            title="Product Designer 2",
            url="https://idnremote.com/jobs/seen-2",
            date_posted="2026-12-03",
        )
    )

    source_stats = [
        {"source_name": "greenhouse:xendit", "tier": 1, "status": "ok", "count": 10, "needs_local_catchup": False, "error": None},
        {"source_name": "kalibrr", "tier": 1, "status": "ok", "count": 16, "needs_local_catchup": False, "error": None},
        {"source_name": "idnremote", "tier": 1, "status": "ok", "count": 1, "needs_local_catchup": False, "error": None},
        {"source_name": "jobspy:linkedin", "tier": 2, "status": "blocked", "count": 0, "needs_local_catchup": True, "error": "429 Too Many Requests"},
    ]

    selected, logs = enrich_and_select_for_role(
        raw_jobs,
        ux_role,
        seen_hashes=seen_hashes,
        today=TODAY,
        cap=20,
        max_per_company=2,
        source_stats=source_stats,
    )

    assert len(selected) == 20
    assert sum(1 for j in selected if j.company == "MegaCorp") == 2
    # Prioritized newest date_posted (2026-12-03) first
    assert selected[0].date_posted == "2026-12-03"
    # Overflow jobs are NOT in selected & seen_hashes was NOT mutated
    assert len(seen_hashes) == 2

    # Verify ingest dict matches Worker schema
    payload = selected[0].to_ingest_dict()
    assert set(payload.keys()) == {
        "id",
        "role_slug",
        "source",
        "company",
        "title",
        "location",
        "work_mode",
        "employment_type",
        "seniority",
        "exp_min_years",
        "exp_max_years",
        "exp_label",
        "estimated_monthly_idr",
        "salary_display",
        "requirements_excerpt",
        "apply_url",
        "normalized_url",
        "fingerprint",
        "date_posted",
    }
    assert ":" not in payload["id"] and len(payload["id"]) <= 64

    # Verify funnel counters including newly_added == 0 and blocked Tier 2
    assert logs["greenhouse:xendit"].raw_fetched == 10
    assert logs["greenhouse:xendit"].dedup_skipped == 2
    assert logs["idnremote"].to_ingest_dict() == {
        "role_slug": "ui-ux-design",
        "source_name": "idnremote",
        "tier": 1,
        "status": "ok",
        "raw_fetched": 1,
        "matched_role": 1,
        "dedup_skipped": 1,
        "newly_added": 0,
        "needs_local_catchup": 0,
        "error_summary": None,
    }
    assert logs["jobspy:linkedin"].to_ingest_dict() == {
        "role_slug": "ui-ux-design",
        "source_name": "jobspy:linkedin",
        "tier": 2,
        "status": "blocked",
        "raw_fetched": 0,
        "matched_role": 0,
        "dedup_skipped": 0,
        "newly_added": 0,
        "needs_local_catchup": 1,
        "error_summary": "429 Too Many Requests",
    }
    assert sum(log.newly_added for log in logs.values()) == 20


def test_fx_salary_and_intra_batch_dedup_priority():
    ux_role = make_role("ui-ux-design")
    fx_job = make_raw_job(
        job_id="fx-1",
        source="himalayas",
        company="RemoteCo",
        title="Product Designer",
        location="Remote - Worldwide",
        description="Compensation: $60k - $80k / year. Requirements:\n- 3-5 years",
        is_remote=True,
    )
    funding_job = make_raw_job(
        job_id="fund-1",
        source="kalibrr",
        company="SeedCo",
        title="Product Designer",
        url="https://example.com/seedco",
        description="Backed by $500k funding. Requirements:\n- Figma",
    )
    # Intra-batch duplicate: same company & title across two sources, richer one should win
    dup_sparse = make_raw_job(
        job_id="dup-sparse",
        source="kalibrr",
        company="DupCo",
        title="UI/UX Designer",
        url="https://kalibrr.com/jobs/dup-1",
        description="UI/UX Designer needed.",
        employment_type="",
        date_posted="2026-12-01",
    )
    dup_rich = make_raw_job(
        job_id="dup-rich",
        source="greenhouse:xendit",
        company="DupCo",
        title="UI/UX Designer",
        url="https://boards.greenhouse.io/dupco/jobs/1",
        description="Gaji Rp 15 jt / bulan. Requirements:\n- 2-4 years experience in Figma and design systems",
        employment_type="Full-time",
        date_posted="2026-12-03",
    )

    selected, logs = enrich_and_select_for_role(
        [fx_job, funding_job, dup_sparse, dup_rich],
        ux_role,
        seen_hashes=set(),
        today=TODAY,
    )
    by_company = {j.company: j for j in selected}
    assert set(by_company.keys()) == {"RemoteCo", "SeedCo", "DupCo"}
    assert by_company["RemoteCo"].estimated_monthly_idr == round(80_000 / 12 * 15_500)
    assert "USD 80,000/yr" in by_company["RemoteCo"].salary_display
    assert by_company["SeedCo"].estimated_monthly_idr is None
    assert by_company["SeedCo"].salary_display == "Undisclosed"
    assert by_company["DupCo"].source == "greenhouse:xendit"
    assert logs["kalibrr"].dedup_skipped == 1
    assert logs["greenhouse:xendit"].newly_added == 1


def test_salary_word_boundaries_and_hourly_fx_rates():
    for false_sal_desc in (
        "Empowering entrepreneur 2025 initiatives in fintech.",
        "Prevent fraud 1500 transactions per second.",
        "Modernizing ERP 1000000 scale workflows.",
    ):
        est_idr, sal_disp = parse_salary(make_raw_job(description=false_sal_desc))
        assert est_idr is None
        assert sal_disp == "Undisclosed"

    hourly_job = make_raw_job(
        location="Remote - Worldwide",
        description="Hourly rate: $25 - $35 / hour for contract UI/UX work.",
        is_remote=True,
    )
    est_hourly, disp_hourly = parse_salary(hourly_job)
    assert est_hourly == round(35 * 160 * 15_500)
    assert disp_hourly.startswith("USD 35/hr")

    annual_idr_job = make_raw_job(description="Total kompensasi Rp 72 jt / tahun.")
    est_annual_idr, disp_annual_idr = parse_salary(annual_idr_job)
    assert est_annual_idr == 6_000_000
    assert disp_annual_idr == "Rp 6 jt/bln"


def test_fx_salary_rejects_perk_stipends_and_unintervaled_small_amounts():
    # Perk stipends / budgets / reimbursements / bonuses must NOT be parsed as salaries
    for perk_desc in (
        "Benefits include $1,500 home office setup.",
        "We offer a $2,000 annual learning budget for every team member.",
        "Annual wellness stipend of $1,200 plus flexible PTO.",
        "$5,000 relocation allowance and $3,000 sign-on bonus.",
        "Up to $500 hardware reimbursement and $300/month coworking credit.",
        "Processed $5,000 in customer invoices per day.",
    ):
        est_idr, sal_disp = parse_salary(make_raw_job(location="Remote - Worldwide", is_remote=True, description=perk_desc))
        assert est_idr is None, f"Expected None for {perk_desc!r}, got {est_idr} ({sal_disp})"
        assert sal_disp == "Undisclosed"

    # Legitimate FX salaries must continue to parse accurately (including when perks also appear in the JD)
    valid_cases = [
        ("Compensation: $120k - $150k", round(150_000 / 12 * 15_500), "USD 150,000/yr"),
        ("$90,000 - $120,000/year", round(120_000 / 12 * 15_500), "USD 120,000/yr"),
        ("Salary: $3,500/month", round(3_500 * 15_500), "USD 3,500/mo"),
        ("$25 - $35 / hour", round(35 * 160 * 15_500), "USD 35/hr"),
        ("USD 4,000/mo", round(4_000 * 15_500), "USD 4,000/mo"),
        ("Base salary: $3,500", round(3_500 * 15_500), "USD 3,500/mo"),
        (
            "Perks:\n- $1,500 home office setup\n- $2,000 annual learning budget\nCompensation: $120,000 - $150,000/year",
            round(150_000 / 12 * 15_500),
            "USD 150,000/yr",
        ),
    ]
    for desc, expected_idr, expected_prefix in valid_cases:
        est_idr, sal_disp = parse_salary(make_raw_job(location="Remote - Worldwide", is_remote=True, description=desc))
        assert est_idr == expected_idr, f"Failed for {desc!r}: got {est_idr} ({sal_disp})"
        assert sal_disp.startswith(expected_prefix), f"Failed display for {desc!r}: got {sal_disp}"


def test_assign_roles_assigns_single_most_specific_role_with_deterministic_ties():
    roles_data = yaml.safe_load((CONFIG_DIR / "roles.yaml").read_text(encoding="utf-8"))["roles"]
    roles = [make_role(entry["slug"]) for entry in roles_data]

    samples = [
        ("job-fs", "Full Stack Web Developer", "full-stack"),
        ("job-android", "Senior Android Mobile Developer", "android-engineer"),
        ("job-ios", "Mobile Developer (iOS)", "mobile-engineer"),
        ("job-devops", "DevOps / Site Reliability Engineer", "devops"),
        ("job-fe", "Frontend Software Engineer", "front-end"),
        ("job-be", "Backend Software Engineer", "back-end"),
        ("job-web", "WordPress Web Developer", "web-dev"),
        ("job-prog", "Software Engineer", "programmer"),
        ("job-tie-sort", "Frontend & Backend Developer", "front-end"),
        ("job-none", "Senior Accountant", None),
    ]
    raw_jobs = [
        make_raw_job(job_id=jid, title=title, url=f"https://example.com/{jid}")
        for jid, title, _ in samples
    ]

    assigned = assign_roles(raw_jobs, roles)

    found_roles: dict[str, list[str]] = {jid: [] for jid, _, _ in samples}
    for role_slug, bucket in assigned.items():
        for job in bucket:
            found_roles[job.job_id].append(role_slug)

    for jid, title, expected_role in samples:
        if expected_role is None:
            assert found_roles[jid] == [], f"{title} should not match any role, got {found_roles[jid]}"
        else:
            assert found_roles[jid] == [expected_role], f"{title}: expected [{expected_role}], got {found_roles[jid]}"

    # Equal (priority, sort_order) tie-break falls back to smallest slug lexicographically
    role_b = RoleConfig(slug="zeta-role", display_name="Zeta", keywords=["special dev"], sort_order=5, priority=50)
    role_a = RoleConfig(slug="alpha-role", display_name="Alpha", keywords=["special dev"], sort_order=5, priority=50)
    tie_job = make_raw_job(job_id="tie-1", title="Special Dev", url="https://example.com/tie")
    tie_assigned = assign_roles([tie_job], [role_b, role_a])
    assert [j.job_id for j in tie_assigned["alpha-role"]] == ["tie-1"]
    assert tie_assigned["zeta-role"] == []

    # enrich_and_select_for_role preserves total raw_fetched when given raw_counts_by_source
    fe_role = make_role("front-end")
    selected, logs = enrich_and_select_for_role(
        assigned["front-end"],
        fe_role,
        seen_hashes=set(),
        today=TODAY,
        raw_counts_by_source={"greenhouse:xendit": len(raw_jobs)},
    )
    assert len(selected) == len(assigned["front-end"])
    assert logs["greenhouse:xendit"].raw_fetched == len(raw_jobs)
    assert logs["greenhouse:xendit"].matched_role == len(assigned["front-end"])
