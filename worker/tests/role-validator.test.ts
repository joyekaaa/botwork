import { describe, expect, it, vi } from "vitest";
import {
  checkRoleMarketAvailability,
  deriveRoleSlug,
  formatMarketCheckSummary,
  validateRoleProposalStatic,
  type RoleProposalStaticContext,
} from "../src/api/role-validator";
import type { RoleRow } from "../src/db/types";

function makeRole(overrides: Partial<RoleRow> = {}): RoleRow {
  return {
    slug: "ui-ux-design",
    display_name: "UI/UX & Product Design",
    keywords_json: JSON.stringify(["ui/ux designer", "product designer"]),
    exclude_keywords_json: "[]",
    queries_json: JSON.stringify(["UI/UX Designer", "Product Designer"]),
    is_active: 1,
    sort_order: 1,
    priority: 20,
    ...overrides,
  };
}

function makeCtx(overrides: Partial<RoleProposalStaticContext> = {}): RoleProposalStaticContext {
  return {
    existingRoles: [makeRole()],
    pendingSlugs: new Set<string>(),
    userPendingCount: 0,
    ...overrides,
  };
}

describe("role-validator (Stage 1 static & Stage 2 market check)", () => {
  it("derives clean kebab-case slugs and rejects empty/symbol-only names", () => {
    expect(deriveRoleSlug("Data Engineer")).toBe("data-engineer");
    expect(deriveRoleSlug("QA / SDET")).toBe("qa-sdet");
    expect(deriveRoleSlug("C++ Developer")).toBe("c-developer");
    expect(deriveRoleSlug("UI/UX & Product")).toBe("ui-ux-product");
    expect(deriveRoleSlug("!!!")).toBe("");
  });

  it("collects ALL static validation reasons simultaneously", () => {
    const res = validateRoleProposalStatic(
      {
        rawName: "X@",
        rawKeywords: "dev, dev, ab, !bad",
      },
      makeCtx({ userPendingCount: 3 }),
    );

    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.reasons.length).toBeGreaterThanOrEqual(4);
      expect(res.reasons.some((r) => /karakter/i.test(r) || /panjang/i.test(r))).toBe(true);
      expect(res.reasons.some((r) => /terlalu umum/i.test(r))).toBe(true);
      expect(res.reasons.some((r) => /duplikat/i.test(r))).toBe(true);
      expect(res.reasons.some((r) => /batas maksimal 3/i.test(r))).toBe(true);
    }
  });

  it("rejects slug collisions against active/inactive roles and pending proposals, while allowing rejected ones", () => {
    const inactiveRole = makeRole({
      slug: "data-engineer",
      display_name: "Data Engineer",
      keywords_json: '["data engineer"]',
      is_active: 0,
    });

    const inactiveCollision = validateRoleProposalStatic(
      { rawName: "Data Engineer", rawKeywords: "data engineer, etl developer" },
      makeCtx({ existingRoles: [inactiveRole] }),
    );
    expect(inactiveCollision.ok).toBe(false);
    if (!inactiveCollision.ok) {
      expect(inactiveCollision.reasons.some((r) => /sudah ada/i.test(r))).toBe(true);
    }

    const pendingCollision = validateRoleProposalStatic(
      { rawName: "Data Engineer", rawKeywords: "data engineer" },
      makeCtx({ pendingSlugs: new Set(["data-engineer"]) }),
    );
    expect(pendingCollision.ok).toBe(false);
    if (!pendingCollision.ok) {
      expect(pendingCollision.reasons.some((r) => /sedang menunggu persetujuan/i.test(r))).toBe(true);
    }

    const noCollisionWhenNotPending = validateRoleProposalStatic(
      { rawName: "Data Engineer", rawKeywords: "data engineer, etl developer" },
      makeCtx({ pendingSlugs: new Set() }),
    );
    expect(noCollisionWhenNotPending.ok).toBe(true);
  });

  it("rejects generic single-word keywords but allows specific single-word keywords and c#", () => {
    for (const generic of ["engineer", "developer", "manager", "intern", "magang", "remote", "job", "loker", "kerja", "senior", "junior", "lead", "analyst", "designer"]) {
      const bad = validateRoleProposalStatic(
        { rawName: "Custom Role", rawKeywords: generic },
        makeCtx(),
      );
      expect(bad.ok).toBe(false);
    }

    for (const specific of ["flutter", "sdet", "golang", "copywriter", "cybersecurity", "c# developer"]) {
      const ok = validateRoleProposalStatic(
        { rawName: "Role Khusus", rawKeywords: specific },
        makeCtx(),
      );
      expect(ok.ok).toBe(true);
    }
  });

  it("rejects full verbatim keyword coverage by another role, allows partial overlap, and guards 25-role limit", () => {
    const covered = validateRoleProposalStatic(
      { rawName: "UX Product", rawKeywords: "Product Designer, UI/UX Designer" },
      makeCtx(),
    );
    expect(covered.ok).toBe(false);
    if (!covered.ok) {
      expect(covered.reasons.some((r) => r.includes("sudah tercakup oleh role UI/UX & Product Design"))).toBe(true);
    }

    const partial = validateRoleProposalStatic(
      { rawName: "Design Ops", rawKeywords: "product designer, design ops" },
      makeCtx(),
    );
    expect(partial.ok).toBe(true);

    const tooManyKeywords = validateRoleProposalStatic(
      {
        rawName: "Data Engineer",
        rawKeywords: "k1 alpha, k2 beta, k3 gamma, k4 delta, k5 epsilon, k6 zeta",
      },
      makeCtx(),
    );
    expect(tooManyKeywords.ok).toBe(false);
    if (!tooManyKeywords.ok) {
      expect(tooManyKeywords.reasons.some((r) => /maksimal 5/i.test(r))).toBe(true);
    }

    const fullActiveRoles = Array.from({ length: 25 }, (_, idx) =>
      makeRole({ slug: `role-${idx}`, display_name: `Role ${idx}`, is_active: 1 }),
    );
    const limitHit = validateRoleProposalStatic(
      { rawName: "Data Engineer", rawKeywords: "data engineer" },
      makeCtx({ existingRoles: fullActiveRoles }),
    );
    expect(limitHit.ok).toBe(false);
    if (!limitHit.ok) {
      expect(limitHit.reasons.some((r) => /25 role aktif/i.test(r))).toBe(true);
    }

    const valid = validateRoleProposalStatic(
      { rawName: "  Data Engineer ", rawKeywords: "data engineer, etl developer, Data Pipeline" },
      makeCtx(),
    );
    expect(valid).toEqual({
      ok: true,
      slug: "data-engineer",
      displayName: "Data Engineer",
      keywords: ["data engineer", "etl developer", "data pipeline"],
      queries: ["Data Engineer", "etl developer", "data pipeline"],
    });
  });

  it("Stage 2 queries up to 3 public sources, passes on whole-keyword match, rejects on verified 0-match, and passes unverified when all 3 fail", async () => {
    const requestedUrls: string[] = [];
    const matchFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      requestedUrls.push(url);
      if (url.includes("kalibrr.com")) {
        return Response.json({ jobs: [{ name: "Senior Data Engineer" }] }, { status: 200 });
      }
      if (url.includes("himalayas.app")) {
        return Response.json({ jobs: [{ title: "Analytics Lead" }] }, { status: 200 });
      }
      return Response.json({ jobs: [{ title: "Data Engineer (Remote)" }] }, { status: 200 });
    });

    const passRes = await checkRoleMarketAvailability(
      "Data Engineer",
      ["data engineer"],
      matchFetch as unknown as typeof fetch,
    );
    expect(requestedUrls).toHaveLength(3);
    expect(passRes.passed).toBe(true);
    expect(passRes.verified).toBe(true);
    expect(passRes.totalMatches).toBe(2);
    expect(formatMarketCheckSummary(passRes)).toContain("Ditemukan 2 loker cocok");

    // Whole-keyword check: "go developer" must NOT match "Django Developer"
    const zeroMatchFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("kalibrr.com")) {
        return Response.json({ jobs: [{ name: "Senior Django Developer" }] }, { status: 200 });
      }
      return Response.json({ jobs: [] }, { status: 200 });
    });

    const failRes = await checkRoleMarketAvailability(
      "Go Developer",
      ["go developer"],
      zeroMatchFetch as unknown as typeof fetch,
    );
    expect(failRes.passed).toBe(false);
    expect(failRes.verified).toBe(true);
    expect(failRes.totalMatches).toBe(0);
    expect(failRes.reason).toContain("belum ada loker berjudul itu di sumber publik");

    // All 3 sources fail/blocked/invalid JSON -> pass through flagged as tidak terverifikasi
    const allFailFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("kalibrr.com")) {
        return new Response("Forbidden", { status: 403 });
      }
      if (url.includes("himalayas.app")) {
        throw new Error("network timeout");
      }
      return new Response("not-json{", { status: 200 });
    });

    const unverifiedRes = await checkRoleMarketAvailability(
      "Data Engineer",
      ["data engineer"],
      allFailFetch as unknown as typeof fetch,
    );
    expect(unverifiedRes.passed).toBe(true);
    expect(unverifiedRes.verified).toBe(false);
    expect(unverifiedRes.totalMatches).toBe(0);
    expect(formatMarketCheckSummary(unverifiedRes).toLowerCase()).toContain("tidak terverifikasi");

    // HTTP 200 JSON lacking a `jobs` array (e.g. {"error": "rate limited"}) must also count as ok: false (unverified)
    const rateLimitedJsonFetch = vi.fn(async () =>
      Response.json({ error: "rate limited" }, { status: 200 }),
    );
    const rateLimitedRes = await checkRoleMarketAvailability(
      "Data Engineer",
      ["data engineer"],
      rateLimitedJsonFetch as unknown as typeof fetch,
    );
    expect(rateLimitedRes.passed).toBe(true);
    expect(rateLimitedRes.verified).toBe(false);
    expect(rateLimitedRes.sources.every((s) => s.ok === false)).toBe(true);
  });
});
