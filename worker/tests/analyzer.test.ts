import { describe, expect, it, vi } from "vitest";
import { createTestD1 } from "./helpers/d1-sqlite";
import {
  analyzeSubmittedJobUrl,
  safeFetchText,
  validatePublicHttpsUrl,
} from "../src/api/analyzer";

describe("SSRF-Safe URL Fetcher & Automatic Source Analyzer", () => {
  it("test_rejects_ssrf_targets_and_unsafe_redirects", async () => {
    const blockedUrls = [
      "",
      "not-a-url",
      "http://boards.greenhouse.io/gojek/jobs/1",
      "file:///etc/passwd",
      "ftp://example.com/file",
      "javascript:alert(1)",
      "https://user:pass@boards.greenhouse.io/gojek/jobs/1",
      "https://127.0.0.1/admin",
      "https://127.0.1.1/admin",
      "https://localhost/api",
      "https://sub.localhost/api",
      "https://printer.local/status",
      "https://metadata.internal/computeMetadata",
      "https://169.254.169.254/latest/meta-data",
      "https://10.0.0.1/secret",
      "https://172.16.5.4/secret",
      "https://192.168.1.5/secret",
      "https://100.64.0.1/cgnat",
      "https://0.0.0.0/",
      "https://2130706433/",
      "https://0x7f000001/",
      "https://[::1]/",
      "https://[::]/",
      "https://[::ffff:127.0.0.1]/",
      "https://[::ffff:169.254.169.254]/",
      "https://[fe80::1]/",
      "https://[fc00::1]/",
      "https://intranet/",
      "https://kubernetes/",
      "https://redis:6379/",
    ];

    for (const badUrl of blockedUrls) {
      const check = validatePublicHttpsUrl(badUrl);
      expect(check.ok, `Expected ${badUrl} to be rejected`).toBe(false);
    }

    expect(validatePublicHttpsUrl("https://boards.greenhouse.io/gojek/jobs/1").ok).toBe(true);

    // Redirect hop to unsafe metadata IP must be blocked without fetching the redirect target
    const ssrfRedirectFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(init?.redirect).toBe("manual");
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      const url = typeof input === "string" ? input : input.toString();
      if (url === "https://public.example/go") {
        return new Response(null, {
          status: 302,
          headers: { Location: "http://169.254.169.254/latest/meta-data" },
        });
      }
      throw new Error(`Unsafe redirect target was fetched: ${url}`);
    }) as unknown as typeof fetch;

    const ssrfRes = await safeFetchText("https://public.example/go", ssrfRedirectFetch);
    expect(ssrfRes.ok).toBe(false);
    expect(ssrfRedirectFetch).toHaveBeenCalledTimes(1);

    // Scheme-relative redirect to loopback must also be rejected
    const relRedirectFetch = vi.fn(async () => {
      return new Response(null, {
        status: 302,
        headers: { Location: "//127.0.0.1/secret" },
      });
    }) as unknown as typeof fetch;
    const relRes = await safeFetchText("https://public.example/go-rel", relRedirectFetch);
    expect(relRes.ok).toBe(false);
    expect(relRedirectFetch).toHaveBeenCalledTimes(1);

    // Redirect > maxRedirects (3 hops) must be rejected
    let hopCount = 0;
    const tooManyRedirectsFetch = vi.fn(async () => {
      hopCount += 1;
      return new Response(null, {
        status: 302,
        headers: { Location: `https://public.example/hop-${hopCount}` },
      });
    }) as unknown as typeof fetch;
    const loopRes = await safeFetchText("https://public.example/start", tooManyRedirectsFetch);
    expect(loopRes.ok).toBe(false);
    expect(tooManyRedirectsFetch).toHaveBeenCalledTimes(4);

    // 2 safe HTTPS redirects -> 200 OK succeeds
    const okRedirectFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "https://public.example/a") {
        return new Response(null, { status: 301, headers: { Location: "/b" } });
      }
      if (url === "https://public.example/b") {
        return new Response(null, { status: 302, headers: { Location: "https://cdn.example/c" } });
      }
      return new Response("hello world", { status: 200 });
    }) as unknown as typeof fetch;
    const okRes = await safeFetchText("https://public.example/a", okRedirectFetch);
    expect(okRes).toEqual({
      ok: true,
      finalUrl: "https://cdn.example/c",
      status: 200,
      body: "hello world",
    });

    // Body read must be capped via streaming reader at maxBytes (default 512 KB, custom tested here)
    let cancelled = false;
    let pullCount = 0;
    const largeStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pullCount += 1;
        controller.enqueue(new Uint8Array(64).fill(97)); // 64 bytes of 'a'
      },
      cancel() {
        cancelled = true;
      },
    });
    const cappedFetch = vi.fn(async () => new Response(largeStream, { status: 200 })) as unknown as typeof fetch;
    const cappedRes = await safeFetchText("https://public.example/large", cappedFetch, {
      maxBytes: 100,
    });
    expect(cappedRes.ok).toBe(true);
    if (cappedRes.ok) {
      expect(cappedRes.body.length).toBe(100);
    }
    expect(cancelled).toBe(true);
    expect(pullCount).toBeLessThanOrEqual(3);

    // Exact maxBytes boundary (128 = 2 * 64) must also cancel remaining upstream stream
    let exactCancelled = false;
    const exactBoundaryStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(64).fill(98)); // 64 bytes of 'b'
      },
      cancel() {
        exactCancelled = true;
      },
    });
    const exactFetch = vi.fn(
      async () => new Response(exactBoundaryStream, { status: 200 }),
    ) as unknown as typeof fetch;
    const exactRes = await safeFetchText("https://public.example/exact", exactFetch, {
      maxBytes: 128,
    });
    expect(exactRes.ok).toBe(true);
    if (exactRes.ok) {
      expect(exactRes.body.length).toBe(128);
    }
    expect(exactCancelled).toBe(true);

    // Timeout enforcement via AbortSignal.timeout
    const slowFetch = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(init.signal?.reason ?? new DOMException("Aborted", "TimeoutError"));
        });
      });
    }) as unknown as typeof fetch;
    const timeoutRes = await safeFetchText("https://public.example/slow", slowFetch, {
      timeoutMs: 25,
    });
    expect(timeoutRes.ok).toBe(false);
  });

  it("test_detects_ats_patterns_and_probes_public_api", async () => {
    const db = createTestD1();
    await db
      .prepare(
        `INSERT INTO sources_registry (adapter, slug_or_key, display_name, tier, config_json, is_active)
         VALUES ('greenhouse', 'gojek', 'Gojek (Greenhouse)', 1, '{"board_token":"gojek"}', 1)`,
      )
      .run();

    const mockFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();

      if (url === "https://boards-api.greenhouse.io/v1/boards/gojek/jobs?content=true") {
        return new Response(
          JSON.stringify({
            jobs: [
              {
                id: 1,
                title: "Senior Product Designer",
                location: { name: "Jakarta, Indonesia" },
                content: "<p>Design systems &amp; Figma. Hybrid work model.</p>",
              },
              {
                id: 2,
                title: "Product Manager",
                location: { name: "Singapore" },
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      if (url === "https://boards-api.greenhouse.io/v1/boards/xendit/jobs?content=true") {
        return new Response(
          JSON.stringify({
            jobs: [
              {
                id: 2,
                title: "Business Analyst",
                location: { name: "Remote - Indonesia" },
                content: "<p>SQL and stakeholder alignment.</p>",
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      if (url === "https://api.lever.co/v0/postings/ninjavan?mode=json") {
        return new Response(
          JSON.stringify([
            {
              id: "abc",
              text: "UI/UX Designer",
              categories: { location: "Jakarta" },
              workplaceType: "hybrid",
              descriptionPlain: "Work with design team.",
            },
            {
              id: "def",
              text: "Data Analyst",
              categories: { location: "Singapore" },
            },
          ]),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      if (url === "https://api.ashbyhq.com/posting-api/job-board/buffer") {
        return new Response(
          JSON.stringify({
            jobs: [
              {
                id: "xyz",
                title: "Product Designer",
                location: "Remote",
                isRemote: true,
                descriptionPlain: "Async remote product design.",
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      if (url === "https://api.smartrecruiters.com/v1/companies/Grab/postings?limit=20") {
        return new Response(
          JSON.stringify({
            totalFound: 42,
            content: [
              {
                id: "1",
                name: "Lead Product Designer",
                company: { name: "Grab" },
                location: { city: "Jakarta", country: "Indonesia", remote: false },
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      if (url === "https://apply.workable.com/api/v1/widget/accounts/ajaib") {
        return new Response(
          JSON.stringify({
            name: "Ajaib",
            jobs: [
              {
                title: "UX Researcher",
                shortcode: "1",
                city: "Jakarta",
                country: "Indonesia",
                telecommuting: false,
              },
              {
                title: "Product Analyst",
                shortcode: "2",
                city: "Jakarta",
                country: "Indonesia",
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      if (url.includes("myworkdayjobs.com")) {
        return new Response(
          `<!doctype html><html><head>
            <script type="application/ld+json">
              {
                "@context": "https://schema.org/",
                "@type": "JobPosting",
                "title": "Business Analyst",
                "hiringOrganization": { "name": "Bank Digital" },
                "jobLocation": { "address": { "addressLocality": "Jakarta", "addressCountry": "ID" } },
                "description": "<p>Analyze business requirements onsite.</p>"
              }
            </script>
          </head></html>`,
          { status: 200, headers: { "Content-Type": "text/html" } },
        );
      }

      return new Response("Not found", { status: 404 });
    }) as unknown as typeof fetch;

    // 1. Greenhouse (already registered)
    const ghGojek = await analyzeSubmittedJobUrl(
      "https://boards.greenhouse.io/gojek/jobs/1",
      db,
      mockFetch,
    );
    expect(ghGojek.extractedJob).toMatchObject({
      title: "Senior Product Designer",
      location: "Jakarta, Indonesia",
      work_mode: "hybrid",
    });
    expect(ghGojek.sourceCandidate).toMatchObject({
      adapter: "greenhouse",
      slug: "gojek",
      probeJobCount: 2,
      alreadyRegistered: true,
    });

    // 2. Greenhouse job-boards.* (not registered)
    const ghXendit = await analyzeSubmittedJobUrl(
      "https://job-boards.greenhouse.io/xendit/jobs/2",
      db,
      mockFetch,
    );
    expect(ghXendit.extractedJob).toMatchObject({
      title: "Business Analyst",
      work_mode: "remote",
    });
    expect(ghXendit.sourceCandidate).toMatchObject({
      adapter: "greenhouse",
      slug: "xendit",
      probeJobCount: 1,
      alreadyRegistered: false,
    });

    // 3. Lever
    const leverRes = await analyzeSubmittedJobUrl(
      "https://jobs.lever.co/ninjavan/abc",
      db,
      mockFetch,
    );
    expect(leverRes.extractedJob).toMatchObject({
      title: "UI/UX Designer",
      location: "Jakarta",
      work_mode: "hybrid",
    });
    expect(leverRes.sourceCandidate).toMatchObject({
      adapter: "lever",
      slug: "ninjavan",
      probeJobCount: 2,
      alreadyRegistered: false,
    });

    // 4. Ashby
    const ashbyRes = await analyzeSubmittedJobUrl(
      "https://jobs.ashbyhq.com/buffer/xyz",
      db,
      mockFetch,
    );
    expect(ashbyRes.extractedJob).toMatchObject({
      title: "Product Designer",
      location: "Remote",
      work_mode: "remote",
    });
    expect(ashbyRes.sourceCandidate).toMatchObject({
      adapter: "ashby",
      slug: "buffer",
      probeJobCount: 1,
      alreadyRegistered: false,
    });

    // 5. SmartRecruiters
    const srRes = await analyzeSubmittedJobUrl(
      "https://jobs.smartrecruiters.com/Grab/1",
      db,
      mockFetch,
    );
    expect(srRes.extractedJob).toMatchObject({
      title: "Lead Product Designer",
      company: "Grab",
      location: "Jakarta, Indonesia",
    });
    expect(srRes.sourceCandidate).toMatchObject({
      adapter: "smartrecruiters",
      slug: "Grab",
      probeJobCount: 42,
      alreadyRegistered: false,
    });

    // 6. Workable
    const workableRes = await analyzeSubmittedJobUrl(
      "https://apply.workable.com/ajaib/j/1",
      db,
      mockFetch,
    );
    expect(workableRes.extractedJob).toMatchObject({
      title: "UX Researcher",
      company: "Ajaib",
      location: "Jakarta, Indonesia",
    });
    expect(workableRes.sourceCandidate).toMatchObject({
      adapter: "workable",
      slug: "ajaib",
      probeJobCount: 2,
      alreadyRegistered: false,
    });

    // 7. Workday
    const workdayRes = await analyzeSubmittedJobUrl(
      "https://bankdigital.wd5.myworkdayjobs.com/en-US/Careers/job/Jakarta/Business-Analyst_JR1",
      db,
      mockFetch,
    );
    expect(workdayRes.extractedJob).toMatchObject({
      title: "Business Analyst",
      company: "Bank Digital",
      location: "Jakarta, ID",
    });
    expect(workdayRes.sourceCandidate).toMatchObject({
      adapter: "workday",
      probeJobCount: 1,
      alreadyRegistered: false,
    });
  });

  it("test_detects_jsonld_jobposting_and_extracts_metadata", async () => {
    const db = createTestD1();

    const jsonLdHtml = `
      <!doctype html>
      <html>
        <head>
          <title>Product Designer - Acme Indonesia</title>
          <script type="application/ld+json">
            {
              "@context": "https://schema.org",
              "@graph": [
                {
                  "@type": "WebSite",
                  "name": "Acme Careers"
                },
                {
                  "@type": "JobPosting",
                  "title": "Product Designer (UI/UX)",
                  "hiringOrganization": { "@type": "Organization", "name": "Acme Indonesia" },
                  "jobLocationType": "TELECOMMUTE",
                  "jobLocation": {
                    "@type": "Place",
                    "address": {
                      "@type": "PostalAddress",
                      "addressLocality": "Jakarta",
                      "addressCountry": "Indonesia"
                    }
                  },
                  "description": "<p>Build design systems &amp; conduct user interviews.</p>"
                }
              ]
            }
          </script>
        </head>
        <body></body>
      </html>
    `;

    const mockFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("escaped-and-entities")) {
        return new Response(
          `<!doctype html><html><head>
            <script type="application/ld+json">
              {
                "@context": "https://schema.org",
                "@type": "JobPosting",
                "title": "UX Writer",
                "hiringOrganization": { "name": "EntityCo" },
                "description": "&lt;p&gt;Hello&lt;/p&gt; &#9999999; &#x110000; &lt;script&gt;alert(1)&lt;/script&gt;"
              }
            </script>
          </head></html>`,
          { status: 200, headers: { "Content-Type": "text/html" } },
        );
      }
      if (url.includes("og-only")) {
        return new Response(
          `<!doctype html><html><head>
            <meta property="og:title" content="Senior UI/UX Designer" />
            <meta property="og:site_name" content="Studio Nusantara" />
            <meta property="og:description" content="Hybrid Jakarta role for product designers." />
          </head></html>`,
          { status: 200, headers: { "Content-Type": "text/html" } },
        );
      }
      return new Response(jsonLdHtml, { status: 200, headers: { "Content-Type": "text/html" } });
    }) as unknown as typeof fetch;

    const result = await analyzeSubmittedJobUrl(
      "https://careers.acme.id/jobs/product-designer/",
      db,
      mockFetch,
    );

    expect(result.parseBlockedReason).toBeUndefined();
    expect(result.extractedJob).toEqual({
      title: "Product Designer (UI/UX)",
      company: "Acme Indonesia",
      location: "Jakarta, Indonesia",
      description: "Build design systems & conduct user interviews.",
      work_mode: "remote",
    });
    expect(result.sourceCandidate).toMatchObject({
      adapter: "jsonld",
      slug: "careers.acme.id/jobs/product-designer",
      probeJobCount: 1,
      alreadyRegistered: false,
    });

    // When registered in sources_registry, alreadyRegistered becomes true
    await db
      .prepare(
        `INSERT INTO sources_registry (adapter, slug_or_key, display_name, tier, config_json, is_active)
         VALUES ('jsonld', 'careers.acme.id/jobs/product-designer', 'Acme Indonesia', 1, '{}', 1)`,
      )
      .run();

    const registeredAgain = await analyzeSubmittedJobUrl(
      "https://careers.acme.id/jobs/product-designer",
      db,
      mockFetch,
    );
    expect(registeredAgain.sourceCandidate?.alreadyRegistered).toBe(true);

    // OpenGraph fallback when JSON-LD is absent
    const ogResult = await analyzeSubmittedJobUrl(
      "https://careers.studio.id/og-only",
      db,
      mockFetch,
    );
    expect(ogResult.extractedJob).toMatchObject({
      title: "Senior UI/UX Designer",
      company: "Studio Nusantara",
      work_mode: "hybrid",
    });
    expect(ogResult.sourceCandidate).toBeNull();

    // Escaped HTML tags & out-of-range numeric entities must be handled safely without throwing
    const escapedResult = await analyzeSubmittedJobUrl(
      "https://careers.entity.id/escaped-and-entities",
      db,
      mockFetch,
    );
    expect(escapedResult.extractedJob).toMatchObject({
      title: "UX Writer",
      company: "EntityCo",
      description: "Hello",
    });
  });

  it("test_login_wall_or_social_url_returns_manual_only", async () => {
    const db = createTestD1();
    const neverFetch = vi.fn(async () => {
      throw new Error("Social/login-walled URLs must never be fetched");
    }) as unknown as typeof fetch;

    const socialUrls = [
      "https://www.linkedin.com/posts/someone_hiring-activity-123",
      "https://www.threads.net/@company/post/xyz",
      "https://www.threads.com/@company/post/xyz",
      "https://www.instagram.com/p/abc123/",
      "https://www.facebook.com/groups/loker/posts/123",
      "https://x.com/startup/status/123",
      "https://twitter.com/startup/status/123",
    ];

    for (const url of socialUrls) {
      const res = await analyzeSubmittedJobUrl(url, db, neverFetch);
      expect(res.extractedJob).toBeNull();
      expect(res.sourceCandidate).toBeNull();
      expect(res.parseBlockedReason).toBeTruthy();
    }
    expect(neverFetch).not.toHaveBeenCalled();

    // HTTP 403 / Cloudflare challenge -> manual only
    const blockedFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("cf-challenge")) {
        return new Response(
          `<!doctype html><html><head><title>Just a moment...</title></head><body><div id="cf-challenge-running">Checking your browser</div></body></html>`,
          { status: 200, headers: { "Content-Type": "text/html" } },
        );
      }
      return new Response("Forbidden", { status: 403 });
    }) as unknown as typeof fetch;

    const res403 = await analyzeSubmittedJobUrl("https://company.example/jobs/1", db, blockedFetch);
    expect(res403.extractedJob).toBeNull();
    expect(res403.sourceCandidate).toBeNull();
    expect(res403.parseBlockedReason).toBeTruthy();

    const resCf = await analyzeSubmittedJobUrl(
      "https://company.example/cf-challenge",
      db,
      blockedFetch,
    );
    expect(resCf.extractedJob).toBeNull();
    expect(resCf.sourceCandidate).toBeNull();
    expect(resCf.parseBlockedReason).toBeTruthy();

    // Shortener / public URL redirecting to social/login-walled domain must still be blocked
    const redirectSocialFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "https://short.example/loker") {
        return new Response(null, {
          status: 302,
          headers: { Location: "https://www.linkedin.com/jobs/view/999" },
        });
      }
      return new Response(
        `<!doctype html><html><head><meta property="og:title" content="Job on LinkedIn" /></head></html>`,
        { status: 200, headers: { "Content-Type": "text/html" } },
      );
    }) as unknown as typeof fetch;

    const resRedirectSocial = await analyzeSubmittedJobUrl(
      "https://short.example/loker",
      db,
      redirectSocialFetch,
    );
    expect(resRedirectSocial.extractedJob).toBeNull();
    expect(resRedirectSocial.sourceCandidate).toBeNull();
    expect(resRedirectSocial.parseBlockedReason).toBe(
      "Tautan media sosial/login-wall tidak dapat di-scrape otomatis.",
    );
  });
});
