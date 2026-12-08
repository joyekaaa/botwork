import { analyzeSubmittedJobUrl, validatePublicHttpsUrl } from "../api/analyzer";
import {
  DEFAULT_PROPOSAL_PRIORITY,
  checkRoleMarketAvailability,
  formatMarketCheckSummary,
  validateRoleProposalStatic,
} from "../api/role-validator";
import {
  countUserPendingRoleProposals,
  getActiveRoles,
  getAllRoles,
  getLatestRunDate,
  getOrInitFilterState,
  getPendingRoleProposals,
  getSourceLogsForRole,
  getUserBookmarks,
  queryFilteredJobs,
  todayWibIso,
  toggleRoleActive,
  updateRolePriority,
} from "../db/queries";
import type {
  JobRow,
  RoleProposalRow,
  SourceCandidateRow,
  SourceLogRow,
  SourceRegistryRow,
  WorkMode,
} from "../db/types";
import type { Env } from "../db/types";
import {
  patchOriginalInteractionResponse,
  sendChannelMessage,
  sendDirectMessage,
} from "./rest";
import {
  ACCENT_COLOR,
  DiscordResponseType,
  EPHEMERAL_FLAG,
  buildAdminApprovalCard,
  buildDmJobsPayload,
  buildRoleProposalApprovalCard,
  buildSavedMessage,
  buildSourcesMessage,
  buildStateAMessage,
  buildStateBMessage,
  buildStateCMessage,
  buildUploadManualPromptMessage,
  truncateText,
  type DiscordCommandOption,
  type DiscordInteraction,
  type DiscordInteractionResponse,
  type DiscordMessagePayload,
} from "./views";

export interface DiscordSlashCommandDefinition {
  name: string;
  description: string;
  options?: Array<{
    name: string;
    description: string;
    type: number;
    required?: boolean;
    autocomplete?: boolean;
    choices?: Array<{ name: string; value: string }>;
    channel_types?: number[];
  }>;
}

export const DISCORD_COMMANDS: DiscordSlashCommandDefinition[] = [
  {
    name: "loker",
    description: "Cari dan saring lowongan kerja secara privat",
  },
  {
    name: "saved",
    description: "Lihat daftar lowongan yang kamu simpan",
  },
  {
    name: "sources",
    description: "Lihat sumber aktif dan audit log pencarian terbaru",
  },
  {
    name: "upload-loker",
    description: "Setor tautan lowongan manual dan analisa sumber otomatis",
    options: [
      {
        name: "url",
        description: "Tautan HTTPS publik ke halaman lowongan",
        type: 3,
        required: true,
      },
      {
        name: "role",
        description: "Slug role target (contoh: ui-ux-design, business-analyst)",
        type: 3,
        required: true,
        autocomplete: true,
      },
      {
        name: "title",
        description: "Judul posisi (opsional jika dapat diekstrak)",
        type: 3,
        required: false,
      },
      {
        name: "company",
        description: "Nama perusahaan (opsional jika dapat diekstrak)",
        type: 3,
        required: false,
      },
      {
        name: "location",
        description: "Lokasi kerja (opsional)",
        type: 3,
        required: false,
      },
      {
        name: "work_mode",
        description: "Mode kerja",
        type: 3,
        required: false,
        choices: [
          { name: "Remote", value: "remote" },
          { name: "Hybrid", value: "hybrid" },
          { name: "Onsite", value: "onsite" },
        ],
      },
      {
        name: "notes",
        description: "Catatan atau ringkasan kualifikasi",
        type: 3,
        required: false,
      },
    ],
  },
  {
    name: "ajukan-role",
    description: "Usulkan job role baru (dicek otomatis lalu menunggu approval admin)",
    options: [
      {
        name: "nama",
        description: "Nama job role (contoh: Data Engineer)",
        type: 3,
        required: true,
      },
      {
        name: "kata_kunci",
        description: "1-5 kata kunci pencarian dipisah koma (contoh: data engineer, etl developer)",
        type: 3,
        required: true,
      },
      {
        name: "catatan",
        description: "Catatan tambahan untuk admin (opsional)",
        type: 3,
        required: false,
      },
    ],
  },
  {
    name: "setup-channel",
    description: "Daftarkan server dan atur channel pengumuman/admin (Owner)",
    options: [
      {
        name: "announce_channel",
        description: "Channel untuk pengumuman harian Job Radar",
        type: 7,
        required: true,
        channel_types: [0, 5],
      },
      {
        name: "admin_channel",
        description: "Channel moderasi admin untuk approval loker manual",
        type: 7,
        required: false,
        channel_types: [0, 5],
      },
      {
        name: "is_admin_guild",
        description: "Tandai server ini sebagai server admin utama",
        type: 5,
        required: false,
      },
    ],
  },
  {
    name: "admin-sources",
    description: "Kelola sumber terdaftar dan kandidat sumber (Owner)",
    options: [
      {
        name: "action",
        description: "Aksi pengelolaan sumber",
        type: 3,
        required: true,
        choices: [
          { name: "list", value: "list" },
          { name: "approve", value: "approve" },
          { name: "toggle", value: "toggle" },
          { name: "reject", value: "reject" },
        ],
      },
      {
        name: "id",
        description: "ID kandidat sumber (approve/reject) atau ID sumber (toggle)",
        type: 4,
        required: false,
      },
    ],
  },
  {
    name: "admin-roles",
    description: "Kelola job role aktif dan prioritas penugasan (Owner)",
    options: [
      {
        name: "action",
        description: "Aksi pengelolaan role",
        type: 3,
        required: true,
        choices: [
          { name: "list", value: "list" },
          { name: "priority", value: "priority" },
          { name: "toggle", value: "toggle" },
        ],
      },
      {
        name: "slug",
        description: "Slug role target (untuk aksi priority atau toggle)",
        type: 3,
        required: false,
        autocomplete: true,
      },
      {
        name: "priority",
        description: "Nilai prioritas 1-999 (kecil = lebih spesifik)",
        type: 4,
        required: false,
      },
    ],
  },
  {
    name: "admin-delete-job",
    description: "Tolak atau sembunyikan lowongan dari hasil pencarian (Owner)",
    options: [
      {
        name: "job_id",
        description: "ID lowongan yang akan dinonaktifkan",
        type: 3,
        required: true,
      },
    ],
  },
];

const TRACKING_QUERY_PARAMS = new Set([
  "fbclid",
  "gclid",
  "gh_src",
  "mc_cid",
  "mc_eid",
  "ref",
  "source",
  "trk",
]);

export function nowUtcIso(): string {
  return new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
}

export function getUserId(interaction: DiscordInteraction): string {
  return interaction.member?.user?.id ?? interaction.user?.id ?? "";
}

export function isOwner(userId: string, env: Pick<Env, "OWNER_DISCORD_ID">): boolean {
  return Boolean(
    userId &&
      env.OWNER_DISCORD_ID &&
      userId.trim().length > 0 &&
      env.OWNER_DISCORD_ID.trim().length > 0 &&
      userId === env.OWNER_DISCORD_ID,
  );
}

export function ephemeralTextResponse(
  content: string,
  responseType: 4 | 7 = DiscordResponseType.CHANNEL_MESSAGE_WITH_SOURCE,
): DiscordInteractionResponse {
  return {
    type: responseType,
    data: {
      flags: EPHEMERAL_FLAG,
      content: truncateText(content, 2000),
    },
  };
}

function getOption(
  options: DiscordCommandOption[] | undefined,
  name: string,
): DiscordCommandOption | undefined {
  return options?.find((o) => o.name === name);
}

function getStringOption(options: DiscordCommandOption[] | undefined, name: string): string {
  const val = getOption(options, name)?.value;
  return typeof val === "string" ? val.trim() : "";
}

function getIntOption(options: DiscordCommandOption[] | undefined, name: string): number | null {
  const val = getOption(options, name)?.value;
  if (typeof val === "number" && Number.isFinite(val)) return Math.floor(val);
  if (typeof val === "string" && /^\d+$/.test(val.trim())) return Number.parseInt(val.trim(), 10);
  return null;
}

function getBoolOption(options: DiscordCommandOption[] | undefined, name: string): boolean | undefined {
  const val = getOption(options, name)?.value;
  return typeof val === "boolean" ? val : undefined;
}

export function normalizeWorkModeInput(raw: string | undefined): WorkMode | null {
  if (!raw) return null;
  const cleaned = raw.trim().toLowerCase();
  if (cleaned === "remote" || cleaned === "wfh") return "remote";
  if (cleaned === "hybrid") return "hybrid";
  if (cleaned === "onsite" || cleaned === "on-site" || cleaned === "wfo") return "onsite";
  return null;
}

export function normalizeSubmittedUrl(rawUrl: string): string {
  const parsed = new URL(rawUrl.trim());
  parsed.protocol = parsed.protocol.toLowerCase();
  parsed.hostname = parsed.hostname.toLowerCase();
  parsed.hash = "";

  for (const key of [...parsed.searchParams.keys()]) {
    const lower = key.toLowerCase();
    if (lower.startsWith("utm_") || TRACKING_QUERY_PARAMS.has(lower)) {
      parsed.searchParams.delete(key);
    }
  }
  parsed.searchParams.sort();

  if (parsed.pathname.length > 1) {
    parsed.pathname = parsed.pathname.replace(/\/+$/, "") || "/";
  }
  return parsed.toString();
}

export function makeJobFingerprint(company: string, title: string): string {
  const norm = (s: string) =>
    s
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, " ")
      .trim();
  return `${norm(company)}::${norm(title)}`;
}

async function generateUniqueShortJobId(db: D1Database): Promise<string> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const bytes = crypto.getRandomValues(new Uint8Array(4));
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
    const id = `u_${hex}`;
    const existing = await db.prepare("SELECT 1 AS found FROM jobs WHERE id = ?").bind(id).first();
    if (!existing) return id;
  }
  throw new Error("Failed to generate unique short job ID");
}

async function generateUniqueRoleProposalId(db: D1Database): Promise<string> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const bytes = crypto.getRandomValues(new Uint8Array(4));
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
    const id = `rp_${hex}`;
    const existing = await db.prepare("SELECT 1 AS found FROM role_proposals WHERE id = ?").bind(id).first();
    if (!existing) return id;
  }
  throw new Error("Failed to generate unique role proposal ID");
}

export async function postAdminApprovalForRoleProposal(
  env: Env,
  proposal: RoleProposalRow,
  marketSummary: string,
  fetchFn: typeof fetch = fetch,
): Promise<boolean> {
  const adminChannelId = await getAdminChannelId(env.DB);
  if (!adminChannelId) return false;

  const card = buildRoleProposalApprovalCard({ proposal, marketSummary });
  try {
    await sendChannelMessage(env, adminChannelId, card, fetchFn);
    return true;
  } catch (err) {
    console.error(
      `Failed to post Admin Approval card for role proposal ${proposal.id} to channel ${adminChannelId}:`,
      err,
    );
    return false;
  }
}

export async function openStateAResponse(
  db: D1Database,
  userId: string,
  responseType: 4 | 7,
): Promise<DiscordInteractionResponse> {
  const roles = await getActiveRoles(db);
  const defaultRoleSlug = roles[0]?.slug ?? "ui-ux-design";
  const filter = await getOrInitFilterState(db, userId, defaultRoleSlug);
  return {
    type: responseType,
    data: buildStateAMessage(roles, filter),
  };
}

export async function openStateBResponse(
  db: D1Database,
  userId: string,
  page: number,
  responseType: 4 | 7,
): Promise<DiscordInteractionResponse> {
  const roles = await getActiveRoles(db);
  const defaultRoleSlug = roles[0]?.slug ?? "ui-ux-design";
  const filter = await getOrInitFilterState(db, userId, defaultRoleSlug);
  const roleDisplayName =
    roles.find((r) => r.slug === filter.role_slug)?.display_name ?? filter.role_slug;

  const pageSize = 5;
  let { jobs, total, effectiveDate } = await queryFilteredJobs(db, filter, page, pageSize);
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const clampedPage = Math.min(Math.max(1, page), totalPages);
  if (clampedPage !== page && total > 0) {
    ({ jobs, total, effectiveDate } = await queryFilteredJobs(db, filter, clampedPage, pageSize));
  }

  let sourceLogs: SourceLogRow[] = [];
  if (total < 20) {
    const latestRunDate = await getLatestRunDate(db);
    const logDate = effectiveDate ?? latestRunDate;
    if (logDate) {
      sourceLogs = await getSourceLogsForRole(db, filter.role_slug, logDate);
      if (sourceLogs.length === 0 && latestRunDate && latestRunDate !== logDate) {
        sourceLogs = await getSourceLogsForRole(db, filter.role_slug, latestRunDate);
      }
    }
  }

  return {
    type: responseType,
    data: buildStateBMessage({
      roleDisplayName,
      filter,
      jobs,
      total,
      page: clampedPage,
      pageSize,
      effectiveDate,
      sourceLogs,
    }),
  };
}

export async function openStateCResponse(
  db: D1Database,
  userId: string,
  jobId: string,
  page: number,
  responseType: 4 | 7,
  statusNote?: string,
): Promise<DiscordInteractionResponse> {
  const job = await db
    .prepare("SELECT * FROM jobs WHERE id = ? AND approval_status = 'approved' LIMIT 1")
    .bind(jobId)
    .first<JobRow>();

  if (!job) {
    return {
      type: responseType,
      data: {
        flags: EPHEMERAL_FLAG,
        embeds: [
          {
            title: "Lowongan Tidak Tersedia",
            description: "Lowongan ini sudah dihapus atau tidak lagi aktif.",
            color: ACCENT_COLOR,
          },
        ],
        components: [
          {
            type: 1,
            components: [
              { type: 2, style: 2, label: "Kembali", custom_id: `view_jobs:${page}` },
            ],
          },
        ],
      },
    };
  }

  const bookmark = await db
    .prepare("SELECT 1 AS found FROM user_bookmarks WHERE discord_user_id = ? AND job_id = ?")
    .bind(userId, jobId)
    .first<{ found: number }>();

  return {
    type: responseType,
    data: buildStateCMessage(job, page, Boolean(bookmark), statusNote),
  };
}

export async function openSavedResponse(
  db: D1Database,
  userId: string,
  page: number,
  responseType: 4 | 7,
): Promise<DiscordInteractionResponse> {
  const pageSize = 5;
  let { jobs, total } = await getUserBookmarks(db, userId, page, pageSize);
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const clampedPage = Math.min(Math.max(1, page), totalPages);
  if (clampedPage !== page && total > 0) {
    ({ jobs, total } = await getUserBookmarks(db, userId, clampedPage, pageSize));
  }

  return {
    type: responseType,
    data: buildSavedMessage(jobs, total, clampedPage, pageSize),
  };
}

export async function openSourcesResponse(
  db: D1Database,
  opts: { roleSlug?: string; includeBackButtons?: boolean },
  responseType: 4 | 7,
): Promise<DiscordInteractionResponse> {
  const [sourcesRes, roles, latestRun] = await Promise.all([
    db
      .prepare(
        `SELECT id, adapter, slug_or_key, display_name, tier, config_json, is_active, added_by, created_at
         FROM sources_registry
         WHERE is_active = 1
         ORDER BY tier ASC, id ASC`,
      )
      .all<SourceRegistryRow>(),
    getActiveRoles(db),
    getLatestRunDate(db),
  ]);

  let latestRunDate = latestRun;
  if (!latestRunDate) {
    latestRunDate = await db
      .prepare("SELECT MAX(run_date) AS max_date FROM daily_source_logs")
      .first<string>("max_date");
  }

  const targetRoles = opts.roleSlug
    ? roles.filter((r) => r.slug === opts.roleSlug)
    : roles;
  const effectiveRoles =
    targetRoles.length > 0
      ? targetRoles
      : opts.roleSlug
        ? [{ slug: opts.roleSlug, display_name: opts.roleSlug }]
        : [];

  const roleLogs = await Promise.all(
    effectiveRoles.map(async (role) => ({
      roleSlug: role.slug,
      roleDisplayName: role.display_name,
      logs: latestRunDate ? await getSourceLogsForRole(db, role.slug, latestRunDate) : [],
    })),
  );

  return {
    type: responseType,
    data: buildSourcesMessage({
      activeSources: sourcesRes.results,
      latestRunDate,
      roleLogs,
      includeBackButtons: opts.includeBackButtons,
    }),
  };
}

export async function upsertSeenFingerprintsForJob(db: D1Database, job: JobRow): Promise<void> {
  const seenDate = job.date_found || todayWibIso();
  const urlKey = `url::${job.role_slug}::${job.normalized_url}`;
  const fpKey = `fp::${job.role_slug}::${job.fingerprint}`;
  await db.batch([
    db
      .prepare(
        `INSERT INTO seen_fingerprints (hash_key, role_slug, first_seen_date, last_seen_date)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(hash_key) DO UPDATE SET
           last_seen_date = MAX(seen_fingerprints.last_seen_date, excluded.last_seen_date)`,
      )
      .bind(urlKey, job.role_slug, seenDate, seenDate),
    db
      .prepare(
        `INSERT INTO seen_fingerprints (hash_key, role_slug, first_seen_date, last_seen_date)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(hash_key) DO UPDATE SET
           last_seen_date = MAX(seen_fingerprints.last_seen_date, excluded.last_seen_date)`,
      )
      .bind(fpKey, job.role_slug, seenDate, seenDate),
  ]);
}

export async function approveSourceCandidateById(
  db: D1Database,
  candidateId: number,
  reviewerId: string,
): Promise<SourceCandidateRow | null> {
  const candidate = await db
    .prepare("SELECT * FROM source_candidates WHERE id = ? LIMIT 1")
    .bind(candidateId)
    .first<SourceCandidateRow>();
  if (!candidate) return null;

  const now = nowUtcIso();
  await db.batch([
    db
      .prepare(
        `UPDATE source_candidates
         SET status = 'approved', reviewed_by_discord_id = ?, reviewed_at = ?
         WHERE id = ?`,
      )
      .bind(reviewerId, now, candidateId),
    db
      .prepare(
        `INSERT INTO sources_registry (
           adapter, slug_or_key, display_name, tier, config_json, is_active, added_by, created_at
         ) VALUES (?, ?, ?, 1, ?, 1, 'discord_upload', ?)
         ON CONFLICT(adapter, slug_or_key) DO UPDATE SET
           display_name = excluded.display_name,
           config_json = excluded.config_json,
           is_active = 1`,
      )
      .bind(
        candidate.detected_adapter,
        candidate.detected_slug,
        candidate.display_name,
        candidate.config_json,
        now,
      ),
  ]);

  return { ...candidate, status: "approved", reviewed_by_discord_id: reviewerId, reviewed_at: now };
}

export async function rejectSourceCandidateById(
  db: D1Database,
  candidateId: number,
  reviewerId: string,
): Promise<boolean> {
  const res = await db
    .prepare(
      `UPDATE source_candidates
       SET status = 'rejected', reviewed_by_discord_id = ?, reviewed_at = ?
       WHERE id = ?`,
    )
    .bind(reviewerId, nowUtcIso(), candidateId)
    .run();
  return (res.meta.changes ?? 0) > 0;
}

export async function getAdminChannelId(db: D1Database): Promise<string | null> {
  const row = await db
    .prepare(
      `SELECT admin_channel_id
       FROM guilds
       WHERE is_active = 1 AND admin_channel_id IS NOT NULL
       ORDER BY is_admin_guild DESC, created_at ASC
       LIMIT 1`,
    )
    .first<{ admin_channel_id: string }>();
  return row?.admin_channel_id ?? null;
}

export async function postAdminApprovalForJob(
  env: Env,
  job: JobRow,
  submitterId: string,
  guildId: string,
  candidate: SourceCandidateRow | null,
  fetchFn: typeof fetch = fetch,
): Promise<boolean> {
  const adminChannelId = await getAdminChannelId(env.DB);
  if (!adminChannelId) return false;

  const card = buildAdminApprovalCard({ job, submitterId, guildId, candidate });
  try {
    await sendChannelMessage(env, adminChannelId, card, fetchFn);
    return true;
  } catch (err) {
    console.error(
      `Failed to post Admin Approval card for job ${job.id} to channel ${adminChannelId}:`,
      err,
    );
    return false;
  }
}

export async function sendJobsToUserDm(
  env: Env,
  userId: string,
  jobs: JobRow[],
  header: string,
  fetchFn: typeof fetch = fetch,
): Promise<DiscordInteractionResponse> {
  if (jobs.length === 0) {
    return ephemeralTextResponse("Tidak ada lowongan untuk dikirim ke DM.");
  }
  try {
    await sendDirectMessage(env, userId, buildDmJobsPayload(jobs, header), fetchFn);
    return ephemeralTextResponse(
      jobs.length === 1
        ? `Lowongan "${jobs[0]!.title}" telah dikirim ke DM kamu.`
        : `${jobs.length} lowongan telah dikirim ke DM kamu.`,
    );
  } catch {
    return ephemeralTextResponse(
      "Gagal mengirim DM. Pastikan pengaturan privasi DM dari server ini aktif.",
    );
  }
}

async function handleSetupChannel(
  interaction: DiscordInteraction,
  env: Env,
): Promise<DiscordInteractionResponse> {
  const userId = getUserId(interaction);
  if (!isOwner(userId, env)) {
    return ephemeralTextResponse("Hanya owner bot yang dapat menjalankan perintah ini.");
  }

  const guildId = interaction.guild_id;
  if (!guildId) {
    return ephemeralTextResponse("Perintah ini harus dijalankan di dalam server Discord.");
  }

  const opts = interaction.data?.options;
  const announceChannelId = getStringOption(opts, "announce_channel");
  if (!announceChannelId) {
    return ephemeralTextResponse("Opsi announce_channel wajib diisi.");
  }
  const adminChannelOpt = getStringOption(opts, "admin_channel");
  const adminChannelId = adminChannelOpt || null;
  const isAdminGuildOpt = getBoolOption(opts, "is_admin_guild");
  const isAdminGuild = isAdminGuildOpt !== undefined ? (isAdminGuildOpt ? 1 : 0) : adminChannelId ? 1 : 0;
  const guildName = interaction.guild?.name?.trim() || guildId;

  await env.DB.prepare(
    `INSERT INTO guilds (
       guild_id, guild_name, announce_channel_id, admin_channel_id, is_admin_guild, is_active, created_at
     ) VALUES (?, ?, ?, ?, ?, 1, ?)
     ON CONFLICT(guild_id) DO UPDATE SET
       guild_name = excluded.guild_name,
       announce_channel_id = excluded.announce_channel_id,
       admin_channel_id = COALESCE(excluded.admin_channel_id, guilds.admin_channel_id),
       is_admin_guild = excluded.is_admin_guild,
       is_active = 1`,
  )
    .bind(guildId, guildName, announceChannelId, adminChannelId, isAdminGuild, nowUtcIso())
    .run();

  const summaryLines = [
    `**Server:** ${guildName} (${guildId})`,
    `**Announce Channel:** <#${announceChannelId}>`,
    `**Admin Channel:** ${adminChannelId ? `<#${adminChannelId}>` : "Tidak diubah / tidak diset"}`,
    `**Admin Guild:** ${isAdminGuild === 1 ? "Ya" : "Tidak"} | **Status:** Aktif`,
  ];

  return {
    type: DiscordResponseType.CHANNEL_MESSAGE_WITH_SOURCE,
    data: {
      flags: EPHEMERAL_FLAG,
      embeds: [
        {
          title: "Setup Server Berhasil",
          description: summaryLines.join("\n"),
          color: ACCENT_COLOR,
        },
      ],
    },
  };
}

async function handleAdminSources(
  interaction: DiscordInteraction,
  env: Env,
): Promise<DiscordInteractionResponse> {
  const userId = getUserId(interaction);
  if (!isOwner(userId, env)) {
    return ephemeralTextResponse("Hanya owner bot yang dapat mengelola sumber.");
  }

  const opts = interaction.data?.options;
  const action = getStringOption(opts, "action");
  const targetId = getIntOption(opts, "id");

  if (action === "list") {
    const [sourcesRes, candidatesRes] = await env.DB.batch([
      env.DB.prepare(
        `SELECT id, adapter, slug_or_key, display_name, tier, is_active
         FROM sources_registry
         ORDER BY is_active DESC, tier ASC, id ASC
         LIMIT 20`,
      ),
      env.DB.prepare(
        `SELECT sc.id, sc.detected_adapter, sc.detected_slug, sc.display_name, sc.probe_job_count
         FROM source_candidates sc
         WHERE sc.status = 'pending'
           AND (sc.submitted_job_id IS NULL OR NOT EXISTS (
             SELECT 1 FROM jobs j WHERE j.id = sc.submitted_job_id AND j.approval_status = 'draft'
           ))
         ORDER BY sc.id DESC
         LIMIT 15`,
      ),
    ]);

    const sourceRows = (sourcesRes!.results as Array<{
      id: number;
      adapter: string;
      slug_or_key: string;
      tier: number;
      is_active: number;
    }>).map(
      (s) => `#${s.id} ${s.adapter}:${s.slug_or_key} (T${s.tier}) · ${s.is_active ? "aktif" : "nonaktif"}`,
    );
    const candRows = (candidatesRes!.results as Array<{
      id: number;
      detected_adapter: string;
      detected_slug: string;
      probe_job_count: number;
    }>).map(
      (c) => `#${c.id} ${c.detected_adapter}:${c.detected_slug} · probe ${c.probe_job_count} loker`,
    );

    return {
      type: DiscordResponseType.CHANNEL_MESSAGE_WITH_SOURCE,
      data: {
        flags: EPHEMERAL_FLAG,
        embeds: [
          {
            title: "Admin Sources",
            color: ACCENT_COLOR,
            fields: [
              {
                name: "Sources Registry",
                value: truncateText(sourceRows.join("\n") || "Kosong", 1024),
              },
              {
                name: "Pending Candidates",
                value: truncateText(candRows.join("\n") || "Tidak ada kandidat pending", 1024),
              },
            ],
          },
        ],
      },
    };
  }

  if (targetId === null) {
    return ephemeralTextResponse(`Aksi "${action}" memerlukan parameter id.`);
  }

  if (action === "approve") {
    const approved = await approveSourceCandidateById(env.DB, targetId, userId);
    if (!approved) {
      return ephemeralTextResponse(`Kandidat sumber #${targetId} tidak ditemukan.`);
    }
    return ephemeralTextResponse(
      `Kandidat #${targetId} (${approved.detected_adapter}:${approved.detected_slug}) disetujui dan diaktifkan.`,
    );
  }

  if (action === "reject") {
    const ok = await rejectSourceCandidateById(env.DB, targetId, userId);
    return ephemeralTextResponse(
      ok
        ? `Kandidat sumber #${targetId} ditolak.`
        : `Kandidat sumber #${targetId} tidak ditemukan.`,
    );
  }

  if (action === "toggle") {
    const existing = await env.DB.prepare(
      "SELECT id, adapter, slug_or_key, is_active FROM sources_registry WHERE id = ? LIMIT 1",
    )
      .bind(targetId)
      .first<{ id: number; adapter: string; slug_or_key: string; is_active: number }>();
    if (!existing) {
      return ephemeralTextResponse(`Sumber #${targetId} tidak ditemukan.`);
    }
    const nextState = existing.is_active === 1 ? 0 : 1;
    await env.DB.prepare("UPDATE sources_registry SET is_active = ? WHERE id = ?")
      .bind(nextState, targetId)
      .run();
    return ephemeralTextResponse(
      `Sumber #${targetId} (${existing.adapter}:${existing.slug_or_key}) sekarang ${nextState === 1 ? "aktif" : "nonaktif"}.`,
    );
  }

  return ephemeralTextResponse(`Aksi tidak dikenali: ${action}`);
}

async function handleAdminRoles(
  interaction: DiscordInteraction,
  env: Env,
): Promise<DiscordInteractionResponse> {
  const userId = getUserId(interaction);
  if (!isOwner(userId, env)) {
    return ephemeralTextResponse("Hanya owner bot yang dapat mengelola role.");
  }

  const opts = interaction.data?.options;
  const action = getStringOption(opts, "action");
  const slug = getStringOption(opts, "slug").toLowerCase();
  const priority = getIntOption(opts, "priority");

  if (action === "list") {
    const [roles, pending] = await Promise.all([
      getAllRoles(env.DB),
      getPendingRoleProposals(env.DB, 15),
    ]);

    const roleLines = roles.map(
      (r) => `[P${r.priority}] ${r.display_name} (${r.slug}) · ${r.is_active === 1 ? "aktif" : "nonaktif"}`,
    );
    const pendingLines = pending.map(
      (p) => `${p.id} · ${p.display_name} (${p.slug}) oleh <@${p.submitted_by_discord_id}>`,
    );

    return {
      type: DiscordResponseType.CHANNEL_MESSAGE_WITH_SOURCE,
      data: {
        flags: EPHEMERAL_FLAG,
        embeds: [
          {
            title: "Admin Roles",
            color: ACCENT_COLOR,
            fields: [
              {
                name: "Daftar Role (urut prioritas)",
                value: truncateText(roleLines.join("\n") || "Belum ada role.", 1024),
              },
              {
                name: "Usulan Pending",
                value: truncateText(pendingLines.join("\n") || "Tidak ada usulan pending.", 1024),
              },
            ],
          },
        ],
      },
    };
  }

  if (!slug) {
    return ephemeralTextResponse(`Aksi "${action}" memerlukan parameter slug.`);
  }

  if (action === "priority") {
    if (priority === null || priority < 1 || priority > 999) {
      return ephemeralTextResponse("Nilai priority harus bilangan bulat antara 1 dan 999.");
    }
    const updated = await updateRolePriority(env.DB, slug, priority);
    return ephemeralTextResponse(
      updated
        ? `Prioritas role \`${slug}\` diubah menjadi ${priority}.`
        : `Role \`${slug}\` tidak ditemukan.`,
    );
  }

  if (action === "toggle") {
    const toggled = await toggleRoleActive(env.DB, slug);
    if (toggled.outcome === "not_found") {
      return ephemeralTextResponse(`Role \`${slug}\` tidak ditemukan.`);
    }
    if (toggled.outcome === "limit_reached") {
      return ephemeralTextResponse("Tidak dapat mengaktifkan role baru: batas maksimal 25 role aktif tercapai.");
    }
    return ephemeralTextResponse(
      `Role ${toggled.role.display_name} (\`${slug}\`) sekarang ${toggled.role.is_active === 1 ? "aktif" : "nonaktif"}.`,
    );
  }

  return ephemeralTextResponse(`Aksi tidak dikenali: ${action}`);
}

async function processAjukanRole(
  interaction: DiscordInteraction,
  env: Env,
  fetchFn: typeof fetch = fetch,
): Promise<void> {
  const appId = interaction.application_id || env.DISCORD_APPLICATION_ID;
  const token = interaction.token || "";
  const patch = (payload: DiscordMessagePayload) =>
    patchOriginalInteractionResponse(appId, token, payload, fetchFn);

  try {
    const userId = getUserId(interaction);
    const guildId = interaction.guild_id ?? "";
    const opts = interaction.data?.options;

    const rawName = getStringOption(opts, "nama");
    const rawKeywords = getStringOption(opts, "kata_kunci");
    const notes = truncateText(getStringOption(opts, "catatan"), 500);

    const [existingRoles, pendingProposals, userPendingCount] = await Promise.all([
      getAllRoles(env.DB),
      getPendingRoleProposals(env.DB),
      countUserPendingRoleProposals(env.DB, userId),
    ]);

    const staticRes = validateRoleProposalStatic(
      { rawName, rawKeywords },
      {
        existingRoles,
        pendingSlugs: new Set(pendingProposals.map((p) => p.slug)),
        userPendingCount,
      },
    );

    if (!staticRes.ok) {
      await patch({
        flags: EPHEMERAL_FLAG,
        embeds: [
          {
            title: "Usulan Role Ditolak",
            description: truncateText(
              staticRes.reasons.map((r) => `- ${r}`).join("\n"),
              4000,
            ),
            color: ACCENT_COLOR,
          },
        ],
      });
      return;
    }

    const marketRes = await checkRoleMarketAvailability(
      staticRes.displayName,
      staticRes.keywords,
      fetchFn,
    );
    const marketSummary = formatMarketCheckSummary(marketRes);

    if (!marketRes.passed) {
      await patch({
        flags: EPHEMERAL_FLAG,
        embeds: [
          {
            title: "Usulan Role Ditolak",
            description: truncateText(
              [
                `- ${marketRes.reason ?? "belum ada loker berjudul itu di sumber publik."}`,
                `Hasil cek pasar: ${marketSummary}`,
              ].join("\n"),
              4000,
            ),
            color: ACCENT_COLOR,
          },
        ],
      });
      return;
    }

    const proposalId = await generateUniqueRoleProposalId(env.DB);
    const now = nowUtcIso();
    const keywordsJson = JSON.stringify(staticRes.keywords);
    const queriesJson = JSON.stringify(staticRes.queries);
    const marketJson = JSON.stringify(marketRes);
    const ownerSubmission = isOwner(userId, env);

    if (ownerSubmission) {
      await env.DB.batch([
        env.DB.prepare(
          `INSERT INTO roles (
             slug, display_name, keywords_json, exclude_keywords_json, queries_json,
             is_active, sort_order, priority
           ) VALUES (?, ?, ?, '[]', ?, 1, COALESCE((SELECT MAX(sort_order) FROM roles), 0) + 1, ?)`,
        ).bind(
          staticRes.slug,
          staticRes.displayName,
          keywordsJson,
          queriesJson,
          DEFAULT_PROPOSAL_PRIORITY,
        ),
        env.DB.prepare(
          `INSERT INTO role_proposals (
             id, slug, display_name, keywords_json, queries_json, notes, status,
             market_check_json, submitted_by_discord_id, guild_id,
             reviewed_by_discord_id, reviewed_at, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, 'approved', ?, ?, ?, ?, ?, ?)`,
        ).bind(
          proposalId,
          staticRes.slug,
          staticRes.displayName,
          keywordsJson,
          queriesJson,
          notes,
          marketJson,
          userId,
          guildId,
          userId,
          now,
          now,
        ),
      ]);

      await patch({
        flags: EPHEMERAL_FLAG,
        embeds: [
          {
            title: "Role Berhasil Ditambahkan",
            description: truncateText(
              [
                `Role **${staticRes.displayName}** (\`${staticRes.slug}\`) langsung diaktifkan dengan prioritas ${DEFAULT_PROPOSAL_PRIORITY}.`,
                `**Kata Kunci:** ${staticRes.keywords.join(", ")}`,
                `**Cek Pasar:** ${marketSummary}`,
                "Role sudah muncul di /loker dan akan terisi pada run 09:00 WIB berikutnya (atau jalankan workflow manual `--force`).",
              ].join("\n"),
              4000,
            ),
            color: ACCENT_COLOR,
          },
        ],
      });
      return;
    }

    try {
      await env.DB.prepare(
        `INSERT INTO role_proposals (
           id, slug, display_name, keywords_json, queries_json, notes, status,
           market_check_json, submitted_by_discord_id, guild_id, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?)`,
      )
        .bind(
          proposalId,
          staticRes.slug,
          staticRes.displayName,
          keywordsJson,
          queriesJson,
          notes,
          marketJson,
          userId,
          guildId,
          now,
        )
        .run();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/UNIQUE/i.test(msg)) {
        await patch({
          flags: EPHEMERAL_FLAG,
          embeds: [
            {
              title: "Usulan Role Ditolak",
              description: `- Usulan role \`${staticRes.slug}\` sedang menunggu persetujuan admin.`,
              color: ACCENT_COLOR,
            },
          ],
        });
        return;
      }
      throw err;
    }

    const proposalRow = (await env.DB.prepare("SELECT * FROM role_proposals WHERE id = ? LIMIT 1")
      .bind(proposalId)
      .first<RoleProposalRow>())!;

    const postedToAdmin = await postAdminApprovalForRoleProposal(
      env,
      proposalRow,
      marketSummary,
      fetchFn,
    );

    const lines = [
      `Usulan role **${staticRes.displayName}** (\`${staticRes.slug}\`) lolos filter otomatis dan masuk antrean approval Admin.`,
      `**ID:** ${proposalId} | **Status:** Menunggu persetujuan`,
      `**Kata Kunci:** ${staticRes.keywords.join(", ")}`,
      `**Cek Pasar:** ${marketSummary}`,
    ];
    if (!postedToAdmin) {
      lines.push("Catatan: Tersimpan untuk review admin; notifikasi ke admin channel belum terkirim.");
    }

    await patch({
      flags: EPHEMERAL_FLAG,
      embeds: [
        {
          title: "Usulan Role Diterima",
          description: truncateText(lines.join("\n"), 4000),
          color: ACCENT_COLOR,
        },
      ],
    });
  } catch (err) {
    console.error("Failed processing /ajukan-role:", err);
    await patch({
      flags: EPHEMERAL_FLAG,
      embeds: [
        {
          title: "Gagal Memproses Usulan Role",
          description: "Terjadi kesalahan saat memproses usulan role. Silakan coba lagi.",
          color: ACCENT_COLOR,
        },
      ],
    }).catch(() => {});
  }
}

async function handleAdminDeleteJob(
  interaction: DiscordInteraction,
  env: Env,
): Promise<DiscordInteractionResponse> {
  const userId = getUserId(interaction);
  if (!isOwner(userId, env)) {
    return ephemeralTextResponse("Hanya owner bot yang dapat menghapus/menolak loker.");
  }

  const jobId = getStringOption(interaction.data?.options, "job_id");
  if (!jobId) {
    return ephemeralTextResponse("Parameter job_id wajib diisi.");
  }

  const res = await env.DB.prepare("UPDATE jobs SET approval_status = 'rejected' WHERE id = ?")
    .bind(jobId)
    .run();

  if ((res.meta.changes ?? 0) === 0) {
    return ephemeralTextResponse(`Lowongan dengan ID ${jobId} tidak ditemukan.`);
  }

  return ephemeralTextResponse(`Lowongan ${jobId} dinonaktifkan (approval_status = rejected).`);
}

async function processUploadLoker(
  interaction: DiscordInteraction,
  env: Env,
  fetchFn: typeof fetch = fetch,
): Promise<void> {
  const appId = interaction.application_id || env.DISCORD_APPLICATION_ID;
  const token = interaction.token || "";
  const patch = (payload: DiscordMessagePayload) =>
    patchOriginalInteractionResponse(appId, token, payload, fetchFn);

  try {
    const userId = getUserId(interaction);
    const guildId = interaction.guild_id ?? "";
    const opts = interaction.data?.options;

    const rawUrl = getStringOption(opts, "url");
    const roleSlug = getStringOption(opts, "role");
    const optTitle = getStringOption(opts, "title");
    const optCompany = getStringOption(opts, "company");
    const optLocation = getStringOption(opts, "location");
    const optWorkMode = getStringOption(opts, "work_mode");
    const optNotes = getStringOption(opts, "notes");

    const urlCheck = validatePublicHttpsUrl(rawUrl);
    if (!urlCheck.ok) {
      await patch({
        flags: EPHEMERAL_FLAG,
        embeds: [
          {
            title: "URL Tidak Valid",
            description: urlCheck.reason,
            color: ACCENT_COLOR,
          },
        ],
      });
      return;
    }

    const roleRow = await env.DB.prepare(
      "SELECT slug, display_name FROM roles WHERE slug = ? AND is_active = 1 LIMIT 1",
    )
      .bind(roleSlug)
      .first<{ slug: string; display_name: string }>();
    if (!roleRow) {
      const roles = await getActiveRoles(env.DB);
      const validSlugs = roles.map((r) => r.slug).join(", ") || "(belum ada role aktif)";
      await patch({
        flags: EPHEMERAL_FLAG,
        embeds: [
          {
            title: "Role Tidak Dikenali",
            description: `Role \`${roleSlug}\` tidak ditemukan atau tidak aktif. Role tersedia: ${validSlugs}`,
            color: ACCENT_COLOR,
          },
        ],
      });
      return;
    }

    const canonicalUrl = urlCheck.url.toString();
    const normalizedUrl = normalizeSubmittedUrl(canonicalUrl);

    const existingUrlJob = await env.DB.prepare(
      "SELECT id, approval_status, submitted_by_discord_id, created_at FROM jobs WHERE normalized_url = ? AND role_slug = ? LIMIT 1",
    )
      .bind(normalizedUrl, roleRow.slug)
      .first<{
        id: string;
        approval_status: string;
        submitted_by_discord_id: string | null;
        created_at: string;
      }>();

    if (existingUrlJob) {
      if (existingUrlJob.approval_status === "draft") {
        const ageMs = Date.now() - Date.parse(existingUrlJob.created_at);
        const isStale = Number.isFinite(ageMs) && ageMs > 15 * 60 * 1000;
        if (existingUrlJob.submitted_by_discord_id === userId || isStale) {
          // Replace previous uncompleted draft from the same user (or stale draft) cleanly
          await env.DB.batch([
            env.DB.prepare("DELETE FROM source_candidates WHERE submitted_job_id = ?").bind(
              existingUrlJob.id,
            ),
            env.DB.prepare("DELETE FROM jobs WHERE id = ? AND approval_status = 'draft'").bind(
              existingUrlJob.id,
            ),
          ]);
        } else {
          await patch({
            flags: EPHEMERAL_FLAG,
            embeds: [
              {
                title: "Sedang Diproses",
                description:
                  "URL ini sedang dalam proses pengisian manual oleh anggota lain. Silakan coba lagi sebentar.",
                color: ACCENT_COLOR,
              },
            ],
          });
          return;
        }
      } else {
        await patch({
          flags: EPHEMERAL_FLAG,
          embeds: [
            {
              title: "Lowongan Sudah Terdaftar",
              description: `URL ini sudah tercatat untuk role **${roleRow.display_name}** (ID: ${existingUrlJob.id}, status: ${existingUrlJob.approval_status}).`,
              color: ACCENT_COLOR,
            },
          ],
        });
        return;
      }
    }

    const analysis = await analyzeSubmittedJobUrl(canonicalUrl, env.DB, fetchFn);

    const finalTitle = optTitle || analysis.extractedJob?.title?.trim() || "";
    const finalCompany = optCompany || analysis.extractedJob?.company?.trim() || "";
    const finalLocation = optLocation || analysis.extractedJob?.location?.trim() || "";
    const finalWorkMode: WorkMode =
      normalizeWorkModeInput(optWorkMode) ?? analysis.extractedJob?.work_mode ?? "unknown";
    const finalExcerpt = truncateText(
      [optNotes, analysis.extractedJob?.description].filter(Boolean).join("\n\n"),
      1500,
    );

    const sourceLabel = analysis.sourceCandidate
      ? `${analysis.sourceCandidate.adapter}:${analysis.sourceCandidate.slug}`
      : urlCheck.url.hostname.toLowerCase();
    const shortId = await generateUniqueShortJobId(env.DB);
    const dateFound = todayWibIso();
    const now = nowUtcIso();

    const insertCandidateIfNew = async (): Promise<SourceCandidateRow | null> => {
      const cand = analysis.sourceCandidate;
      if (!cand || cand.alreadyRegistered) return null;
      const res = await env.DB.prepare(
        `INSERT INTO source_candidates (
           submitted_job_id, submitted_url, detected_adapter, detected_slug, display_name,
           config_json, probe_job_count, status, submitted_by_discord_id, guild_id, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`,
      )
        .bind(
          shortId,
          canonicalUrl,
          cand.adapter,
          cand.slug,
          cand.displayName,
          cand.configJson,
          cand.probeJobCount,
          userId,
          guildId,
          now,
        )
        .run();

      const candId = Number(res.meta.last_row_id);
      return await env.DB.prepare("SELECT * FROM source_candidates WHERE id = ? LIMIT 1")
        .bind(candId)
        .first<SourceCandidateRow>();
    };

    const insertManualJob = async (
      fingerprint: string,
      approvalStatus: "draft" | "pending" | "approved",
    ): Promise<void> => {
      await env.DB.prepare(
        `INSERT INTO jobs (
           id, role_slug, source, company, title, location,
           work_mode, employment_type, seniority,
           exp_min_years, exp_max_years, exp_label,
           estimated_monthly_idr, salary_display, requirements_excerpt,
           apply_url, normalized_url, fingerprint,
           date_posted, date_found, ingest_mode, approval_status,
           submitted_by_discord_id, submitted_guild_id, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, 'unknown', 'unknown', NULL, NULL, 'Tidak dicantumkan',
                   NULL, 'Undisclosed', ?, ?, ?, ?, NULL, ?, 'manual', ?, ?, ?, ?)`,
      )
        .bind(
          shortId,
          roleRow.slug,
          sourceLabel,
          finalCompany,
          finalTitle,
          finalLocation,
          finalWorkMode,
          finalExcerpt,
          canonicalUrl,
          normalizedUrl,
          fingerprint,
          dateFound,
          approvalStatus,
          userId,
          guildId,
          now,
        )
        .run();
    };

    if (!finalTitle || !finalCompany) {
      await insertManualJob(`draft::${shortId}`, "draft");

      await insertCandidateIfNew();

      await patch(
        buildUploadManualPromptMessage(
          shortId,
          canonicalUrl,
          analysis.parseBlockedReason ?? "Judul atau nama perusahaan tidak ditemukan otomatis.",
        ),
      );
      return;
    }

    const fingerprint = makeJobFingerprint(finalCompany, finalTitle);
    const existingFp = await env.DB.prepare(
      "SELECT id, approval_status FROM jobs WHERE fingerprint = ? AND role_slug = ? LIMIT 1",
    )
      .bind(fingerprint, roleRow.slug)
      .first<{ id: string; approval_status: string }>();

    if (existingFp) {
      await patch({
        flags: EPHEMERAL_FLAG,
        embeds: [
          {
            title: "Lowongan Serupa Sudah Ada",
            description: `Lowongan **${finalTitle} — ${finalCompany}** untuk role **${roleRow.display_name}** sudah terdaftar (ID: ${existingFp.id}, status: ${existingFp.approval_status}).`,
            color: ACCENT_COLOR,
          },
        ],
      });
      return;
    }

    const ownerSubmission = isOwner(userId, env);
    const approvalStatus = ownerSubmission ? "approved" : "pending";

    await insertManualJob(fingerprint, approvalStatus);

    const jobRow = (await env.DB.prepare("SELECT * FROM jobs WHERE id = ? LIMIT 1")
      .bind(shortId)
      .first<JobRow>())!;

    const candidateRow = await insertCandidateIfNew();

    if (ownerSubmission) {
      await upsertSeenFingerprintsForJob(env.DB, jobRow);
      const descriptionLines = [
        `Lowongan **${jobRow.title} — ${jobRow.company}** langsung disetujui dan tayang di /loker.`,
        `**ID:** ${jobRow.id} | **Role:** ${roleRow.display_name}`,
      ];
      if (candidateRow) {
        descriptionLines.push(
          "",
          `Terdeteksi sumber baru: **${candidateRow.display_name}** (${candidateRow.detected_adapter}:${candidateRow.detected_slug}, probe ${candidateRow.probe_job_count} loker).`,
        );
      }
      await patch({
        flags: EPHEMERAL_FLAG,
        embeds: [
          {
            title: "Loker Berhasil Ditambahkan",
            description: descriptionLines.join("\n"),
            color: ACCENT_COLOR,
          },
        ],
        ...(candidateRow
          ? {
              components: [
                {
                  type: 1,
                  components: [
                    {
                      type: 2,
                      style: 3,
                      label: "Aktifkan Sumber",
                      custom_id: `adm_activate_source:${candidateRow.id}`,
                    },
                  ],
                },
              ],
            }
          : {}),
      });
      return;
    }

    const postedToAdmin = await postAdminApprovalForJob(
      env,
      jobRow,
      userId,
      guildId,
      candidateRow,
      fetchFn,
    );

    const statusLines = [
      `Lowongan **${jobRow.title} — ${jobRow.company}** telah dikirim untuk moderasi Admin.`,
      `**ID:** ${jobRow.id} | **Status:** Menunggu persetujuan`,
    ];
    if (candidateRow) {
      statusLines.push(
        `**Kandidat Sumber:** ${candidateRow.display_name} (${candidateRow.detected_adapter}:${candidateRow.detected_slug})`,
      );
    }
    if (!postedToAdmin) {
      statusLines.push(
        "Catatan: Tersimpan untuk review admin; notifikasi ke admin channel belum terkirim.",
      );
    }

    await patch({
      flags: EPHEMERAL_FLAG,
      embeds: [
        {
          title: "Setoran Loker Diterima",
          description: statusLines.join("\n"),
          color: ACCENT_COLOR,
        },
      ],
    });
  } catch (err) {
    console.error("Failed processing /upload-loker:", err);
    await patch({
      flags: EPHEMERAL_FLAG,
      embeds: [
        {
          title: "Gagal Memproses Loker",
          description: "Terjadi kesalahan saat menganalisa URL lowongan. Silakan coba lagi.",
          color: ACCENT_COLOR,
        },
      ],
    }).catch(() => {});
  }
}

export async function handleAutocomplete(
  interaction: DiscordInteraction,
  env: Env,
): Promise<DiscordInteractionResponse> {
  const isAdminRoles = interaction.data?.name === "admin-roles";
  const roles = isAdminRoles ? await getAllRoles(env.DB) : await getActiveRoles(env.DB);
  const focused = interaction.data?.options?.find((o) => o.focused);
  const query = typeof focused?.value === "string" ? focused.value.trim().toLowerCase() : "";

  const matches = roles
    .filter(
      (r) =>
        !query ||
        r.slug.toLowerCase().includes(query) ||
        r.display_name.toLowerCase().includes(query),
    )
    .slice(0, 25)
    .map((r) => {
      const inactiveTag = isAdminRoles && r.is_active !== 1 ? " [nonaktif]" : "";
      return {
        name: truncateText(`${r.display_name} (${r.slug})${inactiveTag}`, 100),
        value: r.slug,
      };
    });

  return {
    type: DiscordResponseType.APPLICATION_COMMAND_AUTOCOMPLETE_RESULT,
    data: { choices: matches },
  };
}

export async function handleSlashCommand(
  interaction: DiscordInteraction,
  env: Env,
  ctx: ExecutionContext,
  fetchFn: typeof fetch = fetch,
): Promise<DiscordInteractionResponse> {
  const commandName = interaction.data?.name ?? "";
  const userId = getUserId(interaction);

  switch (commandName) {
    case "loker":
      return openStateAResponse(env.DB, userId, DiscordResponseType.CHANNEL_MESSAGE_WITH_SOURCE);
    case "saved":
      return openSavedResponse(env.DB, userId, 1, DiscordResponseType.CHANNEL_MESSAGE_WITH_SOURCE);
    case "sources":
      return openSourcesResponse(
        env.DB,
        { includeBackButtons: false },
        DiscordResponseType.CHANNEL_MESSAGE_WITH_SOURCE,
      );
    case "upload-loker":
      ctx.waitUntil(processUploadLoker(interaction, env, fetchFn));
      return {
        type: DiscordResponseType.DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE,
        data: { flags: EPHEMERAL_FLAG },
      };
    case "ajukan-role":
      ctx.waitUntil(processAjukanRole(interaction, env, fetchFn));
      return {
        type: DiscordResponseType.DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE,
        data: { flags: EPHEMERAL_FLAG },
      };
    case "setup-channel":
      return handleSetupChannel(interaction, env);
    case "admin-sources":
      return handleAdminSources(interaction, env);
    case "admin-roles":
      return handleAdminRoles(interaction, env);
    case "admin-delete-job":
      return handleAdminDeleteJob(interaction, env);
    default:
      return ephemeralTextResponse(`Perintah tidak dikenali: ${commandName}`);
  }
}
