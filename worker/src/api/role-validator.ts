import { safeFetchText } from "./analyzer";
import type { RoleRow } from "../db/types";

export const MAX_ACTIVE_ROLES = 25;
export const MAX_PENDING_PER_USER = 3;
export const DEFAULT_PROPOSAL_PRIORITY = 55;

const ALLOWED_ROLE_NAME_RE = /^[A-Za-z0-9 /&+.-]+$/;
const ALLOWED_KEYWORD_RE = /^[A-Za-z0-9 /&+.#-]+$/;
const MARKET_FETCH_OPTS = {
  timeoutMs: 4000,
  maxBytes: 1_500_000,
  maxRedirects: 1,
} as const;

const GENERIC_SINGLE_WORDS = new Set([
  "engineer",
  "engineering",
  "developer",
  "dev",
  "coder",
  "manager",
  "management",
  "intern",
  "internship",
  "magang",
  "remote",
  "hybrid",
  "onsite",
  "wfh",
  "wfo",
  "job",
  "jobs",
  "loker",
  "lowongan",
  "kerja",
  "pekerjaan",
  "career",
  "karir",
  "senior",
  "junior",
  "mid",
  "lead",
  "staff",
  "principal",
  "head",
  "director",
  "specialist",
  "analyst",
  "designer",
  "architect",
  "consultant",
  "coordinator",
  "associate",
  "assistant",
  "officer",
  "executive",
  "admin",
  "administrator",
  "freelance",
  "contract",
  "fulltime",
  "parttime",
  "trainee",
  "graduate",
  "software",
  "tech",
  "digital",
  "it",
  "data",
  "product",
  "project",
  "business",
  "web",
  "mobile",
  "cloud",
]);

export interface RoleProposalStaticContext {
  existingRoles: RoleRow[];
  pendingSlugs: ReadonlySet<string>;
  userPendingCount: number;
}

export type RoleStaticValidationResult =
  | {
      ok: true;
      slug: string;
      displayName: string;
      keywords: string[];
      queries: string[];
    }
  | {
      ok: false;
      reasons: string[];
    };

export interface MarketSourceCheck {
  source: "kalibrr" | "himalayas" | "remotive";
  ok: boolean;
  checked: number;
  matches: number;
  error?: string;
}

export interface MarketCheckResult {
  passed: boolean;
  verified: boolean;
  query: string;
  totalMatches: number;
  sources: MarketSourceCheck[];
  reason?: string;
  note?: string;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function titleMatchesAnyKeyword(title: string, keywords: readonly string[]): boolean {
  const titleLower = title.trim().toLowerCase();
  if (!titleLower) return false;
  return keywords.some((kw) => {
    const cleaned = kw.trim().toLowerCase();
    if (!cleaned) return false;
    const re = new RegExp(`(?<![a-z0-9])${escapeRegExp(cleaned)}(?![a-z0-9])`, "i");
    return re.test(titleLower);
  });
}

function parseJsonStringArray(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed)
      ? parsed.filter((x): x is string => typeof x === "string")
      : [];
  } catch {
    return [];
  }
}

/** Derive a deterministic kebab-case role slug from display name. */
export function deriveRoleSlug(displayName: string): string {
  return displayName
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/** Stage 1 static pre-filter returning all validation errors at once. */
export function validateRoleProposalStatic(
  input: { rawName: string; rawKeywords: string },
  ctx: RoleProposalStaticContext,
): RoleStaticValidationResult {
  const reasons: string[] = [];
  const displayName = input.rawName.trim().replace(/\s+/g, " ");

  if (displayName.length < 3 || displayName.length > 40) {
    reasons.push("Nama role harus 3-40 karakter.");
  }
  if (displayName.length > 0 && !ALLOWED_ROLE_NAME_RE.test(displayName)) {
    reasons.push("Nama role hanya boleh berisi huruf, angka, spasi, dan karakter / & + . -.");
  }

  const slug = deriveRoleSlug(displayName);
  if (slug.length < 2) {
    reasons.push("Nama role harus menghasilkan slug huruf/angka minimal 2 karakter.");
  } else {
    const existingBySlug = ctx.existingRoles.find((r) => r.slug === slug);
    if (existingBySlug) {
      reasons.push(`Role dengan slug \`${slug}\` sudah ada (${existingBySlug.display_name}).`);
    } else if (ctx.pendingSlugs.has(slug)) {
      reasons.push(`Usulan role \`${slug}\` sedang menunggu persetujuan admin.`);
    }
  }

  const activeCount = ctx.existingRoles.filter((r) => r.is_active === 1).length;
  if (activeCount >= MAX_ACTIVE_ROLES) {
    reasons.push(`Jumlah maksimal ${MAX_ACTIVE_ROLES} role aktif (batas menu Discord) sudah tercapai.`);
  }

  if (ctx.userPendingCount >= MAX_PENDING_PER_USER) {
    reasons.push(`Batas maksimal ${MAX_PENDING_PER_USER} usulan pending per pengguna sudah tercapai.`);
  }

  const rawParts = input.rawKeywords
    .split(",")
    .map((k) => k.trim().replace(/\s+/g, " "))
    .filter((k) => k.length > 0);

  if (rawParts.length === 0) {
    reasons.push("Minimal 1 kata kunci wajib diisi (pisahkan dengan koma).");
  } else if (rawParts.length > 5) {
    reasons.push("Maksimal 5 kata kunci yang diperbolehkan.");
  }

  const normalizedKeywords: string[] = [];
  const seenKeywords = new Set<string>();
  let hasDuplicateKeyword = false;

  for (const part of rawParts) {
    const kw = part.toLowerCase();
    if (kw.length < 3 || kw.length > 40) {
      reasons.push(`Kata kunci "${part}" harus 3-40 karakter.`);
    }
    if (!ALLOWED_KEYWORD_RE.test(part)) {
      reasons.push(`Kata kunci "${part}" mengandung karakter tidak diizinkan.`);
    }
    if (!kw.includes(" ") && GENERIC_SINGLE_WORDS.has(kw)) {
      reasons.push(`Kata kunci "${part}" terlalu umum sebagai satu kata.`);
    }
    if (seenKeywords.has(kw)) {
      hasDuplicateKeyword = true;
    } else {
      seenKeywords.add(kw);
      normalizedKeywords.push(kw);
    }
  }

  if (hasDuplicateKeyword) {
    reasons.push("Terdapat kata kunci duplikat.");
  }

  if (normalizedKeywords.length > 0) {
    for (const existing of ctx.existingRoles) {
      const existingKws = new Set(
        parseJsonStringArray(existing.keywords_json).map((k) => k.trim().toLowerCase()),
      );
      if (
        existingKws.size > 0 &&
        normalizedKeywords.every((kw) => existingKws.has(kw))
      ) {
        reasons.push(`Semua kata kunci sudah tercakup oleh role ${existing.display_name}.`);
        break;
      }
    }
  }

  if (reasons.length > 0) {
    return { ok: false, reasons: [...new Set(reasons)] };
  }

  const queries: string[] = [];
  const seenQueries = new Set<string>();
  for (const candidate of [displayName, ...normalizedKeywords]) {
    const key = candidate.toLowerCase();
    if (!seenQueries.has(key)) {
      seenQueries.add(key);
      queries.push(candidate);
      if (queries.length >= 4) break;
    }
  }

  return {
    ok: true,
    slug,
    displayName,
    keywords: normalizedKeywords,
    queries,
  };
}

async function queryPublicMarketSource(
  source: MarketSourceCheck["source"],
  url: string,
  titleExtractor: (payload: Record<string, unknown>) => string[],
  keywords: readonly string[],
  fetchFn: typeof fetch,
): Promise<MarketSourceCheck> {
  const res = await safeFetchText(url, fetchFn, MARKET_FETCH_OPTS);
  if (!res.ok) {
    return { source, ok: false, checked: 0, matches: 0, error: res.reason };
  }
  if (res.status < 200 || res.status >= 300) {
    return { source, ok: false, checked: 0, matches: 0, error: `HTTP ${res.status}` };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(res.body);
  } catch {
    return { source, ok: false, checked: 0, matches: 0, error: "Invalid JSON" };
  }

  if (
    typeof parsed !== "object" ||
    parsed === null ||
    Array.isArray(parsed) ||
    !Array.isArray((parsed as Record<string, unknown>).jobs)
  ) {
    return { source, ok: false, checked: 0, matches: 0, error: "Unexpected response shape" };
  }

  const titles = titleExtractor(parsed as Record<string, unknown>);
  const matches = titles.filter((t) => titleMatchesAnyKeyword(t, keywords)).length;
  return { source, ok: true, checked: titles.length, matches };
}

function extractTitlesFromJobsArray(
  payload: Record<string, unknown>,
  titleKey: "name" | "title",
): string[] {
  const jobs = payload.jobs;
  if (!Array.isArray(jobs)) return [];
  const titles: string[] = [];
  for (const item of jobs) {
    if (typeof item === "object" && item !== null) {
      const val = (item as Record<string, unknown>)[titleKey];
      if (typeof val === "string" && val.trim().length > 0) {
        titles.push(val.trim());
      }
    }
  }
  return titles;
}

/** Stage 2 live market check (max 3 external fetches: Kalibrr, Himalayas, Remotive). */
export async function checkRoleMarketAvailability(
  displayName: string,
  keywords: readonly string[],
  fetchFn: typeof fetch = fetch,
): Promise<MarketCheckResult> {
  const query = keywords[0]?.trim() || displayName.trim();
  const encoded = encodeURIComponent(query);

  const sources = await Promise.all([
    queryPublicMarketSource(
      "kalibrr",
      `https://www.kalibrr.com/kjs/job_board/search?limit=15&offset=0&country=Indonesia&text=${encoded}`,
      (payload) => extractTitlesFromJobsArray(payload, "name"),
      keywords,
      fetchFn,
    ),
    queryPublicMarketSource(
      "himalayas",
      `https://himalayas.app/jobs/api/search?q=${encoded}&limit=15`,
      (payload) => extractTitlesFromJobsArray(payload, "title"),
      keywords,
      fetchFn,
    ),
    queryPublicMarketSource(
      "remotive",
      `https://remotive.com/api/remote-jobs?search=${encoded}&limit=15`,
      (payload) => extractTitlesFromJobsArray(payload, "title"),
      keywords,
      fetchFn,
    ),
  ]);

  const anyOk = sources.some((s) => s.ok);
  const totalMatches = sources.reduce((sum, s) => sum + s.matches, 0);

  if (totalMatches > 0) {
    return {
      passed: true,
      verified: true,
      query,
      totalMatches,
      sources,
    };
  }

  if (anyOk) {
    const responded = sources
      .filter((s) => s.ok)
      .map((s) => `${s.source} (${s.checked} dicek)`)
      .join(", ");
    return {
      passed: false,
      verified: true,
      query,
      totalMatches: 0,
      sources,
      reason: `belum ada loker berjudul itu di sumber publik (${responded}).`,
    };
  }

  return {
    passed: true,
    verified: false,
    query,
    totalMatches: 0,
    sources,
    note: "Cek pasar tidak terverifikasi (semua sumber publik gagal diakses/dibatasi); diteruskan ke admin.",
  };
}

/** Format compact, emoji-free market check summary for Discord embeds. */
export function formatMarketCheckSummary(result: MarketCheckResult): string {
  const breakdown = result.sources
    .map((s) => (s.ok ? `${s.source}: ${s.matches}/${s.checked}` : `${s.source}: gagal`))
    .join(" | ");
  if (!result.verified) {
    return `Tidak terverifikasi (${breakdown})`;
  }
  return `Ditemukan ${result.totalMatches} loker cocok (${breakdown})`;
}
