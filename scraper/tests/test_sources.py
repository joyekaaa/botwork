import ast
from datetime import datetime, timezone
import io
from pathlib import Path
import zipfile

import httpx
import pandas as pd
import pytest

from src.enricher import enrich_and_select_for_role
from src.models import RawJob, RoleConfig

SCRAPER_DIR = Path(__file__).resolve().parent.parent
TODAY_UTC = datetime(2026, 12, 3, 2, 0, 0, tzinfo=timezone.utc)


def make_roles() -> list[RoleConfig]:
    return [
        RoleConfig(
            slug="ui-ux-design",
            display_name="UI/UX & Product Design",
            keywords=["ui/ux designer", "product designer", "ux designer", "ui designer", "ui/ux"],
            exclude_keywords=["software engineer"],
            queries=["UI/UX Designer", "Product Designer"],
            sort_order=1,
        ),
        RoleConfig(
            slug="business-analyst",
            display_name="Business Analyst",
            keywords=["business analyst", "product analyst"],
            exclude_keywords=["system analyst"],
            queries=["Business Analyst"],
            sort_order=2,
        ),
    ]


def _build_minimal_xlsx_bytes(
    shared_strings: list[str],
    rows_xml: str,
    hyperlinks_xml: str,
    rels_xml: str,
) -> bytes:
    ss_items = "".join(f"<si><t>{s}</t></si>" for s in shared_strings)
    shared_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
        f"{ss_items}</sst>"
    )
    sheet_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" '
        'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
        f"<sheetData>{rows_xml}</sheetData>"
        f"{hyperlinks_xml}"
        "</worksheet>"
    )
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("xl/sharedStrings.xml", shared_xml)
        zf.writestr("xl/worksheets/sheet1.xml", sheet_xml)
        zf.writestr("xl/worksheets/_rels/sheet1.xml.rels", rels_xml)
    return buf.getvalue()


def test_static_no_stealthy_fetcher_or_session_in_scraper_src():
    src_files = sorted((SCRAPER_DIR / "src").rglob("*.py"))
    assert any(p.parts[-2:] == ("sources", "ats.py") for p in src_files)
    assert any(p.parts[-2:] == ("sources", "boards.py") for p in src_files)
    assert any(p.parts[-2:] == ("sources", "tier2.py") for p in src_files)

    forbidden = {"StealthyFetcher", "StealthySession"}
    for py_path in src_files:
        text = py_path.read_text(encoding="utf-8")
        for token in forbidden:
            assert token not in text, f"{token} must never appear in {py_path}"
        tree = ast.parse(text, filename=str(py_path))
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                for alias in node.names:
                    assert alias.name not in forbidden
            elif isinstance(node, ast.ImportFrom):
                for alias in node.names:
                    assert alias.name not in forbidden
            elif isinstance(node, ast.Name):
                assert node.id not in forbidden
            elif isinstance(node, ast.Attribute):
                assert node.attr not in forbidden


def test_tier1_ats_adapters_and_jsonld_use_httpx_and_scrapling_selector(monkeypatch):
    from scrapling.parser import Selector as RealSelector
    from src.sources import run_sources
    import src.sources.ats as ats_mod

    selector_calls: list[str] = []

    def tracked_selector(html_text: str, *args, **kwargs):
        selector_calls.append(html_text[:40])
        return RealSelector(html_text, *args, **kwargs)

    monkeypatch.setattr(ats_mod, "Selector", tracked_selector)

    jsonld_html = """
    <html><head>
      <script type="application/ld+json">
      {
        "@context": "https://schema.org",
        "@graph": [
          {
            "@type": "JobPosting",
            "title": "UI/UX Designer",
            "url": "https://corp.id/jobs/uiux-1",
            "description": "<p>Figma and Design System</p>",
            "datePosted": "2026-12-01",
            "employmentType": "FULL_TIME",
            "jobLocationType": "TELECOMMUTE",
            "hiringOrganization": {"@type": "Organization", "name": "Corp ID"},
            "baseSalary": {
              "@type": "MonetaryAmount",
              "currency": "IDR",
              "value": {"@type": "QuantitativeValue", "minValue": 12000000, "maxValue": 18000000, "unitText": "MONTH"}
            }
          }
        ]
      }
      </script>
    </head><body></body></html>
    """

    def handler(request: httpx.Request) -> httpx.Response:
        url = str(request.url)
        if "boards-api.greenhouse.io/v1/boards/xendit/jobs" in url:
            return httpx.Response(200, json={
                "jobs": [{
                    "id": 101,
                    "title": "Product Designer",
                    "absolute_url": "https://boards.greenhouse.io/xendit/jobs/101",
                    "location": {"name": "Jakarta, Indonesia"},
                    "content": "<p>Design fintech flows in Figma</p>",
                    "updated_at": "2026-12-02T09:00:00Z",
                }]
            })
        if "api.lever.co/v0/postings/ninjavan" in url:
            return httpx.Response(200, json=[{
                "id": "lev-1",
                "text": "UI/UX Designer",
                "hostedUrl": "https://jobs.lever.co/ninjavan/lev-1",
                "categories": {"location": "Jakarta, Indonesia", "commitment": "Full-time"},
                "descriptionPlain": "Design logistics tools.",
                "createdAt": 1764633600000,
            }])
        if "api.ashbyhq.com/posting-api/job-board/linear" in url:
            return httpx.Response(200, json={
                "jobs": [{
                    "id": "ash-1",
                    "title": "Product Designer",
                    "jobUrl": "https://jobs.ashbyhq.com/linear/ash-1",
                    "location": "Remote",
                    "isRemote": True,
                    "employmentType": "FullTime",
                    "descriptionPlain": "Craft interfaces.",
                    "publishedAt": "2026-12-01T00:00:00Z",
                }]
            })
        if "api.smartrecruiters.com/v1/companies/Grab/postings/sr-1" in url:
            return httpx.Response(200, json={
                "jobAd": {"sections": {"jobDescription": {"text": "<p>Lead UX research at Grab Indonesia</p>"}}}
            })
        if "api.smartrecruiters.com/v1/companies/Grab/postings" in url:
            return httpx.Response(200, json={
                "totalFound": 1,
                "content": [{
                    "id": "sr-1",
                    "name": "Product Designer",
                    "location": {"fullLocation": "Jakarta, Indonesia", "remote": False, "hybrid": True},
                    "typeOfEmployment": {"label": "Full-time"},
                    "releasedDate": "2026-12-01T06:00:00Z",
                    "ref": "https://api.smartrecruiters.com/v1/companies/Grab/postings/sr-1",
                }]
            })
        if "apply.workable.com/api/v1/widget/accounts/amartha" in url:
            return httpx.Response(200, json={
                "jobs": [{
                    "shortcode": "AM-1",
                    "title": "Business Analyst",
                    "url": "https://apply.workable.com/amartha/j/AM-1",
                    "city": "Jakarta",
                    "country": "Indonesia",
                    "telecommuting": False,
                    "employment_type": "Full-time",
                    "published_on": "2026-12-01",
                }]
            })
        if "pwc.wd3.myworkdayjobs.com/wday/cxs/pwc/Global_Experienced_Careers/jobs" in url:
            return httpx.Response(200, json={
                "total": 1,
                "jobPostings": [{
                    "title": "Business Analyst",
                    "externalPath": "/job/Jakarta/BA_R-1",
                    "locationsText": "Jakarta, Indonesia",
                    "postedOn": "Posted Today",
                }]
            })
        if "acme.wd5.myworkdayjobs.com/wday/cxs/acme/Careers/jobs" in url:
            return httpx.Response(200, json={
                "total": 1,
                "jobPostings": [{
                    "title": "UX Designer",
                    "externalPath": "/job/Remote/UX_R-2",
                    "locationsText": "Remote",
                    "postedOn": "Posted Today",
                }]
            })
        if "corp.id/careers" in url:
            return httpx.Response(200, text=jsonld_html)
        return httpx.Response(404)

    sources = [
        {"adapter": "greenhouse", "slug_or_key": "xendit", "tier": 1, "is_active": 1, "config": {"board_token": "xendit", "company": "Xendit", "region": "indonesia"}},
        {"adapter": "lever", "slug_or_key": "ninjavan", "tier": 1, "is_active": 1, "config": {"slug": "ninjavan", "company": "Ninja Van", "region": "indonesia"}},
        {"adapter": "ashby", "slug_or_key": "linear", "tier": 1, "is_active": 1, "config": {"slug": "linear", "company": "Linear"}},
        {"adapter": "smartrecruiters", "slug_or_key": "Grab", "tier": 1, "is_active": 1, "config": {"company_identifier": "Grab", "company": "Grab", "country": "id", "region": "indonesia"}},
        {"adapter": "workable", "slug_or_key": "amartha", "tier": 1, "is_active": 1, "config": {"slug": "amartha", "company": "Amartha", "region": "indonesia"}},
        {
            "adapter": "workday",
            "slug_or_key": "pwc/Global_Experienced_Careers",
            "tier": 1,
            "is_active": 1,
            "config": {
                "company": "PwC Indonesia",
                "url": "https://pwc.wd3.myworkdayjobs.com/wday/cxs/pwc/Global_Experienced_Careers/jobs",
                "base_url": "https://pwc.wd3.myworkdayjobs.com/en-US/Global_Experienced_Careers",
                "search_text": "Indonesia",
                "region": "indonesia",
                "delay_sec": 0,
            },
        },
        {
            "adapter": "workday",
            "slug_or_key": "acme/Careers",
            "tier": 1,
            "is_active": 1,
            "config": {"host": "acme.wd5.myworkdayjobs.com", "base_path": "/en-US/Careers"},
        },
        {"adapter": "jsonld", "slug_or_key": "corp.id/careers", "tier": 1, "is_active": 1, "config": {"url": "https://corp.id/careers", "company": "Corp ID"}},
    ]

    with httpx.Client(transport=httpx.MockTransport(handler)) as client:
        jobs, stats = run_sources(sources, make_roles(), client=client, now_utc=TODAY_UTC)

    assert len(jobs) == 8
    assert len(selector_calls) == 1
    by_source = {j.source: j for j in jobs}
    assert set(by_source.keys()) == {
        "greenhouse:xendit",
        "lever:ninjavan",
        "ashby:linear",
        "smartrecruiters:Grab",
        "workable:amartha",
        "workday:pwc/Global_Experienced_Careers",
        "workday:acme/Careers",
        "jsonld:corp.id/careers",
    }
    assert by_source["smartrecruiters:Grab"].description == "Lead UX research at Grab Indonesia"
    assert "hybrid" in by_source["smartrecruiters:Grab"].employment_type.lower()
    assert by_source["workday:pwc/Global_Experienced_Careers"].url == "https://pwc.wd3.myworkdayjobs.com/en-US/Global_Experienced_Careers/job/Jakarta/BA_R-1"
    assert by_source["workday:acme/Careers"].url == "https://acme.wd5.myworkdayjobs.com/en-US/Careers/job/Remote/UX_R-2"
    assert by_source["jsonld:corp.id/careers"].salary_min == 12000000
    assert by_source["jsonld:corp.id/careers"].salary_interval == "monthly"
    assert by_source["jsonld:corp.id/careers"].is_remote is True

    for stat in stats:
        assert stat["tier"] == 1
        assert stat["status"] == "ok"
        assert stat["count"] == 1
        assert stat["needs_local_catchup"] is False
        assert stat["error"] == ""


def test_halodesigners_and_remotejobify_include_internships_and_use_scrapling_selector(monkeypatch):
    from scrapling.parser import Selector as RealSelector
    from src.sources import run_sources
    import src.sources.boards as boards_mod

    selector_calls: list[str] = []

    def tracked_selector(html_text: str, *args, **kwargs):
        selector_calls.append(html_text[:40])
        return RealSelector(html_text, *args, **kwargs)

    monkeypatch.setattr(boards_mod, "Selector", tracked_selector)

    hd_list = """
    <html><body>
      <a href="/new-jobs/edot-ui-ux">
        <div>UI/UX Designer</div><div>Featured</div><div>eDOT</div><div>December 1, 2026</div>
        <div>Full-time</div><div>·</div><div>Remote</div><div>·</div><div>Remote (Indonesia)</div>
      </a>
      <a href="/new-jobs/bca-digital-ux-ui-intern">
        <div>UX/UI Designer Internship</div><div>BCA Digital</div><div>December 2, 2026</div>
        <div>Internship</div><div>·</div><div>Onsite</div><div>·</div><div>Jakarta</div>
      </a>
    </body></html>
    """
    hd_det_regular = """
    <html><body><main>
      <h1>UI/UX Designer</h1>
      <a href="https://apply.edot.id/uiux">Apply</a>
      <p>Requirements: 2+ years Figma and design systems.</p>
    </main></body></html>
    """
    hd_det_intern = """
    <html><body><main>
      <h1>UX/UI Designer Internship</h1>
      <a href="https://careers.bcadigital.co.id/intern">Apply</a>
      <p>Requirements: Final year student or fresh grad with Figma portfolio.</p>
    </main></body></html>
    """

    rj_list = """
    <html><body><ul>
      <li>
        <span>Indonesia</span>
        <a href="/jobs/e6d30d0e-531b-46b4-ad0b-503a47fe11ee/">UI/UX Design Intern</a>
        <a href="/companies/studio-indo/">Studio Indo</a>
        <span>Design</span><span>Internship</span><span>“Indonesia, Remote”</span><span>Posted 02 Dec</span>
        <a href="https://studioindo.id/apply/intern">Apply on Studio Indo</a>
      </li>
      <li>
        <span>Open worldwide</span>
        <a href="/jobs/b9affab6-dabd-47f8-91a7-2b6437299d9a/">Product Designer</a>
        <a href="/companies/global-co/">Global Co</a>
        <span>Design</span><span>Full-time</span><span>“Global, Remote”</span><span>Posted 01 Dec</span>
        <a href="https://global.co/apply/pd">Apply on Global Co</a>
      </li>
    </ul></body></html>
    """
    rj_det_intern = "<html><body><main><nav>Menu</nav><p>Internship requirements: Figma prototyping and wireframing.</p><footer>Foot</footer></body></html>"
    rj_det_pd = "<html><body><main><p>Product design systems role.</p></main></body></html>"

    def handler(request: httpx.Request) -> httpx.Response:
        url = str(request.url)
        if url == "https://www.halodesigners.com/job":
            return httpx.Response(200, text=hd_list)
        if url.endswith("/new-jobs/edot-ui-ux"):
            return httpx.Response(200, text=hd_det_regular)
        if url.endswith("/new-jobs/bca-digital-ux-ui-intern"):
            return httpx.Response(200, text=hd_det_intern)
        if url == "https://remotejobify.app/remote-jobs/indonesia/design/":
            return httpx.Response(200, text=rj_list)
        if url.endswith("/e6d30d0e-531b-46b4-ad0b-503a47fe11ee/"):
            return httpx.Response(200, text=rj_det_intern)
        if url.endswith("/b9affab6-dabd-47f8-91a7-2b6437299d9a/"):
            return httpx.Response(200, text=rj_det_pd)
        return httpx.Response(404)

    sources = [
        {"adapter": "halodesigners", "slug_or_key": "default", "tier": 1, "is_active": 1, "config": {"url": "https://www.halodesigners.com/job", "max_detail_fetches": 10}},
        {"adapter": "remotejobify", "slug_or_key": "indonesia", "tier": 1, "is_active": 1, "config": {"category_urls": ["https://remotejobify.app/remote-jobs/indonesia/design/"], "max_detail_fetches": 10}},
    ]

    with httpx.Client(transport=httpx.MockTransport(handler)) as client:
        jobs, stats = run_sources(sources, make_roles(), client=client, now_utc=TODAY_UTC)

    assert len(jobs) == 4
    # Both list pages + all 4 detail pages (including both internships!) parsed via Scrapling Selector
    assert len(selector_calls) == 6

    hd_jobs = {j.title: j for j in jobs if j.source == "halodesigners"}
    assert "UX/UI Designer Internship" in hd_jobs
    assert hd_jobs["UX/UI Designer Internship"].url == "https://careers.bcadigital.co.id/intern"
    assert "fresh grad with figma portfolio" in hd_jobs["UX/UI Designer Internship"].description.lower()

    rj_jobs = {j.title: j for j in jobs if j.source == "remotejobify"}
    assert "UI/UX Design Intern" in rj_jobs
    assert rj_jobs["UI/UX Design Intern"].url == "https://studioindo.id/apply/intern"
    assert "figma prototyping" in rj_jobs["UI/UX Design Intern"].description.lower()
    assert "Menu" not in rj_jobs["UI/UX Design Intern"].description
    assert all(s["status"] == "ok" and s["count"] == 2 for s in stats)


def test_boards_kalibrr_himalayas_compact_date_hiringcafe_and_remote_apis():
    from src.sources import run_sources

    mcp_md = (
        "### [Business Analyst](https://hiring.cafe/job/ba-1?utm_source=mcp&ref=x)\n"
        "**Golden Agri**\n"
        "- **Location:** Jakarta, Indonesia\n"
        "- **Workplace:** Hybrid\n"
        "- **Employment type:** Full-time\n"
        "- **Posted:** 2026-12-01\n"
        "- **Job ID:** hc1\n\n"
        "PRD, BRD, and SQL.\n"
    )

    def handler(request: httpx.Request) -> httpx.Response:
        url = str(request.url)
        if "kalibrr.com" in url:
            return httpx.Response(200, json={
                "jobs": [{
                    "id": 777,
                    "name": "UI/UX Designer",
                    "slug": "ui-ux-designer",
                    "company_name": "OttoDigital",
                    "company_info": {"code": "ottodigital"},
                    "description": "<p>Figma</p>",
                    "qualifications": "<p>2 years</p>",
                    "base_salary": 10000000,
                    "maximum_salary": 15000000,
                    "salary_currency": "IDR",
                    "salary_interval": "monthly",
                    "tenure": "Full time",
                    "is_work_from_home": False,
                    "is_hybrid": True,
                    "google_location": {"address_components": {"city": "Jakarta", "country": "Indonesia"}},
                    "activation_date": "2026-12-01T10:00:00Z",
                }]
            })
        if "himalayas.app/jobs/api/search" in url:
            return httpx.Response(200, json={
                "jobs": [
                    {
                        "guid": "him-compact",
                        "title": "Product Designer",
                        "companyName": "CompactDateCo",
                        "description": "<p>Compact pubDate check</p>",
                        "employmentType": "Full Time",
                        "locationRestrictions": ["Indonesia"],
                        "pubDate": "20261201",
                        "applicationLink": "https://compact.example/jobs/1",
                    },
                    {
                        "guid": "him-ms",
                        "title": "UX Designer",
                        "companyName": "EpochMsCo",
                        "description": "<p>Epoch ms pubDate</p>",
                        "employmentType": ["Full Time"],
                        "locationRestrictions": [],
                        "minSalary": 80000,
                        "maxSalary": 100000,
                        "currency": "USD",
                        "salaryPeriod": "yearly",
                        "pubDate": 1764547200000,
                        "applicationLink": "https://epoch.example/jobs/2",
                    },
                ]
            })
        if "hiring.cafe/api/mcp" in url:
            return httpx.Response(200, json={"jsonrpc": "2.0", "id": 1, "result": {"content": [{"type": "text", "text": mcp_md}]}})
        if "remotive.com" in url:
            return httpx.Response(200, json={"jobs": [{
                "id": 91, "title": "Product Designer", "company_name": "RemoteCo",
                "candidate_required_location": "Worldwide", "url": "https://remotive.com/91",
                "description": "<p>Remote product design</p>", "job_type": "full_time",
                "publication_date": "2026-12-01",
            }]})
        if "remoteok.com" in url:
            return httpx.Response(200, json=[
                {"legal": "notice"},
                {"id": "rok-2", "position": "UX Designer", "company": "GlobalTech",
                 "location": "Remote", "url": "https://remoteok.com/2",
                 "description": "UX research", "salary_min": 60000, "salary_max": 80000, "date": "2026-12-01"},
            ])
        if "jobicy.com" in url:
            return httpx.Response(200, json={"jobs": [{
                "id": 55, "jobTitle": "Business Analyst", "companyName": "JobicyCo",
                "jobGeo": "APAC", "url": "https://jobicy.com/55",
                "jobDescription": "<p>Analytics</p>", "pubDate": "2026-12-01",
                "annualSalaryMin": 50000, "annualSalaryMax": 70000, "salaryCurrency": "USD",
                "jobType": ["Full-Time"],
            }]})
        return httpx.Response(404)

    sources = [
        {"adapter": "kalibrr", "slug_or_key": "indonesia", "tier": 1, "is_active": 1, "config": {"country": "Indonesia", "limit_per_query": 25}},
        {"adapter": "himalayas", "slug_or_key": "default", "tier": 1, "is_active": 1, "config": {"limit_per_query": 20, "include_indonesia_query": True}},
        {"adapter": "hiringcafe", "slug_or_key": "default", "tier": 1, "is_active": 1, "config": {"endpoint": "https://hiring.cafe/api/mcp", "searches": [{"search": "Business Analyst", "location": "Indonesia"}]}},
        {"adapter": "remotive", "slug_or_key": "default", "tier": 1, "is_active": 1, "config": {"limit": 80}},
        {"adapter": "remoteok", "slug_or_key": "default", "tier": 1, "is_active": 1, "config": {}},
        {"adapter": "jobicy", "slug_or_key": "default", "tier": 1, "is_active": 1, "config": {"count": 50}},
    ]

    with httpx.Client(transport=httpx.MockTransport(handler)) as client:
        jobs, stats = run_sources(sources, make_roles(), client=client, now_utc=TODAY_UTC)

    by_id = {j.job_id: j for j in jobs}
    assert by_id["himalayas-him-compact"].date_posted == "2026-12-01"
    assert by_id["himalayas-him-ms"].date_posted == "2025-12-01"
    assert by_id["hc-hc1"].url == "https://hiring.cafe/job/ba-1"
    assert by_id["kalibrr-777"].source == "kalibrr"
    assert by_id["remotive-91"].source == "remotive"
    assert by_id["remoteok-rok-2"].source == "remoteok"
    assert by_id["jobicy-55"].source == "jobicy"
    assert {s["source_name"] for s in stats} == {"kalibrr", "himalayas", "hiringcafe", "remotive", "remoteok", "jobicy"}
    assert all(s["status"] == "ok" and s["needs_local_catchup"] is False for s in stats)


def test_review_focus_5_idnremote_and_gsheet_xlsx():
    from src.sources import run_sources

    idn_html = """
    <html><body><script>
      __sveltekit_1abc.data = [
        {type:"data",data:{vacancies:[
          {
            id:"vac_iso_ok",
            collectionName:"vacancies",
            title:"Product Designer",
            company_name:"Garuda Remote",
            company_location:"Indonesia",
            desc_plain:"Figma design system.",
            apply_payload:"https://garuda.example/jobs/pd-1",
            published_at:"2026-12-01 08:30:00.000Z",
            expires_at:"2026-12-25 00:00:00.000Z",
            vacancy_status:"published"
          },
          {
            id:"vac_date_ok",
            collectionName:"vacancies",
            title:"UX Designer",
            company_name:"Nusantara Labs",
            company_location:"Remote Indonesia",
            desc_plain:"UX research.",
            apply_payload:"https://nusantara.example/jobs/ux",
            published_at:new Date(1796083200000),
            expires_at:new Date(1798156800000),
            vacancy_status:"published"
          },
          {
            id:"vac_date_expired",
            collectionName:"vacancies",
            title:"Expired UX",
            company_name:"OldEpochCo",
            company_location:"Indonesia",
            desc_plain:"Old.",
            apply_payload:"https://old.example/jobs/old",
            published_at:new Date(1760486400000),
            expires_at:new Date(1761955200000),
            vacancy_status:"published"
          },
          {
            id:"vac_compact_expired",
            collectionName:"vacancies",
            title:"Compact Expired Designer",
            company_name:"CompactOldCo",
            company_location:"Indonesia",
            desc_plain:"Expired compact.",
            apply_payload:"https://compact-old.example/jobs/1",
            published_at:"20261015",
            expires_at:"20261101",
            vacancy_status:"published"
          },
          {
            id:"vac_draft",
            collectionName:"vacancies",
            title:"Draft Business Analyst",
            company_name:"DraftCorp",
            company_location:"Indonesia",
            desc_plain:"Draft.",
            apply_payload:"https://draft.example/jobs/draft",
            published_at:"2026-12-01 08:30:00.000Z",
            expires_at:"2026-12-30 00:00:00.000Z",
            vacancy_status:"draft"
          }
        ]}}
      ];
    </script></body></html>
    """

    strings = [
        "Company",                  # 0
        "Role examples",            # 1
        "Locations / eligibility",  # 2
        "Public email",             # 3
        "Careers / apply",          # 4
        "Every.io",                 # 5
        "Product Designer; Business Analyst",  # 6
        "Remote - Global",          # 7
        "jobs@every.io",            # 8
        "Apply here",               # 9
        "NoLinkCo",                 # 10
        "UI/UX Designer",           # 11
        "Jakarta, Indonesia",       # 12
        "No link yet",              # 13
        "HttpOnlyCo",               # 14
        "http://insecure.example/jobs",  # 15
    ]
    rows_xml = (
        '<row r="1">'
        '<c r="A1" t="s"><v>0</v></c><c r="C1" t="s"><v>1</v></c>'
        '<c r="D1" t="s"><v>2</v></c><c r="E1" t="s"><v>3</v></c><c r="G1" t="s"><v>4</v></c>'
        '</row>'
        '<row r="2">'
        '<c r="A2" t="s"><v>5</v></c><c r="C2" t="s"><v>6</v></c>'
        '<c r="D2" t="s"><v>7</v></c><c r="E2" t="s"><v>8</v></c><c r="G2" t="s"><v>9</v></c>'
        '</row>'
        '<row r="3">'
        '<c r="A3" t="s"><v>10</v></c><c r="C3" t="s"><v>11</v></c>'
        '<c r="D3" t="s"><v>12</v></c><c r="G3" t="s"><v>13</v></c>'
        '</row>'
        '<row r="4">'
        '<c r="A4" t="s"><v>14</v></c><c r="C4" t="s"><v>11</v></c>'
        '<c r="D4" t="s"><v>12</v></c><c r="G4" t="s"><v>15</v></c>'
        '</row>'
    )
    hyperlinks_xml = '<hyperlinks><hyperlink r:id="rId1" ref="G2"/></hyperlinks>'
    rels_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
        '<Relationship Id="rId1" '
        'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" '
        'Target="https://jobs.ashbyhq.com/every-io/" TargetMode="External"/>'
        '</Relationships>'
    )
    xlsx_bytes = _build_minimal_xlsx_bytes(strings, rows_xml, hyperlinks_xml, rels_xml)

    def handler(request: httpx.Request) -> httpx.Response:
        url = str(request.url)
        if url.startswith("https://idnremote.com"):
            return httpx.Response(200, text=idn_html)
        if "docs.google.com/spreadsheets/d/sheet-123/export" in url:
            return httpx.Response(200, content=xlsx_bytes)
        return httpx.Response(404)

    sources = [
        {"adapter": "idnremote", "slug_or_key": "default", "tier": 1, "is_active": 1, "config": {"url": "https://idnremote.com/"}},
        {"adapter": "gsheet_directory", "slug_or_key": "startup_directory", "tier": 1, "is_active": 1, "config": {"sheet_id": "sheet-123", "gid": "636614546"}},
    ]

    with httpx.Client(transport=httpx.MockTransport(handler)) as client:
        jobs, stats = run_sources(sources, make_roles(), client=client, now_utc=TODAY_UTC)

    idn_jobs = {j.job_id: j for j in jobs if j.source == "idnremote"}
    assert set(idn_jobs.keys()) == {"idnremote-vac_iso_ok", "idnremote-vac_date_ok"}
    assert idn_jobs["idnremote-vac_date_ok"].date_posted == "2026-12-01"

    gs_jobs = [j for j in jobs if j.source == "gsheet:startup_directory"]
    assert len(gs_jobs) == 2
    assert [j.title for j in gs_jobs] == ["Product Designer", "Business Analyst"]
    assert all(j.url == "https://jobs.ashbyhq.com/every-io/" for j in gs_jobs)
    assert all(j.company == "Every.io" for j in gs_jobs)

    stat_by_name = {s["source_name"]: s for s in stats}
    assert stat_by_name["idnremote"]["status"] == "ok" and stat_by_name["idnremote"]["count"] == 2
    assert stat_by_name["gsheet:startup_directory"]["status"] == "ok" and stat_by_name["gsheet:startup_directory"]["count"] == 2


def test_tier2_jobspy_glints_dealls_graceful_block_and_success(monkeypatch):
    from src.sources import run_sources
    import src.sources.tier2 as tier2_mod

    # 1. Verify blocked responses (403, 429, Turnstile, empty anti-bot, timeout) NEVER raise and flag local catchup
    def blocked_handler(request: httpx.Request) -> httpx.Response:
        url = str(request.url)
        if "glints" in url:
            return httpx.Response(403, text="<html><title>Just a moment...</title><div>challenges.cloudflare.com/turnstile</div></html>")
        if "dealls" in url or "sejutacita" in url:
            return httpx.Response(200, text="<html><head><title>Verify you are human</title></head><body><div class='cf-turnstile'></div></body></html>")
        return httpx.Response(404)

    def blocked_scrape_jobs(**kwargs):
        site = kwargs.get("site_name", [])
        if "linkedin" in site:
            raise RuntimeError("429 Too Many Requests from LinkedIn")
        if "indeed" in site:
            raise TimeoutError("Indeed request timed out")
        raise RuntimeError("403 Forbidden")

    monkeypatch.setattr(tier2_mod, "_scrape_jobs_fn", lambda: blocked_scrape_jobs)

    tier2_sources = [
        {"adapter": "jobspy", "slug_or_key": "linkedin", "tier": 2, "is_active": 1, "config": {"site_name": "linkedin", "delay_min_sec": 0, "delay_max_sec": 0, "regions": ["indonesia"]}},
        {"adapter": "jobspy", "slug_or_key": "indeed", "tier": 2, "is_active": 1, "config": {"site_name": "indeed", "country_indeed": "Indonesia", "regions": ["indonesia"]}},
        {"adapter": "jobspy", "slug_or_key": "seek", "tier": 2, "is_active": 1, "config": {"site_name": "seek", "regions": ["indonesia"]}},
        {"adapter": "glints", "slug_or_key": "indonesia", "tier": 2, "is_active": 1, "config": {"country": "ID", "url": "https://glints.com/id/opportunities/jobs/explore"}},
        {"adapter": "dealls", "slug_or_key": "indonesia", "tier": 2, "is_active": 1, "config": {"country": "ID", "url": "https://dealls.com/loker"}},
    ]

    with httpx.Client(transport=httpx.MockTransport(blocked_handler)) as client:
        jobs, stats = run_sources(tier2_sources, make_roles(), client=client)

    assert jobs == []
    assert [s["source_name"] for s in stats] == [
        "jobspy:linkedin",
        "jobspy:indeed",
        "jobspy:seek",
        "glints",
        "dealls",
    ]
    for stat in stats:
        assert stat["tier"] == 2
        assert stat["status"] == "blocked"
        assert stat["count"] == 0
        assert stat["needs_local_catchup"] is True
        assert stat["error"]

    # 2. Verify glints HTTP 429 & dealls empty body & httpx.TimeoutException also mark blocked + needs_local_catchup
    def empty_and_timeout_handler(request: httpx.Request) -> httpx.Response:
        url = str(request.url)
        if "glints" in url:
            return httpx.Response(429, text="Too Many Requests")
        if "dealls" in url:
            raise httpx.ReadTimeout("timed out", request=request)
        return httpx.Response(200, text="")

    with httpx.Client(transport=httpx.MockTransport(empty_and_timeout_handler)) as client:
        _, stats_timeout = run_sources(tier2_sources[3:], make_roles(), client=client)
    assert all(s["status"] == "blocked" and s["needs_local_catchup"] is True for s in stats_timeout)

    # 3. Verify Tier 2 happy path (JobSpy DataFrame + Glints HTML via Selector + Dealls JSON)
    def ok_scrape_jobs(**kwargs):
        site = kwargs["site_name"][0]
        return pd.DataFrame([
            {
                "site": site,
                "title": "Product Designer",
                "company": f"{site.title()} Corp",
                "location": "Jakarta, Indonesia",
                "job_url": f"https://{site}.example/jobs/{kwargs['search_term'].replace(' ', '-')}",
                "description": "2-4 years Figma",
                "date_posted": "2026-12-02",
                "is_remote": False,
                "min_amount": None,
                "max_amount": None,
                "currency": None,
                "interval": None,
                "job_type": "fulltime",
            }
        ])

    monkeypatch.setattr(tier2_mod, "_scrape_jobs_fn", lambda: ok_scrape_jobs)

    glints_html = """
    <html><body>
      <script id="__NEXT_DATA__" type="application/json">
      {"props":{"pageProps":{"initialJobs":{"jobsInPage":[
        {"id":"gl-1","title":"UI/UX Designer","company":{"name":"GlintsTech"},"city":{"name":"Jakarta"},"country":{"name":"Indonesia"},"isRemote":false,"minSalary":12000000,"maxSalary":16000000,"updatedAt":"2026-12-02T05:00:00Z"}
      ]}}}}
      </script>
    </body></html>
    """
    dealls_json = {
        "data": {
            "docs": [
                {
                    "id": "dl-1",
                    "slug": "business-analyst-dealls",
                    "role": "Business Analyst",
                    "company": {"name": "DeallsFin"},
                    "city": {"name": "Jakarta"},
                    "workplaceType": "hybrid",
                    "employmentTypes": ["fullTime"],
                    "publishedAt": "2026-12-02T04:00:00Z",
                }
            ]
        }
    }

    def ok_handler(request: httpx.Request) -> httpx.Response:
        url = str(request.url)
        if "glints" in url:
            return httpx.Response(200, text=glints_html)
        if "dealls" in url or "sejutacita" in url:
            return httpx.Response(200, json=dealls_json)
        return httpx.Response(404)

    with httpx.Client(transport=httpx.MockTransport(ok_handler)) as client:
        ok_jobs, ok_stats = run_sources(tier2_sources, make_roles(), client=client)

    assert len(ok_jobs) > 0
    ok_by_src = {s["source_name"]: s for s in ok_stats}
    assert ok_by_src["jobspy:linkedin"]["status"] == "ok" and ok_by_src["jobspy:linkedin"]["needs_local_catchup"] is False
    assert ok_by_src["glints"]["status"] == "ok" and ok_by_src["glints"]["count"] == 1
    assert ok_by_src["dealls"]["status"] == "ok" and ok_by_src["dealls"]["count"] == 1


def test_only_tier2_keys_filtering_and_enricher_integration(monkeypatch):
    from src.sources import run_sources
    import src.sources.tier2 as tier2_mod

    called_urls: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        called_urls.append(str(request.url))
        if "glints" in str(request.url):
            return httpx.Response(200, json={
                "data": {"jobsInPage": [{"id": "g1", "title": "UI/UX Designer", "company": {"name": "FinCo"}, "city": {"name": "Jakarta"}, "country": {"name": "Indonesia"}}]}
            })
        return httpx.Response(500)

    def fake_scrape_jobs(**kwargs):
        called_urls.append(f"jobspy:{kwargs['site_name'][0]}")
        return pd.DataFrame([{
            "site": kwargs["site_name"][0],
            "title": "Product Designer",
            "company": "LinkedInCo",
            "location": "Jakarta, Indonesia",
            "job_url": f"https://linkedin.com/jobs/view/{kwargs['search_term'].replace(' ', '_')}",
            "description": "Requirements:\n- 2-3 years Figma",
            "date_posted": "2026-12-02",
            "is_remote": False,
        }])

    monkeypatch.setattr(tier2_mod, "_scrape_jobs_fn", lambda: fake_scrape_jobs)

    mixed_sources = [
        {"adapter": "greenhouse", "slug_or_key": "xendit", "tier": 1, "is_active": 1, "config": {"board_token": "xendit", "company": "Xendit"}},
        {"adapter": "kalibrr", "slug_or_key": "indonesia", "tier": 1, "is_active": 1, "config": {}},
        {"adapter": "jobspy", "slug_or_key": "linkedin", "tier": 2, "is_active": 1, "config": {"site_name": "linkedin", "delay_min_sec": 0, "delay_max_sec": 0, "regions": ["indonesia"]}},
        {"adapter": "jobspy", "slug_or_key": "indeed", "tier": 2, "is_active": 1, "config": {"site_name": "indeed", "regions": ["indonesia"]}},
        {"adapter": "glints", "slug_or_key": "indonesia", "tier": 2, "is_active": 1, "config": {"url": "https://glints.com/api/jobs"}},
        {"adapter": "dealls", "slug_or_key": "indonesia", "tier": 2, "is_active": 1, "config": {"url": "https://dealls.com/api/jobs"}},
    ]

    with httpx.Client(transport=httpx.MockTransport(handler)) as client:
        jobs, stats = run_sources(
            mixed_sources,
            make_roles(),
            client=client,
            only_tier2_keys={"jobspy:linkedin", "glints"},
        )

    assert [s["source_name"] for s in stats] == ["jobspy:linkedin", "glints"]
    assert all("greenhouse" not in u and "kalibrr" not in u and "indeed" not in u and "dealls" not in u for u in called_urls)
    assert len(jobs) >= 2

    # Verify seamless compatibility with enrich_and_select_for_role
    ux_role = make_roles()[0]
    selected, logs = enrich_and_select_for_role(
        jobs,
        ux_role,
        seen_hashes=set(),
        today=TODAY_UTC.date(),
        source_stats=stats,
    )
    assert set(logs.keys()) == {"jobspy:linkedin", "glints"}
    assert len(selected) == 2

    # Empty only_tier2_keys runs nothing
    with httpx.Client(transport=httpx.MockTransport(handler)) as client:
        empty_jobs, empty_stats = run_sources(mixed_sources, make_roles(), client=client, only_tier2_keys=set())
    assert empty_jobs == []
    assert empty_stats == []


def test_tier1_403_and_timeout_recorded_gracefully():
    from src.sources import run_sources

    def handler(request: httpx.Request) -> httpx.Response:
        if "greenhouse" in str(request.url):
            return httpx.Response(403, text="Forbidden")
        raise httpx.ReadTimeout("timeout", request=request)

    sources = [
        {"adapter": "greenhouse", "slug_or_key": "xendit", "tier": 1, "is_active": 1, "config": {"board_token": "xendit", "company": "Xendit"}},
        {"adapter": "lever", "slug_or_key": "ninjavan", "tier": 1, "is_active": 1, "config": {"slug": "ninjavan", "company": "Ninja Van"}},
    ]

    with httpx.Client(transport=httpx.MockTransport(handler)) as client:
        jobs, stats = run_sources(sources, make_roles(), client=client)

    assert jobs == []
    by_name = {s["source_name"]: s for s in stats}
    assert by_name["greenhouse:xendit"]["status"] == "blocked"
    assert by_name["greenhouse:xendit"]["needs_local_catchup"] is False
    assert by_name["lever:ninjavan"]["status"] == "timeout"
    assert by_name["lever:ninjavan"]["needs_local_catchup"] is False


def test_date_parser_compact_rfc2822_and_glints_empty_antibot_html():
    from src.sources import run_sources
    from src.sources._common import parse_date_str

    assert parse_date_str("20261201") == "2026-12-01"
    assert parse_date_str(20261201) == "2026-12-01"
    assert parse_date_str("20269999") == ""
    assert parse_date_str("Tue, 01 Dec 2026 10:00:00 +0000") == "2026-12-01"
    assert parse_date_str(1764547200) == "2025-12-01"

    def handler(request: httpx.Request) -> httpx.Response:
        url = str(request.url)
        if "glints" in url:
            return httpx.Response(200, text="<html><body><div id='__next'></div><noscript>Enable JS</noscript></body></html>")
        if "dealls" in url or "sejutacita" in url:
            return httpx.Response(200, text="<html><body><a href='/loker/ui-ux-1'><div>UI/UX Designer</div><div>DeallsCo</div><div>Jakarta</div></a></body></html>")
        return httpx.Response(404)

    sources = [
        {"adapter": "glints", "slug_or_key": "indonesia", "tier": 2, "is_active": 1, "config": {"url": "https://glints.com/id/opportunities/jobs/explore"}},
        {"adapter": "dealls", "slug_or_key": "indonesia", "tier": 2, "is_active": 1, "config": {"url": "https://dealls.com/loker"}},
    ]

    with httpx.Client(transport=httpx.MockTransport(handler)) as client:
        jobs, stats = run_sources(sources, make_roles(), client=client)

    by_src = {s["source_name"]: s for s in stats}
    assert by_src["glints"]["status"] == "blocked"
    assert by_src["glints"]["needs_local_catchup"] is True
    assert by_src["dealls"]["status"] == "ok"
    assert by_src["dealls"]["count"] == 1
    assert jobs[0].source == "dealls" and jobs[0].title == "UI/UX Designer"


def test_seed_sources_yaml_all_entries_supported_by_run_sources(monkeypatch):
    import yaml
    from src.sources import canonical_source_name, run_sources
    import src.sources.tier2 as tier2_mod

    seed_cfg = yaml.safe_load((SCRAPER_DIR / "config" / "seed_sources.yaml").read_text(encoding="utf-8"))["sources"]
    monkeypatch.setattr(tier2_mod, "_scrape_jobs_fn", lambda: (lambda **kwargs: pd.DataFrame()))
    monkeypatch.setattr(tier2_mod.time, "sleep", lambda _sec: None)

    def handler(request: httpx.Request) -> httpx.Response:
        url = str(request.url)
        if "docs.google.com/spreadsheets/" in url:
            xlsx_bytes = _build_minimal_xlsx_bytes(
                ["Company", "Role examples", "Careers / apply"],
                '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="s"><v>2</v></c></row>',
                "",
                '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"></Relationships>',
            )
            return httpx.Response(200, content=xlsx_bytes)
        if "api.lever.co" in url:
            return httpx.Response(200, json=[])
        if "remoteok.com" in url:
            return httpx.Response(200, json=[])
        if "hiring.cafe" in url:
            return httpx.Response(200, json={"jsonrpc": "2.0", "id": 1, "result": {"content": []}})
        if "halodesigners.com" in url or "remotejobify.app" in url or "idnremote.com" in url:
            return httpx.Response(200, text="<html><body></body></html>")
        if "glints.com" in url:
            return httpx.Response(200, text='<html><body><script id="__NEXT_DATA__">{"props":{}}</script></body></html>')
        return httpx.Response(200, json={"jobs": [], "content": [], "jobPostings": [], "data": {"docs": []}})

    with httpx.Client(transport=httpx.MockTransport(handler)) as client:
        _, stats = run_sources(seed_cfg, make_roles(), client=client, now_utc=TODAY_UTC)

    assert len(stats) == len(seed_cfg)
    assert all(s["status"] == "ok" for s in stats)
    assert {s["source_name"] for s in stats} == {canonical_source_name(src) for src in seed_cfg}
    assert "gsheet:startup-id-directory" in {s["source_name"] for s in stats}


def test_jobspy_is_remote_handles_nan_and_false_strings(monkeypatch):
    from src.sources import run_sources
    import src.sources.tier2 as tier2_mod

    def fake_scrape_jobs(**kwargs):
        return pd.DataFrame([
            {
                "site": "linkedin",
                "title": "Product Designer",
                "company": "Onsite Jakarta Co",
                "location": "Jakarta, Indonesia",
                "job_url": "https://linkedin.com/jobs/view/nan-1",
                "description": "Onsite role in Jakarta",
                "date_posted": "2026-12-02",
                "is_remote": float("nan"),
            },
            {
                "site": "linkedin",
                "title": "UI/UX Designer",
                "company": "Onsite Bandung Co",
                "location": "Bandung, Indonesia",
                "job_url": "https://linkedin.com/jobs/view/false-str-2",
                "description": "Onsite role in Bandung",
                "date_posted": "2026-12-02",
                "is_remote": "False",
            },
            {
                "site": "linkedin",
                "title": "UX Designer",
                "company": "Remote ID Co",
                "location": "Jakarta, Indonesia",
                "job_url": "https://linkedin.com/jobs/view/true-str-3",
                "description": "WFH role",
                "date_posted": "2026-12-02",
                "is_remote": "true",
            },
        ])

    monkeypatch.setattr(tier2_mod, "_scrape_jobs_fn", lambda: fake_scrape_jobs)
    sources = [
        {"adapter": "jobspy", "slug_or_key": "linkedin", "tier": 2, "is_active": 1, "config": {"site_name": "linkedin", "delay_min_sec": 0, "delay_max_sec": 0, "regions": ["indonesia"]}},
    ]
    jobs, stats = run_sources(sources, make_roles())
    assert stats[0]["status"] == "ok"
    by_company = {j.company: j for j in jobs}
    assert by_company["Onsite Jakarta Co"].is_remote is False
    assert by_company["Onsite Bandung Co"].is_remote is False
    assert by_company["Remote ID Co"].is_remote is True


def test_http_200_turnstile_on_apply_form_still_extracts_jobs_while_empty_turnstile_blocks():
    from src.sources import run_sources

    jsonld_with_turnstile_form = """
    <html><head>
      <script type="application/ld+json">
      {"@context":"https://schema.org","@type":"JobPosting","title":"Product Designer",
       "url":"https://corp.id/jobs/pd","description":"Figma","datePosted":"2026-12-02",
       "hiringOrganization":{"@type":"Organization","name":"Corp ID"}}
      </script>
      <script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script>
    </head><body>
      <form action="/apply"><div class="cf-turnstile" data-sitekey="1x000000"></div></form>
    </body></html>
    """
    halodesigners_with_turnstile = """
    <html><body>
      <a href="/new-jobs/acme-ui"><div>UI Designer</div><div>Acme</div><div>December 2, 2026</div><div>Full-time</div><div>Onsite</div><div>Jakarta</div></a>
      <div class="cf-turnstile" data-sitekey="1x000000"></div>
    </body></html>
    """
    glints_with_jobs_and_turnstile = """
    <html><body>
      <a href="/id/opportunities/jobs/ux-1"><div>UX Designer</div><div>GlintsCo</div><div>Jakarta</div></a>
      <div class="cf-turnstile" data-sitekey="1x000000"></div>
    </body></html>
    """
    dealls_empty_turnstile_gate = """
    <html><head><title>Dealls</title></head><body>
      <div class="cf-turnstile" data-sitekey="1x000000"></div>
      <script src="https://challenges.cloudflare.com/turnstile/v0/api.js"></script>
    </body></html>
    """

    def handler(request: httpx.Request) -> httpx.Response:
        url = str(request.url)
        if "corp.id/careers" in url:
            return httpx.Response(200, text=jsonld_with_turnstile_form)
        if "halodesigners.com/job" in url:
            return httpx.Response(200, text=halodesigners_with_turnstile)
        if "halodesigners.com/new-jobs/" in url:
            return httpx.Response(200, text="<html><body><main><p>Figma role</p></main></body></html>")
        if "glints.com" in url:
            return httpx.Response(200, text=glints_with_jobs_and_turnstile)
        if "dealls.com" in url:
            return httpx.Response(200, text=dealls_empty_turnstile_gate)
        return httpx.Response(404)

    sources = [
        {"adapter": "jsonld", "slug_or_key": "corp.id/careers", "tier": 1, "is_active": 1, "config": {"url": "https://corp.id/careers", "company": "Corp ID"}},
        {"adapter": "halodesigners", "slug_or_key": "default", "tier": 1, "is_active": 1, "config": {"url": "https://www.halodesigners.com/job", "max_detail_fetches": 5}},
        {"adapter": "glints", "slug_or_key": "indonesia", "tier": 2, "is_active": 1, "config": {"url": "https://glints.com/id/opportunities/jobs/explore"}},
        {"adapter": "dealls", "slug_or_key": "indonesia", "tier": 2, "is_active": 1, "config": {"url": "https://dealls.com/loker"}},
    ]

    with httpx.Client(transport=httpx.MockTransport(handler)) as client:
        jobs, stats = run_sources(sources, make_roles(), client=client)

    by_src = {s["source_name"]: s for s in stats}
    assert by_src["jsonld:corp.id/careers"]["status"] == "ok" and by_src["jsonld:corp.id/careers"]["count"] == 1
    assert by_src["halodesigners"]["status"] == "ok" and by_src["halodesigners"]["count"] == 1
    assert by_src["glints"]["status"] == "ok" and by_src["glints"]["count"] == 1
    assert by_src["dealls"]["status"] == "blocked" and by_src["dealls"]["needs_local_catchup"] is True
    assert {j.source for j in jobs} == {"jsonld:corp.id/careers", "halodesigners", "glints"}
