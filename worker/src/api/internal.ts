import { todayWibIso } from "../db/queries";
import type {
  EmploymentType,
  Env,
  RoleRow,
  Seniority,
  SourceLogStatus,
  SourceRegistryRow,
  WorkMode,
} from "../db/types";

const MAX_D1_BATCH_SIZE = 50;
const MAX_SQL_IN_PARAMS = 80;
const LOCAL_CATCHUP_ROLE_CAP = 10;
const MAX_REQUIREMENTS_EXCERPT_LEN = 1500;

const VALID_WORK_MODES: ReadonlySet<WorkMode> = new Set([
  "remote",
  "hybrid",
  "onsite",
  "unknown",
]);
const VALID_EMPLOYMENT_TYPES: ReadonlySet<EmploymentType> = new Set([
  "full_time",
  "contract",
  "freelance",
  "internship",
  "unknown",
]);
const VALID_SENIORITIES: ReadonlySet<Seniority> = new Set([
  "intern",
  "junior",
  "mid",
  "senior",
  "lead_plus",
  "unknown",
]);
const VALID_SOURCE_LOG_STATUSES: ReadonlySet<SourceLogStatus> = new Set([
  "ok",
  "blocked",
  "timeout",
  "error",
  "ok_local_catchup",
]);

export interface DailyAnnouncementSummary {
  runDate: string;
  totalNewJobs: number;
  roleCounts: Array<{ roleSlug: string; displayName: string; count: number }>;
}

export interface InternalRequestDeps {
  announceFn?: (env: Env, summary: DailyAnnouncementSummary) => Promise<number>;
}

interface SeedRoleInput {
  slug: string;
  display_name: string;
  keywords: string[];
  exclude_keywords: string[];
  queries: string[];
  sort_order: number;
  priority: number;
}

interface SeedSourceInput {
  adapter: string;
  slug_or_key: string;
  display_name: string;
  tier: 1 | 2;
  config: Record<string, unknown>;
  is_active: number;
}

interface IngestJobInput {
  id: string;
  role_slug: string;
  source: string;
  company: string;
  title: string;
  location: string;
  work_mode: WorkMode;
  employment_type: EmploymentType;
  seniority: Seniority;
  exp_min_years: number | null;
  exp_max_years: number | null;
  exp_label: string;
  estimated_monthly_idr: number | null;
  salary_display: string;
  requirements_excerpt: string;
  apply_url: string;
  normalized_url: string;
  fingerprint: string;
  date_posted: string | null;
}

interface IngestSourceLogInput {
  role_slug: string;
  source_name: string;
  tier: number;
  status: SourceLogStatus;
  raw_fetched: number;
  matched_role: number;
  dedup_skipped: number;
  newly_added: number;
  needs_local_catchup: number;
  error_summary: string | null;
}

interface ApiRole {
  slug: string;
  display_name: string;
  keywords: string[];
  exclude_keywords: string[];
  queries: string[];
  sort_order: number;
  priority: number;
}

interface ApiSource {
  id: number;
  adapter: string;
  slug_or_key: string;
  display_name: string;
  tier: 1 | 2;
  config: Record<string, unknown>;
}

type SubtleWithTimingSafe = SubtleCrypto & {
  timingSafeEqual?: (a: BufferSource, b: BufferSource) => boolean;
};

function jsonResponse(data: unknown, status = 200, extraHeaders?: HeadersInit): Response {
  return Response.json(data, { status, headers: extraHeaders });
}

function nowUtcIso(): string {
  return new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isValidIsoDate(raw: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) return false;
  const [year, month, day] = raw.split("-").map(Number);
  const dt = new Date(Date.UTC(year, month - 1, day));
  return (
    dt.getUTCFullYear() === year &&
    dt.getUTCMonth() === month - 1 &&
    dt.getUTCDate() === day
  );
}

function chunkArray<T>(items: readonly T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

async function runBatched(
  db: D1Database,
  statements: D1PreparedStatement[],
): Promise<D1Result[]> {
  const results: D1Result[] = [];
  for (const chunk of chunkArray(statements, MAX_D1_BATCH_SIZE)) {
    const chunkResults = await db.batch(chunk);
    results.push(...chunkResults);
  }
  return results;
}

function safeParseJson<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function parseStringArray(value: unknown, fieldName: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new Error(`Invalid ${fieldName}: expected string[]`);
  }
  return value;
}

function parseEnum<T extends string>(
  value: unknown,
  allowed: ReadonlySet<T>,
  fallback: T,
  fieldName: string,
): T {
  if (value === undefined || value === null) return fallback;
  if (typeof value === "string" && allowed.has(value as T)) {
    return value as T;
  }
  throw new Error(`Invalid ${fieldName}: ${String(value)}`);
}

function toNonNegInt(value: unknown, fallback = 0): number {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`Invalid integer value: ${String(value)}`);
  }
  return Math.max(0, Math.floor(value));
}

function toNullableInt(value: unknown, fieldName: string): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`Invalid ${fieldName}: expected number | null`);
  }
  return Math.floor(value);
}

async function verifyBearerToken(req: Request, expectedToken: string): Promise<boolean> {
  if (typeof expectedToken !== "string" || expectedToken.length === 0) {
    return false;
  }
  const authHeader = req.headers.get("Authorization");
  if (!authHeader || !/^Bearer\s+/i.test(authHeader)) {
    return false;
  }
  const providedToken = authHeader.replace(/^Bearer\s+/i, "");
  if (providedToken.length === 0) {
    return false;
  }

  const encoder = new TextEncoder();
  const [providedHash, expectedHash] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(providedToken)),
    crypto.subtle.digest("SHA-256", encoder.encode(expectedToken)),
  ]);

  const subtle = crypto.subtle as SubtleWithTimingSafe;
  if (typeof subtle.timingSafeEqual === "function") {
    return subtle.timingSafeEqual(providedHash, expectedHash);
  }

  // Fallback for Node test runtime where WebCrypto subtle.timingSafeEqual is absent.
  const a = new Uint8Array(providedHash);
  const b = new Uint8Array(expectedHash);
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a[i]! ^ b[i]!;
  }
  return diff === 0;
}

function formatRoles(rows: RoleRow[]): ApiRole[] {
  return rows.map((row) => ({
    slug: row.slug,
    display_name: row.display_name,
    keywords: safeParseJson<string[]>(row.keywords_json, []),
    exclude_keywords: safeParseJson<string[]>(row.exclude_keywords_json, []),
    queries: safeParseJson<string[]>(row.queries_json, []),
    sort_order: Number(row.sort_order ?? 0),
    priority: Number(row.priority ?? 50),
  }));
}

function formatSources(rows: SourceRegistryRow[]): ApiSource[] {
  return rows.map((row) => ({
    id: row.id,
    adapter: row.adapter,
    slug_or_key: row.slug_or_key,
    display_name: row.display_name,
    tier: row.tier,
    config: safeParseJson<Record<string, unknown>>(row.config_json, {}),
  }));
}

async function loadActiveSnapshot(
  db: D1Database,
  extraStatements: D1PreparedStatement[] = [],
): Promise<{
  roles: ApiRole[];
  sources: ApiSource[];
  seen_hashes: string[];
  extraResults: D1Result[];
}> {
  const baseStatements = [
    db.prepare(
      `SELECT slug, display_name, keywords_json, exclude_keywords_json, queries_json, is_active, sort_order, priority
       FROM roles
       WHERE is_active = 1
       ORDER BY priority ASC, sort_order ASC, slug ASC`,
    ),
    db.prepare(
      `SELECT id, adapter, slug_or_key, display_name, tier, config_json, is_active, added_by, created_at
       FROM sources_registry
       WHERE is_active = 1
       ORDER BY tier ASC, id ASC`,
    ),
    db.prepare("SELECT hash_key FROM seen_fingerprints ORDER BY hash_key ASC"),
  ];

  const results = await db.batch([...baseStatements, ...extraStatements]);
  const [rolesRes, sourcesRes, seenRes, ...extraResults] = results;

  return {
    roles: formatRoles(rolesRes!.results as unknown as RoleRow[]),
    sources: formatSources(sourcesRes!.results as unknown as SourceRegistryRow[]),
    seen_hashes: (seenRes!.results as Array<{ hash_key: string }>).map((r) => r.hash_key),
    extraResults,
  };
}

function parseSeedBody(raw: unknown): { roles: SeedRoleInput[]; sources: SeedSourceInput[] } {
  if (!isPlainObject(raw) || (raw.roles === undefined && raw.sources === undefined)) {
    throw new Error("Request body must contain roles and/or sources arrays");
  }
  if (raw.roles !== undefined && !Array.isArray(raw.roles)) {
    throw new Error("roles must be an array");
  }
  if (raw.sources !== undefined && !Array.isArray(raw.sources)) {
    throw new Error("sources must be an array");
  }

  const roles: SeedRoleInput[] = (raw.roles ?? []).map((item, idx) => {
    if (!isPlainObject(item)) {
      throw new Error(`roles[${idx}] must be an object`);
    }
    if (!isNonEmptyString(item.slug) || !isNonEmptyString(item.display_name)) {
      throw new Error(`roles[${idx}] requires non-empty slug and display_name`);
    }
    return {
      slug: item.slug.trim(),
      display_name: item.display_name.trim(),
      keywords: parseStringArray(item.keywords, `roles[${idx}].keywords`),
      exclude_keywords: parseStringArray(item.exclude_keywords, `roles[${idx}].exclude_keywords`),
      queries: parseStringArray(item.queries, `roles[${idx}].queries`),
      sort_order:
        item.sort_order === undefined
          ? 0
          : toNullableInt(item.sort_order, `roles[${idx}].sort_order`) ?? 0,
      priority: toNonNegInt(item.priority, 50),
    };
  });

  const sources: SeedSourceInput[] = (raw.sources ?? []).map((item, idx) => {
    if (!isPlainObject(item)) {
      throw new Error(`sources[${idx}] must be an object`);
    }
    if (
      !isNonEmptyString(item.adapter) ||
      !isNonEmptyString(item.slug_or_key) ||
      !isNonEmptyString(item.display_name)
    ) {
      throw new Error(`sources[${idx}] requires adapter, slug_or_key, and display_name`);
    }
    if (item.tier !== 1 && item.tier !== 2) {
      throw new Error(`sources[${idx}].tier must be 1 or 2`);
    }
    if (item.config !== undefined && !isPlainObject(item.config)) {
      throw new Error(`sources[${idx}].config must be an object`);
    }
    let isActive = 1;
    if (item.is_active !== undefined) {
      if (typeof item.is_active === "boolean") {
        isActive = item.is_active ? 1 : 0;
      } else if (item.is_active === 0 || item.is_active === 1) {
        isActive = item.is_active;
      } else {
        throw new Error(`sources[${idx}].is_active must be boolean or 0/1`);
      }
    }
    return {
      adapter: item.adapter.trim(),
      slug_or_key: item.slug_or_key.trim(),
      display_name: item.display_name.trim(),
      tier: item.tier,
      config: item.config ?? {},
      is_active: isActive,
    };
  });

  return { roles, sources };
}

function parseIngestBody(raw: unknown): {
  runDate: string;
  runMode: "cloud" | "local_catchup";
  force: boolean;
  jobs: IngestJobInput[];
  sourceLogs: IngestSourceLogInput[];
} {
  if (!isPlainObject(raw)) {
    throw new Error("Request body must be a JSON object");
  }
  if (typeof raw.run_date !== "string" || !isValidIsoDate(raw.run_date)) {
    throw new Error("Invalid run_date; expected YYYY-MM-DD");
  }
  if (raw.run_mode !== "cloud" && raw.run_mode !== "local_catchup") {
    throw new Error("Invalid run_mode; expected 'cloud' or 'local_catchup'");
  }
  if (!Array.isArray(raw.jobs)) {
    throw new Error("jobs must be an array");
  }
  if (!Array.isArray(raw.source_logs)) {
    throw new Error("source_logs must be an array");
  }

  const jobs: IngestJobInput[] = raw.jobs.map((item, idx) => {
    if (!isPlainObject(item)) {
      throw new Error(`jobs[${idx}] must be an object`);
    }
    const requiredStrings = [
      "id",
      "role_slug",
      "source",
      "company",
      "title",
      "apply_url",
      "normalized_url",
      "fingerprint",
    ] as const;
    for (const key of requiredStrings) {
      if (!isNonEmptyString(item[key])) {
        throw new Error(`jobs[${idx}].${key} must be a non-empty string`);
      }
    }
    if (item.date_posted !== undefined && item.date_posted !== null && typeof item.date_posted !== "string") {
      throw new Error(`jobs[${idx}].date_posted must be string | null`);
    }
    return {
      id: (item.id as string).trim(),
      role_slug: (item.role_slug as string).trim(),
      source: (item.source as string).trim(),
      company: (item.company as string).trim(),
      title: (item.title as string).trim(),
      location: typeof item.location === "string" ? item.location : "",
      work_mode: parseEnum(item.work_mode, VALID_WORK_MODES, "unknown", `jobs[${idx}].work_mode`),
      employment_type: parseEnum(
        item.employment_type,
        VALID_EMPLOYMENT_TYPES,
        "unknown",
        `jobs[${idx}].employment_type`,
      ),
      seniority: parseEnum(item.seniority, VALID_SENIORITIES, "unknown", `jobs[${idx}].seniority`),
      exp_min_years: toNullableInt(item.exp_min_years, `jobs[${idx}].exp_min_years`),
      exp_max_years: toNullableInt(item.exp_max_years, `jobs[${idx}].exp_max_years`),
      exp_label: typeof item.exp_label === "string" ? item.exp_label : "Tidak dicantumkan",
      estimated_monthly_idr: toNullableInt(
        item.estimated_monthly_idr,
        `jobs[${idx}].estimated_monthly_idr`,
      ),
      salary_display: typeof item.salary_display === "string" ? item.salary_display : "Undisclosed",
      requirements_excerpt:
        typeof item.requirements_excerpt === "string"
          ? item.requirements_excerpt.slice(0, MAX_REQUIREMENTS_EXCERPT_LEN)
          : "",
      apply_url: (item.apply_url as string).trim(),
      normalized_url: (item.normalized_url as string).trim(),
      fingerprint: (item.fingerprint as string).trim(),
      date_posted: (item.date_posted as string | null | undefined) ?? null,
    };
  });

  const sourceLogs: IngestSourceLogInput[] = raw.source_logs.map((item, idx) => {
    if (!isPlainObject(item)) {
      throw new Error(`source_logs[${idx}] must be an object`);
    }
    if (!isNonEmptyString(item.role_slug) || !isNonEmptyString(item.source_name)) {
      throw new Error(`source_logs[${idx}] requires role_slug and source_name`);
    }
    const status = parseEnum(
      item.status,
      VALID_SOURCE_LOG_STATUSES,
      "ok",
      `source_logs[${idx}].status`,
    );
    if (
      item.error_summary !== undefined &&
      item.error_summary !== null &&
      typeof item.error_summary !== "string"
    ) {
      throw new Error(`source_logs[${idx}].error_summary must be string | null`);
    }
    return {
      role_slug: (item.role_slug as string).trim(),
      source_name: (item.source_name as string).trim(),
      tier: item.tier === 2 ? 2 : 1,
      status,
      raw_fetched: toNonNegInt(item.raw_fetched),
      matched_role: toNonNegInt(item.matched_role),
      dedup_skipped: toNonNegInt(item.dedup_skipped),
      newly_added: toNonNegInt(item.newly_added),
      needs_local_catchup: item.needs_local_catchup ? 1 : 0,
      error_summary: (item.error_summary as string | null | undefined) ?? null,
    };
  });

  return { runDate: raw.run_date, runMode: raw.run_mode, force: raw.force === true, jobs, sourceLogs };
}

function makeSeenKeys(job: Pick<IngestJobInput, "role_slug" | "normalized_url" | "fingerprint">): {
  urlKey: string;
  fpKey: string;
} {
  return {
    urlKey: `url::${job.role_slug}::${job.normalized_url}`,
    fpKey: `fp::${job.role_slug}::${job.fingerprint}`,
  };
}

function buildInSelectStatements(
  db: D1Database,
  sqlPrefix: string,
  values: Iterable<string>,
): D1PreparedStatement[] {
  const uniqueValues = [...new Set(values)];
  return chunkArray(uniqueValues, MAX_SQL_IN_PARAMS).map((chunk) => {
    const placeholders = chunk.map(() => "?").join(", ");
    return db.prepare(`${sqlPrefix} (${placeholders})`).bind(...chunk);
  });
}

async function loadExistingDedupState(
  db: D1Database,
  jobs: IngestJobInput[],
): Promise<{
  seenKeys: Set<string>;
  jobIds: Set<string>;
  jobUrlPairs: Set<string>;
  jobFpPairs: Set<string>;
}> {
  if (jobs.length === 0) {
    return {
      seenKeys: new Set(),
      jobIds: new Set(),
      jobUrlPairs: new Set(),
      jobFpPairs: new Set(),
    };
  }

  const candidateSeenKeys: string[] = [];
  const candidateIds: string[] = [];
  const candidateUrls: string[] = [];
  const candidateFps: string[] = [];

  for (const job of jobs) {
    const { urlKey, fpKey } = makeSeenKeys(job);
    candidateSeenKeys.push(urlKey, fpKey);
    candidateIds.push(job.id);
    candidateUrls.push(job.normalized_url);
    candidateFps.push(job.fingerprint);
  }

  const seenStmts = buildInSelectStatements(
    db,
    "SELECT hash_key FROM seen_fingerprints WHERE hash_key IN",
    candidateSeenKeys,
  );
  const idStmts = buildInSelectStatements(db, "SELECT id FROM jobs WHERE id IN", candidateIds);
  const urlStmts = buildInSelectStatements(
    db,
    "SELECT role_slug, normalized_url FROM jobs WHERE normalized_url IN",
    candidateUrls,
  );
  const fpStmts = buildInSelectStatements(
    db,
    "SELECT role_slug, fingerprint FROM jobs WHERE fingerprint IN",
    candidateFps,
  );

  // Batch all pre-checks together to minimize D1 roundtrips while staying under param & batch limits.
  const allResults = await runBatched(db, [...seenStmts, ...idStmts, ...urlStmts, ...fpStmts]);
  let offset = 0;
  const takeRows = <T>(count: number): T[] => {
    const slice = allResults.slice(offset, offset + count);
    offset += count;
    return slice.flatMap((r) => r.results as T[]);
  };

  const seenRows = takeRows<{ hash_key: string }>(seenStmts.length);
  const idRows = takeRows<{ id: string }>(idStmts.length);
  const urlRows = takeRows<{ role_slug: string; normalized_url: string }>(urlStmts.length);
  const fpRows = takeRows<{ role_slug: string; fingerprint: string }>(fpStmts.length);

  return {
    seenKeys: new Set(seenRows.map((r) => r.hash_key)),
    jobIds: new Set(idRows.map((r) => r.id)),
    jobUrlPairs: new Set(urlRows.map((r) => `${r.role_slug}::${r.normalized_url}`)),
    jobFpPairs: new Set(fpRows.map((r) => `${r.role_slug}::${r.fingerprint}`)),
  };
}

async function loadCatchupCountsByRole(
  db: D1Database,
  runDate: string,
): Promise<Map<string, number>> {
  const res = await db
    .prepare(
      `SELECT role_slug, COUNT(*) AS cnt
       FROM jobs
       WHERE date_found = ? AND ingest_mode = 'local_catchup'
       GROUP BY role_slug`,
    )
    .bind(runDate)
    .all<{ role_slug: string; cnt: number }>();

  const counts = new Map<string, number>();
  for (const row of res.results) {
    counts.set(row.role_slug, Number(row.cnt));
  }
  return counts;
}

async function buildAnnouncementSummary(
  db: D1Database,
  runDate: string,
): Promise<DailyAnnouncementSummary> {
  const [rolesRes, countsRes] = await db.batch([
    db.prepare(
      `SELECT slug, display_name
       FROM roles
       WHERE is_active = 1
       ORDER BY sort_order ASC, slug ASC`,
    ),
    db
      .prepare(
        `SELECT role_slug, COUNT(*) AS cnt
         FROM jobs
         WHERE date_found = ? AND ingest_mode = 'cloud' AND approval_status = 'approved'
         GROUP BY role_slug`,
      )
      .bind(runDate),
  ]);

  const countsMap = new Map<string, number>();
  let totalNewJobs = 0;
  for (const row of countsRes!.results as Array<{ role_slug: string; cnt: number }>) {
    const count = Number(row.cnt);
    countsMap.set(row.role_slug, count);
    totalNewJobs += count;
  }

  const roleCounts: DailyAnnouncementSummary["roleCounts"] = [];
  const seenSlugs = new Set<string>();

  for (const role of rolesRes!.results as Array<{ slug: string; display_name: string }>) {
    seenSlugs.add(role.slug);
    roleCounts.push({
      roleSlug: role.slug,
      displayName: role.display_name,
      count: countsMap.get(role.slug) ?? 0,
    });
  }

  // Fallback for jobs whose role_slug is not present in roles table (e.g. direct ingest tests).
  for (const [roleSlug, count] of countsMap.entries()) {
    if (!seenSlugs.has(roleSlug)) {
      roleCounts.push({ roleSlug, displayName: roleSlug, count });
    }
  }

  return { runDate, totalNewJobs, roleCounts };
}

function buildSourceLogStatement(
  db: D1Database,
  runDate: string,
  runMode: "cloud" | "local_catchup",
  now: string,
  log: IngestSourceLogInput,
): D1PreparedStatement {
  const isCatchup = runMode === "local_catchup";
  const succeeded = log.status === "ok" || log.status === "ok_local_catchup";
  const storedStatus: SourceLogStatus = isCatchup && succeeded ? "ok_local_catchup" : log.status;
  const needsCatchup = isCatchup && succeeded ? 0 : log.needs_local_catchup;

  const counterUpdateSql = isCatchup
    ? `raw_fetched = daily_source_logs.raw_fetched + excluded.raw_fetched,
       matched_role = daily_source_logs.matched_role + excluded.matched_role,
       dedup_skipped = daily_source_logs.dedup_skipped + excluded.dedup_skipped,
       newly_added = daily_source_logs.newly_added + excluded.newly_added,`
    : `raw_fetched = excluded.raw_fetched,
       matched_role = excluded.matched_role,
       dedup_skipped = excluded.dedup_skipped,
       newly_added = excluded.newly_added,`;

  return db
    .prepare(
      `INSERT INTO daily_source_logs (
         run_date, role_slug, source_name, tier, status,
         raw_fetched, matched_role, dedup_skipped, newly_added, needs_local_catchup, error_summary, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(run_date, role_slug, source_name) DO UPDATE SET
         tier = excluded.tier,
         status = excluded.status,
         ${counterUpdateSql}
         needs_local_catchup = excluded.needs_local_catchup,
         error_summary = excluded.error_summary,
         updated_at = excluded.updated_at`,
    )
    .bind(
      runDate,
      log.role_slug,
      log.source_name,
      log.tier,
      storedStatus,
      log.raw_fetched,
      log.matched_role,
      log.dedup_skipped,
      log.newly_added,
      needsCatchup,
      log.error_summary,
      now,
    );
}

async function handleGetSources(req: Request, db: D1Database): Promise<Response> {
  const url = new URL(req.url);
  const rawDate = url.searchParams.get("date");
  const runDate = rawDate === null ? todayWibIso() : rawDate;
  if (!isValidIsoDate(runDate)) {
    return jsonResponse({ error: "Invalid date parameter; expected YYYY-MM-DD" }, 400);
  }

  const cloudDoneStmt = db
    .prepare("SELECT 1 AS completed FROM daily_runs WHERE run_date = ? AND run_mode = 'cloud' LIMIT 1")
    .bind(runDate);
  const { roles, sources, seen_hashes, extraResults } = await loadActiveSnapshot(db, [cloudDoneStmt]);
  const cloudRunCompletedToday = (extraResults[0]?.results.length ?? 0) > 0;

  return jsonResponse({
    run_date: runDate,
    cloud_run_completed_today: cloudRunCompletedToday,
    roles,
    sources,
    seen_hashes,
  });
}

async function handleSeed(req: Request, db: D1Database): Promise<Response> {
  let raw: unknown;
  try {
    raw = await req.json();
  } catch {
    return jsonResponse({ error: "Invalid JSON body" }, 400);
  }

  let parsed: { roles: SeedRoleInput[]; sources: SeedSourceInput[] };
  try {
    parsed = parseSeedBody(raw);
  } catch (err) {
    return jsonResponse({ error: (err as Error).message }, 400);
  }

  const statements: D1PreparedStatement[] = [];
  for (const role of parsed.roles) {
    statements.push(
      db
        .prepare(
          `INSERT INTO roles (
             slug, display_name, keywords_json, exclude_keywords_json, queries_json, is_active, sort_order, priority
           ) VALUES (?, ?, ?, ?, ?, 1, ?, ?)
           ON CONFLICT(slug) DO UPDATE SET
             display_name = excluded.display_name,
             keywords_json = excluded.keywords_json,
             exclude_keywords_json = excluded.exclude_keywords_json,
             queries_json = excluded.queries_json,
             sort_order = excluded.sort_order`,
        )
        .bind(
          role.slug,
          role.display_name,
          JSON.stringify(role.keywords),
          JSON.stringify(role.exclude_keywords),
          JSON.stringify(role.queries),
          role.sort_order,
          role.priority,
        ),
    );
  }

  for (const source of parsed.sources) {
    statements.push(
      db
        .prepare(
          `INSERT INTO sources_registry (
             adapter, slug_or_key, display_name, tier, config_json, is_active, added_by
           ) VALUES (?, ?, ?, ?, ?, ?, 'seed')
           ON CONFLICT(adapter, slug_or_key) DO UPDATE SET
             display_name = excluded.display_name,
             tier = excluded.tier,
             config_json = excluded.config_json,
             is_active = excluded.is_active`,
        )
        .bind(
          source.adapter,
          source.slug_or_key,
          source.display_name,
          source.tier,
          JSON.stringify(source.config),
          source.is_active,
        ),
    );
  }

  await runBatched(db, statements);
  return jsonResponse({
    seeded_roles: parsed.roles.length,
    seeded_sources: parsed.sources.length,
  });
}

async function handleGetPendingCatchup(req: Request, db: D1Database): Promise<Response> {
  const url = new URL(req.url);
  const rawDate = url.searchParams.get("date");
  const runDate = rawDate === null ? todayWibIso() : rawDate;
  if (!isValidIsoDate(runDate)) {
    return jsonResponse({ error: "Invalid date parameter; expected YYYY-MM-DD" }, 400);
  }

  const pendingStmt = db
    .prepare(
      `SELECT DISTINCT source_name
       FROM daily_source_logs
       WHERE run_date = ? AND needs_local_catchup = 1
       ORDER BY source_name ASC`,
    )
    .bind(runDate);

  const { roles, sources, seen_hashes, extraResults } = await loadActiveSnapshot(db, [pendingStmt]);
  const pendingRows = extraResults[0]!.results as Array<{ source_name: string }>;

  return jsonResponse({
    run_date: runDate,
    pending_sources: pendingRows.map((r) => r.source_name),
    sources,
    roles,
    seen_hashes,
  });
}

async function handleIngest(
  req: Request,
  env: Env,
  deps?: InternalRequestDeps,
): Promise<Response> {
  let raw: unknown;
  try {
    raw = await req.json();
  } catch {
    return jsonResponse({ error: "Invalid JSON body" }, 400);
  }

  let parsed: ReturnType<typeof parseIngestBody>;
  try {
    parsed = parseIngestBody(raw);
  } catch (err) {
    return jsonResponse({ error: (err as Error).message }, 400);
  }

  const { runDate, runMode, force, jobs, sourceLogs } = parsed;
  if (runMode === "cloud" && !force) {
    const existingCloudRun = await env.DB.prepare(
      "SELECT 1 AS completed FROM daily_runs WHERE run_date = ? AND run_mode = 'cloud' LIMIT 1",
    )
      .bind(runDate)
      .first();
    if (existingCloudRun) {
      return jsonResponse({
        inserted_jobs: 0,
        dedup_skipped: 0,
        announced_guilds: 0,
        skipped: true,
        reason: "already_completed_today",
      });
    }
  }

  const now = nowUtcIso();

  const existing = await loadExistingDedupState(env.DB, jobs);
  const catchupCounts =
    runMode === "local_catchup" ? await loadCatchupCountsByRole(env.DB, runDate) : new Map<string, number>();

  const batchSeenIds = new Set<string>();
  const batchSeenUrlKeys = new Set<string>();
  const batchSeenFpKeys = new Set<string>();

  const jobsToInsert: IngestJobInput[] = [];
  const fpsToUpsert = new Map<string, string>();
  let dedupSkipped = 0;

  for (const job of jobs) {
    const { urlKey, fpKey } = makeSeenKeys(job);
    const urlPair = `${job.role_slug}::${job.normalized_url}`;
    const fpPair = `${job.role_slug}::${job.fingerprint}`;

    const isDup =
      existing.seenKeys.has(urlKey) ||
      existing.seenKeys.has(fpKey) ||
      existing.jobIds.has(job.id) ||
      existing.jobUrlPairs.has(urlPair) ||
      existing.jobFpPairs.has(fpPair) ||
      batchSeenIds.has(job.id) ||
      batchSeenUrlKeys.has(urlKey) ||
      batchSeenFpKeys.has(fpKey);

    if (isDup) {
      dedupSkipped += 1;
      fpsToUpsert.set(urlKey, job.role_slug);
      fpsToUpsert.set(fpKey, job.role_slug);
      continue;
    }

    if (runMode === "local_catchup") {
      const currentForRole = catchupCounts.get(job.role_slug) ?? 0;
      if (currentForRole >= LOCAL_CATCHUP_ROLE_CAP) {
        // Overflow beyond +10/role is neither inserted nor marked seen so it stays eligible next run.
        continue;
      }
      catchupCounts.set(job.role_slug, currentForRole + 1);
    }

    batchSeenIds.add(job.id);
    batchSeenUrlKeys.add(urlKey);
    batchSeenFpKeys.add(fpKey);
    jobsToInsert.push(job);
    fpsToUpsert.set(urlKey, job.role_slug);
    fpsToUpsert.set(fpKey, job.role_slug);
  }

  const jobStatements = jobsToInsert.map((job) =>
    env.DB.prepare(
      `INSERT OR IGNORE INTO jobs (
         id, role_slug, source, company, title, location,
         work_mode, employment_type, seniority,
         exp_min_years, exp_max_years, exp_label,
         estimated_monthly_idr, salary_display, requirements_excerpt,
         apply_url, normalized_url, fingerprint,
         date_posted, date_found, ingest_mode, approval_status, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'approved', ?)`,
    ).bind(
      job.id,
      job.role_slug,
      job.source,
      job.company,
      job.title,
      job.location,
      job.work_mode,
      job.employment_type,
      job.seniority,
      job.exp_min_years,
      job.exp_max_years,
      job.exp_label,
      job.estimated_monthly_idr,
      job.salary_display,
      job.requirements_excerpt,
      job.apply_url,
      job.normalized_url,
      job.fingerprint,
      job.date_posted,
      runDate,
      runMode,
      now,
    ),
  );

  const jobResults = await runBatched(env.DB, jobStatements);
  let insertedJobs = 0;
  for (const res of jobResults) {
    const changes = res.meta.changes ?? 0;
    insertedJobs += changes;
  }
  if (insertedJobs < jobsToInsert.length) {
    dedupSkipped += jobsToInsert.length - insertedJobs;
  }

  const metadataStatements: D1PreparedStatement[] = [];
  for (const [hashKey, roleSlug] of fpsToUpsert.entries()) {
    metadataStatements.push(
      env.DB.prepare(
        `INSERT INTO seen_fingerprints (hash_key, role_slug, first_seen_date, last_seen_date)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(hash_key) DO UPDATE SET
           last_seen_date = MAX(seen_fingerprints.last_seen_date, excluded.last_seen_date)`,
      ).bind(hashKey, roleSlug, runDate, runDate),
    );
  }

  for (const log of sourceLogs) {
    metadataStatements.push(buildSourceLogStatement(env.DB, runDate, runMode, now, log));
  }

  metadataStatements.push(
    env.DB.prepare(
      `INSERT INTO daily_runs (run_date, run_mode, started_at, finished_at, total_new_jobs, announced_at)
       VALUES (?, ?, ?, ?, ?, NULL)
       ON CONFLICT(run_date, run_mode) DO UPDATE SET
         finished_at = excluded.finished_at,
         total_new_jobs = daily_runs.total_new_jobs + excluded.total_new_jobs`,
    ).bind(runDate, runMode, now, now, insertedJobs),
  );

  await runBatched(env.DB, metadataStatements);

  let announcedGuilds = 0;
  if (runMode === "cloud" && deps?.announceFn) {
    const claimRes = await env.DB.prepare(
      `UPDATE daily_runs
       SET announced_at = ?
       WHERE run_date = ? AND run_mode = 'cloud' AND announced_at IS NULL`,
    )
      .bind(now, runDate)
      .run();

    if ((claimRes.meta.changes ?? 0) > 0) {
      const summary = await buildAnnouncementSummary(env.DB, runDate);
      try {
        announcedGuilds = await deps.announceFn(env, summary);
      } catch (err) {
        await env.DB.prepare(
          "UPDATE daily_runs SET announced_at = NULL WHERE run_date = ? AND run_mode = 'cloud'",
        )
          .bind(runDate)
          .run();
        throw err;
      }
    }
  }

  return jsonResponse({
    inserted_jobs: insertedJobs,
    dedup_skipped: dedupSkipped,
    announced_guilds: announcedGuilds,
  });
}

/** Route and handle authenticated `/api/internal/*` requests from the Python scraper. */
export async function handleInternalRequest(
  req: Request,
  env: Env,
  deps?: InternalRequestDeps,
): Promise<Response> {
  if (!(await verifyBearerToken(req, env.INTERNAL_API_TOKEN))) {
    return jsonResponse({ error: "Unauthorized" }, 401);
  }

  const { pathname } = new URL(req.url);

  if (pathname === "/api/internal/sources") {
    if (req.method !== "GET") {
      return jsonResponse({ error: "Method not allowed" }, 405, { Allow: "GET" });
    }
    return handleGetSources(req, env.DB);
  }

  if (pathname === "/api/internal/seed") {
    if (req.method !== "POST") {
      return jsonResponse({ error: "Method not allowed" }, 405, { Allow: "POST" });
    }
    return handleSeed(req, env.DB);
  }

  if (pathname === "/api/internal/ingest") {
    if (req.method !== "POST") {
      return jsonResponse({ error: "Method not allowed" }, 405, { Allow: "POST" });
    }
    return handleIngest(req, env, deps);
  }

  if (pathname === "/api/internal/pending-catchup") {
    if (req.method !== "GET") {
      return jsonResponse({ error: "Method not allowed" }, 405, { Allow: "GET" });
    }
    return handleGetPendingCatchup(req, env.DB);
  }

  return jsonResponse({ error: "Not found" }, 404);
}
