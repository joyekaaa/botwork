import type { DailyAnnouncementSummary } from "../api/internal";
import type {
  EmploymentType,
  JobRow,
  RoleProposalRow,
  RoleRow,
  SourceCandidateRow,
  SourceLogRow,
  SourceRegistryRow,
  UserFilterState,
  WorkMode,
} from "../db/types";

export const EPHEMERAL_FLAG = 64;
export const ACCENT_COLOR = 0x2b2d31;

export const DiscordInteractionType = {
  PING: 1,
  APPLICATION_COMMAND: 2,
  MESSAGE_COMPONENT: 3,
  APPLICATION_COMMAND_AUTOCOMPLETE: 4,
  MODAL_SUBMIT: 5,
} as const;

export const DiscordResponseType = {
  PONG: 1,
  CHANNEL_MESSAGE_WITH_SOURCE: 4,
  DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE: 5,
  DEFERRED_UPDATE_MESSAGE: 6,
  UPDATE_MESSAGE: 7,
  APPLICATION_COMMAND_AUTOCOMPLETE_RESULT: 8,
  MODAL: 9,
} as const;

export interface DiscordEmbedField {
  name: string;
  value: string;
  inline?: boolean;
}

export interface DiscordEmbed {
  title?: string;
  description?: string;
  color?: number;
  fields?: DiscordEmbedField[];
  footer?: { text: string };
}

export interface DiscordSelectOption {
  label: string;
  value: string;
  description?: string;
  default?: boolean;
}

export interface DiscordButtonComponent {
  type: 2;
  style: 1 | 2 | 3 | 4 | 5;
  label: string;
  custom_id?: string;
  url?: string;
  disabled?: boolean;
}

export interface DiscordStringSelectComponent {
  type: 3;
  custom_id: string;
  options: DiscordSelectOption[];
  placeholder?: string;
  min_values?: number;
  max_values?: number;
  disabled?: boolean;
}

export interface DiscordTextInputComponent {
  type: 4;
  custom_id: string;
  style: 1 | 2;
  label: string;
  min_length?: number;
  max_length?: number;
  required?: boolean;
  value?: string;
  placeholder?: string;
}

export type DiscordComponent =
  | DiscordButtonComponent
  | DiscordStringSelectComponent
  | DiscordTextInputComponent;

export interface DiscordActionRow {
  type: 1;
  components: DiscordComponent[];
}

export interface DiscordMessagePayload {
  content?: string;
  embeds?: DiscordEmbed[];
  components?: DiscordActionRow[];
  flags?: number;
}

export interface DiscordModalPayload {
  custom_id: string;
  title: string;
  components: DiscordActionRow[];
}

export interface DiscordAutocompleteChoice {
  name: string;
  value: string;
}

export type DiscordInteractionResponse =
  | { type: 1 }
  | { type: 4 | 5 | 6 | 7; data?: DiscordMessagePayload }
  | { type: 8; data: { choices: DiscordAutocompleteChoice[] } }
  | { type: 9; data: DiscordModalPayload };

export interface DiscordCommandOption {
  name: string;
  type: number;
  value?: string | number | boolean;
  focused?: boolean;
}

export interface DiscordModalSubmitRow {
  type: 1;
  components: Array<{ type: 4; custom_id: string; value?: string }>;
}

export interface DiscordInteraction {
  type: number;
  id?: string;
  application_id?: string;
  token?: string;
  guild_id?: string;
  guild?: { id: string; name?: string };
  channel_id?: string;
  member?: { user?: { id: string; username?: string } };
  user?: { id: string; username?: string };
  message?: {
    id?: string;
    components?: DiscordActionRow[];
  };
  data?: {
    name?: string;
    options?: DiscordCommandOption[];
    custom_id?: string;
    component_type?: number;
    values?: string[];
    components?: DiscordModalSubmitRow[];
  };
}

export function truncateText(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  if (maxLen <= 3) return text.slice(0, maxLen);
  return `${text.slice(0, maxLen - 3)}...`;
}

function escapeLinkLabel(text: string): string {
  return text.replace(/\[/g, "\\[").replace(/\]/g, "\\]");
}

function sanitizeLinkUrl(url: string): string {
  return url.trim().replace(/\(/g, "%28").replace(/\)/g, "%29").replace(/\s+/g, "%20");
}

function isHttpUrl(url: string): boolean {
  return /^https?:\/\/\S+$/i.test(url.trim());
}

export function formatWorkMode(mode: WorkMode | string): string {
  switch (mode) {
    case "remote":
      return "Remote";
    case "hybrid":
      return "Hybrid";
    case "onsite":
      return "Onsite";
    default:
      return "Unspecified";
  }
}

export function formatEmploymentType(empType: EmploymentType | string): string {
  switch (empType) {
    case "full_time":
      return "Full-time";
    case "contract":
      return "Contract";
    case "freelance":
      return "Freelance";
    case "internship":
      return "Internship";
    default:
      return "Unspecified";
  }
}

export function formatDateWindowLabel(days: number, effectiveDate?: string | null): string {
  if (days <= 0) {
    return effectiveDate ? `Batch Terakhir (${effectiveDate})` : "Batch Terakhir";
  }
  return `${days} Hari Terakhir`;
}

export function formatWindowButtonLabel(days: number): string {
  if (days <= 0) return "Batch Terakhir";
  return `${days} Hari`;
}

function parseJsonStringSet(rawJson: string): Set<string> {
  try {
    const parsed = JSON.parse(rawJson) as unknown;
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.filter((item): item is string => typeof item === "string"));
  } catch {
    return new Set();
  }
}

export function formatJobListLine(job: JobRow, rank: number): string {
  const safeTitle = escapeLinkLabel(truncateText(job.title || "Tanpa Judul", 80));
  const titlePart = isHttpUrl(job.apply_url)
    ? `**[${safeTitle}](${sanitizeLinkUrl(job.apply_url)})**`
    : `**${safeTitle}**`;

  const modeParts = [formatWorkMode(job.work_mode)];
  if (job.employment_type && job.employment_type !== "unknown") {
    modeParts.push(formatEmploymentType(job.employment_type));
  }

  const location = job.location || "Lokasi tidak dicantumkan";
  const exp = job.exp_label || "Tidak dicantumkan";
  const salary = job.salary_display || "Undisclosed";

  return `#${rank} ${titlePart} — ${job.company}\n${location} · ${modeParts.join(" / ")} | ${exp} | ${salary} | ${job.source}`;
}

export function formatSourceLogsSummary(logs: SourceLogRow[]): string {
  if (logs.length === 0) {
    return "Belum ada log audit sumber untuk tanggal ini.";
  }

  const lines: string[] = [];
  let currentLength = 0;

  for (let i = 0; i < logs.length; i += 1) {
    const log = logs[i]!;
    const statusLabel =
      log.status === "ok_local_catchup" ? "ok (local catch-up)" : log.status;
    const catchupNote = log.needs_local_catchup === 1 ? " | perlu catch-up" : "";
    const errNote = log.error_summary ? ` | ${truncateText(log.error_summary, 40)}` : "";
    const line = `${log.source_name} (T${log.tier}) · ${statusLabel} | raw ${log.raw_fetched} | match ${log.matched_role} | baru ${log.newly_added}${catchupNote}${errNote}`;

    if (currentLength + line.length + 1 > 940) {
      const remaining = logs.length - i;
      lines.push(`... (+${remaining} sumber lainnya)`);
      break;
    }
    lines.push(line);
    currentLength += line.length + 1;
  }

  return lines.join("\n");
}

function describeActiveSalary(filter: UserFilterState): string {
  if (filter.salary_disclosed_only === 1) return "Ada Info Gaji";
  if (filter.salary_min_idr > 0) {
    const millions = Math.round(filter.salary_min_idr / 1_000_000);
    return `>= Rp ${millions} jt/bln`;
  }
  return "Semua Gaji";
}

export function buildDailyAnnouncementMessage(
  summary: DailyAnnouncementSummary,
): DiscordMessagePayload {
  const lines = summary.roleCounts.map(
    (role) => `- **${role.displayName}**: ${role.count} loker`,
  );
  const description = [
    `Total loker baru hari ini: **${summary.totalNewJobs}**`,
    ...(lines.length > 0 ? ["", ...lines] : []),
  ].join("\n");

  return {
    embeds: [
      {
        title: `Job Radar Harian · ${summary.runDate}`,
        description: truncateText(description, 4000),
        color: ACCENT_COLOR,
        footer: { text: "Klik tombol di bawah untuk mencari dan menyaring loker secara privat." },
      },
    ],
    components: [
      {
        type: 1,
        components: [
          {
            type: 2,
            style: 1,
            label: "Cari & Filter Loker",
            custom_id: "open_loker",
          },
        ],
      },
    ],
  };
}

export function buildStateAMessage(
  roles: RoleRow[],
  filter: UserFilterState,
): DiscordMessagePayload {
  const effectiveRoles: Array<{ slug: string; display_name: string }> =
    roles.length > 0
      ? roles.slice(0, 25)
      : [{ slug: filter.role_slug || "ui-ux-design", display_name: filter.role_slug || "UI/UX & Product Design" }];

  const selectedRoleSlug = effectiveRoles.some((r) => r.slug === filter.role_slug)
    ? filter.role_slug
    : effectiveRoles[0]!.slug;

  const workModes = parseJsonStringSet(filter.work_modes_json);
  const empTypes = parseJsonStringSet(filter.employment_types_json);

  const modeOptions: Array<{ value: string; label: string; active: boolean }> = [
    { value: "mode:remote", label: "Remote", active: workModes.has("remote") },
    { value: "mode:hybrid", label: "Hybrid", active: workModes.has("hybrid") },
    { value: "mode:onsite", label: "Onsite", active: workModes.has("onsite") },
    { value: "type:full_time", label: "Full-time", active: empTypes.has("full_time") },
    { value: "type:contract", label: "Contract", active: empTypes.has("contract") },
    { value: "type:freelance", label: "Freelance", active: empTypes.has("freelance") },
    { value: "type:internship", label: "Internship", active: empTypes.has("internship") },
  ];

  const expOptions: Array<{ value: string; label: string }> = [
    { value: "all", label: "Semua Pengalaman" },
    { value: "0-1", label: "0-1 Tahun (Fresh Grad)" },
    { value: "1-3", label: "1-3 Tahun" },
    { value: "3-5", label: "3-5 Tahun" },
    { value: "5+", label: "5+ Tahun" },
  ];

  const salaryKey =
    filter.salary_disclosed_only === 1
      ? "disclosed"
      : filter.salary_min_idr > 0
        ? String(filter.salary_min_idr)
        : "all";

  const salaryOptions: Array<{ value: string; label: string }> = [
    { value: "all", label: "Semua Gaji" },
    { value: "disclosed", label: "Ada Info Gaji" },
    { value: "7000000", label: ">= Rp 7 jt/bln" },
    { value: "10000000", label: ">= Rp 10 jt/bln" },
    { value: "15000000", label: ">= Rp 15 jt/bln" },
    { value: "25000000", label: ">= Rp 25 jt/bln" },
  ];

  const activeModeLabels = modeOptions.filter((o) => o.active).map((o) => o.label);
  const roleLabel =
    effectiveRoles.find((r) => r.slug === selectedRoleSlug)?.display_name ?? selectedRoleSlug;

  const descriptionLines = [
    `**Role:** ${roleLabel}`,
    `**Mode & Tipe:** ${activeModeLabels.length > 0 ? activeModeLabels.join(", ") : "Semua"}`,
    `**Pengalaman:** ${expOptions.find((e) => e.value === filter.exp_bucket)?.label ?? "Semua Pengalaman"} | **Gaji:** ${describeActiveSalary(filter)}`,
    `**Rentang Waktu:** ${formatDateWindowLabel(filter.date_window_days)}`,
  ];
  if (roles.length === 0) {
    descriptionLines.push("", "Catatan: Belum ada role aktif terdaftar di database.");
  }

  return {
    flags: EPHEMERAL_FLAG,
    embeds: [
      {
        title: "Filter Loker",
        description: descriptionLines.join("\n"),
        color: ACCENT_COLOR,
      },
    ],
    components: [
      {
        type: 1,
        components: [
          {
            type: 3,
            custom_id: "filter_role",
            placeholder: "Pilih Job Role",
            options: effectiveRoles.map((role) => ({
              label: truncateText(role.display_name, 100),
              value: role.slug,
              default: role.slug === selectedRoleSlug,
            })),
          },
        ],
      },
      {
        type: 1,
        components: [
          {
            type: 3,
            custom_id: "filter_mode",
            placeholder: "Work Mode & Tipe Kerja (kosong = Semua)",
            min_values: 0,
            max_values: 3,
            options: modeOptions.map((opt) => ({
              label: opt.label,
              value: opt.value,
              default: opt.active,
            })),
          },
        ],
      },
      {
        type: 1,
        components: [
          {
            type: 3,
            custom_id: "filter_exp",
            placeholder: "Pilih Pengalaman",
            options: expOptions.map((opt) => ({
              label: opt.label,
              value: opt.value,
              default: opt.value === filter.exp_bucket,
            })),
          },
        ],
      },
      {
        type: 1,
        components: [
          {
            type: 3,
            custom_id: "filter_salary",
            placeholder: "Pilih Filter Gaji",
            options: salaryOptions.map((opt) => ({
              label: opt.label,
              value: opt.value,
              default: opt.value === salaryKey,
            })),
          },
        ],
      },
      {
        type: 1,
        components: [
          {
            type: 2,
            style: 1,
            label: "Tampilkan Loker",
            custom_id: "view_jobs:1",
          },
          {
            type: 2,
            style: 2,
            label: formatWindowButtonLabel(filter.date_window_days),
            custom_id: "cycle_window",
          },
          {
            type: 2,
            style: 2,
            label: "Log Sumber",
            custom_id: "view_sources",
          },
        ],
      },
    ],
  };
}

export function buildStateBMessage(opts: {
  roleDisplayName: string;
  filter: UserFilterState;
  jobs: JobRow[];
  total: number;
  page: number;
  pageSize: number;
  effectiveDate: string | null;
  sourceLogs: SourceLogRow[];
}): DiscordMessagePayload {
  const totalPages = Math.max(1, Math.ceil(opts.total / opts.pageSize));
  const currentPage = Math.min(Math.max(1, opts.page), totalPages);

  const headerLine = `Ditemukan **${opts.total}** loker · Halaman ${currentPage}/${totalPages}`;
  const bodyLines =
    opts.jobs.length > 0
      ? opts.jobs.map((job, idx) => formatJobListLine(job, idx + 1)).join("\n\n")
      : "Tidak ada loker yang cocok dengan filter saat ini.";

  const fields: DiscordEmbedField[] = [];
  if (opts.total < 20) {
    fields.push({
      name: "Audit Log Sumber",
      value: formatSourceLogsSummary(opts.sourceLogs),
    });
  }

  const components: DiscordActionRow[] = [];
  if (opts.jobs.length > 0) {
    components.push({
      type: 1,
      components: [
        {
          type: 3,
          custom_id: `job_detail:${currentPage}`,
          placeholder: `Pilih detail loker (#1-#${opts.jobs.length})`,
          options: opts.jobs.map((job, idx) => ({
            label: truncateText(`#${idx + 1} ${job.title} — ${job.company}`, 100),
            value: job.id,
            description: truncateText(
              `${job.location || "Unspecified"} · ${job.salary_display || "Undisclosed"}`,
              100,
            ),
          })),
        },
      ],
    });
  }

  components.push({
    type: 1,
    components: [
      {
        type: 2,
        style: 2,
        label: "Prev",
        custom_id: `view_jobs:${currentPage - 1}`,
        disabled: currentPage <= 1,
      },
      {
        type: 2,
        style: 2,
        label: `Hal ${currentPage}/${totalPages}`,
        custom_id: "page_indicator",
        disabled: true,
      },
      {
        type: 2,
        style: 2,
        label: "Next",
        custom_id: `view_jobs:${currentPage + 1}`,
        disabled: currentPage >= totalPages,
      },
      {
        type: 2,
        style: 2,
        label: "Ubah Filter",
        custom_id: "edit_filter",
      },
      {
        type: 2,
        style: 2,
        label: "Log Sumber",
        custom_id: "view_sources",
      },
    ],
  });

  if (opts.jobs.length > 0) {
    components.push({
      type: 1,
      components: [
        {
          type: 2,
          style: 1,
          label: "Kirim Halaman Ini ke DM",
          custom_id: `dm_page:${currentPage}`,
        },
      ],
    });
  }

  return {
    flags: EPHEMERAL_FLAG,
    embeds: [
      {
        title: truncateText(
          `${opts.roleDisplayName} · ${formatDateWindowLabel(opts.filter.date_window_days, opts.effectiveDate)}`,
          256,
        ),
        description: truncateText(`${headerLine}\n\n${bodyLines}`, 4096),
        color: ACCENT_COLOR,
        fields,
      },
    ],
    components,
  };
}

export function buildStateCMessage(
  job: JobRow,
  page: number,
  isBookmarked: boolean,
  statusNote?: string,
): DiscordMessagePayload {
  const excerpt = truncateText(
    job.requirements_excerpt?.trim() || "Tidak ada ringkasan requirement.",
    1500,
  );
  const postedText = job.date_posted ? ` | Diposting: ${job.date_posted}` : "";
  const descriptionParts = [
    `**Lokasi:** ${job.location || "Tidak dicantumkan"} · ${formatWorkMode(job.work_mode)} | ${formatEmploymentType(job.employment_type)}`,
    `**Pengalaman:** ${job.exp_label || "Tidak dicantumkan"} | **Senioritas:** ${job.seniority}`,
    `**Gaji:** ${job.salary_display || "Undisclosed"}`,
    `**Sumber:** ${job.source} | **Ditemukan:** ${job.date_found}${postedText}`,
    "",
    "**Ringkasan Requirement**",
    excerpt,
  ];
  if (statusNote) {
    descriptionParts.push("", `**Status:** ${statusNote}`);
  }

  const buttons: DiscordButtonComponent[] = [];
  if (isHttpUrl(job.apply_url)) {
    buttons.push({
      type: 2,
      style: 5,
      label: "Apply Sekarang",
      url: job.apply_url.trim(),
    });
  }
  buttons.push(
    {
      type: 2,
      style: 1,
      label: isBookmarked ? "Hapus Simpan" : "Simpan",
      custom_id: `bookmark:${job.id}`,
    },
    {
      type: 2,
      style: 2,
      label: "Kirim ke DM",
      custom_id: `dm_job:${job.id}`,
    },
    {
      type: 2,
      style: 2,
      label: "Kembali",
      custom_id: `view_jobs:${page}`,
    },
  );

  return {
    flags: EPHEMERAL_FLAG,
    embeds: [
      {
        title: truncateText(`${job.title} — ${job.company}`, 256),
        description: truncateText(descriptionParts.join("\n"), 4096),
        color: ACCENT_COLOR,
      },
    ],
    components: [{ type: 1, components: buttons }],
  };
}

export function buildSavedMessage(
  jobs: JobRow[],
  total: number,
  page: number,
  pageSize = 5,
): DiscordMessagePayload {
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const currentPage = Math.min(Math.max(1, page), totalPages);

  if (jobs.length === 0) {
    return {
      flags: EPHEMERAL_FLAG,
      embeds: [
        {
          title: "Lowongan Tersimpan",
          description:
            "Belum ada lowongan tersimpan. Buka /loker lalu tekan Simpan pada detail lowongan.",
          color: ACCENT_COLOR,
        },
      ],
    };
  }

  const listText = jobs.map((job, idx) => formatJobListLine(job, idx + 1)).join("\n\n");
  const selectOptions = jobs.map((job, idx) => ({
    label: truncateText(`#${idx + 1} ${job.title} — ${job.company}`, 100),
    value: job.id,
  }));

  return {
    flags: EPHEMERAL_FLAG,
    embeds: [
      {
        title: `Lowongan Tersimpan · ${total} total`,
        description: truncateText(
          `Halaman ${currentPage}/${totalPages}\n\n${listText}`,
          4096,
        ),
        color: ACCENT_COLOR,
      },
    ],
    components: [
      {
        type: 1,
        components: [
          {
            type: 3,
            custom_id: `saved_remove:${currentPage}`,
            placeholder: "Hapus loker dari bookmark...",
            options: selectOptions,
          },
        ],
      },
      {
        type: 1,
        components: [
          {
            type: 3,
            custom_id: `saved_dm:${currentPage}`,
            placeholder: "Kirim loker tersimpan ke DM...",
            options: selectOptions,
          },
        ],
      },
      {
        type: 1,
        components: [
          {
            type: 2,
            style: 2,
            label: "Prev",
            custom_id: `saved_page:${currentPage - 1}`,
            disabled: currentPage <= 1,
          },
          {
            type: 2,
            style: 2,
            label: `Hal ${currentPage}/${totalPages}`,
            custom_id: "saved_page_indicator",
            disabled: true,
          },
          {
            type: 2,
            style: 2,
            label: "Next",
            custom_id: `saved_page:${currentPage + 1}`,
            disabled: currentPage >= totalPages,
          },
          {
            type: 2,
            style: 1,
            label: "Kirim Halaman Ini ke DM",
            custom_id: `saved_dm_page:${currentPage}`,
          },
        ],
      },
    ],
  };
}

export function buildSourcesMessage(opts: {
  activeSources: SourceRegistryRow[];
  latestRunDate: string | null;
  roleLogs: Array<{ roleDisplayName: string; roleSlug: string; logs: SourceLogRow[] }>;
  includeBackButtons?: boolean;
}): DiscordMessagePayload {
  const tier1Count = opts.activeSources.filter((s) => s.tier === 1).length;
  const tier2Count = opts.activeSources.filter((s) => s.tier === 2).length;
  const sourceLabels = opts.activeSources.map((s) => `${s.adapter}:${s.slug_or_key}`);
  const sourcesLine =
    sourceLabels.length > 0
      ? truncateText(sourceLabels.join(", "), 1200)
      : "Belum ada sumber aktif terdaftar.";

  const description = [
    `**Sumber Aktif:** ${opts.activeSources.length} total (Tier 1: ${tier1Count} | Tier 2: ${tier2Count})`,
    `**Tanggal Audit Terbaru:** ${opts.latestRunDate ?? "Belum ada"}`,
    "",
    `**Daftar Sumber:** ${sourcesLine}`,
  ].join("\n");

  const title = "Sumber Aktif & Audit Log";
  const clampedDesc = truncateText(description, 4096);
  let budget = 5500 - title.length - clampedDesc.length;
  const fields: DiscordEmbedField[] = [];

  for (const entry of opts.roleLogs.slice(0, 25)) {
    const name = truncateText(`${entry.roleDisplayName} (${entry.roleSlug})`, 256);
    const value = formatSourceLogsSummary(entry.logs);
    const needed = name.length + value.length;
    if (budget - needed < 0) {
      if (budget > 80) {
        fields.push({
          name: "Catatan",
          value: truncateText(
            `Sebagian log role lain dipersingkat agar sesuai batas embed Discord.`,
            Math.min(200, budget - 10),
          ),
        });
      }
      break;
    }
    fields.push({ name, value });
    budget -= needed;
  }

  const components: DiscordActionRow[] = opts.includeBackButtons
    ? [
        {
          type: 1,
          components: [
            { type: 2, style: 2, label: "Ubah Filter", custom_id: "edit_filter" },
            { type: 2, style: 1, label: "Tampilkan Loker", custom_id: "view_jobs:1" },
          ],
        },
      ]
    : [];

  return {
    flags: EPHEMERAL_FLAG,
    embeds: [
      {
        title,
        description: clampedDesc,
        color: ACCENT_COLOR,
        fields,
      },
    ],
    ...(components.length > 0 ? { components } : {}),
  };
}

export function buildUploadManualPromptMessage(
  shortId: string,
  url: string,
  reason: string,
): DiscordMessagePayload {
  return {
    flags: EPHEMERAL_FLAG,
    embeds: [
      {
        title: "Detail Loker Perlu Diisi Manual",
        description: truncateText(
          `Tautan tidak dapat diekstrak otomatis: ${reason}\n\n**URL:** ${url}\n\nKlik tombol di bawah untuk melengkapi detail lowongan secara manual.`,
          4096,
        ),
        color: ACCENT_COLOR,
      },
    ],
    components: [
      {
        type: 1,
        components: [
          {
            type: 2,
            style: 1,
            label: "Isi Detail Manual",
            custom_id: `ul_manual:${shortId}`,
          },
        ],
      },
    ],
  };
}

export function buildManualUploadModal(
  shortId: string,
  prefill?: {
    title?: string;
    company?: string;
    location?: string;
    work_mode?: string;
    notes?: string;
  },
): DiscordModalPayload {
  const makeInput = (
    custom_id: string,
    label: string,
    style: 1 | 2,
    required: boolean,
    max_length: number,
    placeholder: string,
    value?: string,
  ): DiscordActionRow => ({
    type: 1,
    components: [
      {
        type: 4,
        custom_id,
        label,
        style,
        required,
        max_length,
        placeholder,
        ...(value ? { value: truncateText(value, max_length) } : {}),
      },
    ],
  });

  return {
    custom_id: `ul_modal:${shortId}`,
    title: "Isi Detail Loker Manual",
    components: [
      makeInput("title", "Judul Posisi", 1, true, 150, "Contoh: Product Designer", prefill?.title),
      makeInput(
        "company",
        "Nama Perusahaan",
        1,
        true,
        120,
        "Contoh: Acme Indonesia",
        prefill?.company,
      ),
      makeInput(
        "location",
        "Lokasi",
        1,
        false,
        120,
        "Contoh: Jakarta / Remote",
        prefill?.location,
      ),
      makeInput(
        "work_mode",
        "Work Mode (remote / hybrid / onsite)",
        1,
        false,
        20,
        "remote | hybrid | onsite",
        prefill?.work_mode && prefill.work_mode !== "unknown" ? prefill.work_mode : undefined,
      ),
      makeInput(
        "notes",
        "Catatan / Ringkasan Requirement",
        2,
        false,
        1500,
        "Ringkasan kualifikasi atau catatan tambahan",
        prefill?.notes,
      ),
    ],
  };
}

export function buildAdminApprovalCard(opts: {
  job: JobRow;
  submitterId: string;
  guildId: string;
  candidate?: SourceCandidateRow | null;
  decisionText?: string;
}): DiscordMessagePayload {
  const lines = [
    `**Judul:** ${opts.job.title} — ${opts.job.company}`,
    `**Role:** ${opts.job.role_slug} | **Mode:** ${formatWorkMode(opts.job.work_mode)} | **Lokasi:** ${opts.job.location || "Tidak dicantumkan"}`,
    `**URL:** ${opts.job.apply_url}`,
    `**Pengirim:** <@${opts.submitterId}> | **Guild:** ${opts.guildId} | **Job ID:** ${opts.job.id}`,
  ];

  if (opts.job.requirements_excerpt) {
    lines.push("", `**Catatan/Requirement:** ${truncateText(opts.job.requirements_excerpt, 700)}`);
  }

  if (opts.candidate) {
    lines.push(
      "",
      `**Kandidat Sumber Baru:** ${opts.candidate.display_name} (${opts.candidate.detected_adapter}:${opts.candidate.detected_slug}) · probe ${opts.candidate.probe_job_count} loker`,
    );
  }

  if (opts.decisionText) {
    lines.push("", `**Keputusan:** ${opts.decisionText}`);
  }

  const disabled = Boolean(opts.decisionText);
  const buttons: DiscordButtonComponent[] = opts.candidate
    ? [
        {
          type: 2,
          style: 3,
          label: "Approve Loker + Sumber",
          custom_id: `adm_approve_both:${opts.job.id}:${opts.candidate.id}`,
          disabled,
        },
        {
          type: 2,
          style: 1,
          label: "Loker Saja",
          custom_id: `adm_approve_job_only:${opts.job.id}:${opts.candidate.id}`,
          disabled,
        },
        {
          type: 2,
          style: 4,
          label: "Tolak Semua",
          custom_id: `adm_reject_all:${opts.job.id}:${opts.candidate.id}`,
          disabled,
        },
      ]
    : [
        {
          type: 2,
          style: 3,
          label: "Approve Loker",
          custom_id: `adm_approve_job:${opts.job.id}`,
          disabled,
        },
        {
          type: 2,
          style: 4,
          label: "Tolak Loker",
          custom_id: `adm_reject_job:${opts.job.id}`,
          disabled,
        },
      ];

  return {
    embeds: [
      {
        title: `Moderasi Loker Manual · ${opts.job.id}`,
        description: truncateText(lines.join("\n"), 4096),
        color: ACCENT_COLOR,
      },
    ],
    components: [{ type: 1, components: buttons }],
  };
}

export function buildDmJobsPayload(jobs: JobRow[], header: string): DiscordMessagePayload {
  if (jobs.length === 1) {
    const job = jobs[0]!;
    const excerpt = truncateText(
      job.requirements_excerpt?.trim() || "Tidak ada ringkasan requirement.",
      1500,
    );
    const description = [
      `**Lokasi:** ${job.location || "Tidak dicantumkan"} · ${formatWorkMode(job.work_mode)} | ${formatEmploymentType(job.employment_type)}`,
      `**Pengalaman:** ${job.exp_label || "Tidak dicantumkan"} | **Gaji:** ${job.salary_display || "Undisclosed"}`,
      `**Sumber:** ${job.source}`,
      "",
      "**Ringkasan Requirement**",
      excerpt,
    ].join("\n");

    const components: DiscordActionRow[] = isHttpUrl(job.apply_url)
      ? [
          {
            type: 1,
            components: [
              { type: 2, style: 5, label: "Apply Sekarang", url: job.apply_url.trim() },
            ],
          },
        ]
      : [];

    return {
      embeds: [
        {
          title: truncateText(`${job.title} — ${job.company}`, 256),
          description: truncateText(description, 4096),
          color: ACCENT_COLOR,
        },
      ],
      ...(components.length > 0 ? { components } : {}),
    };
  }

  const lines = jobs.map((job, idx) => formatJobListLine(job, idx + 1)).join("\n\n");
  return {
    embeds: [
      {
        title: truncateText(header, 256),
        description: truncateText(lines || "Tidak ada lowongan.", 4096),
        color: ACCENT_COLOR,
      },
    ],
  };
}

export function buildRoleProposalApprovalCard(opts: {
  proposal: RoleProposalRow;
  marketSummary: string;
  decisionText?: string;
}): DiscordMessagePayload {
  let keywords: string[] = [];
  try {
    const parsed = JSON.parse(opts.proposal.keywords_json) as unknown;
    if (Array.isArray(parsed)) {
      keywords = parsed.filter((x): x is string => typeof x === "string");
    }
  } catch {
    keywords = [];
  }

  const lines = [
    `**Nama:** ${opts.proposal.display_name} (\`${opts.proposal.slug}\`)`,
    `**Kata Kunci:** ${keywords.join(", ") || "-"}`,
    `**Cek Pasar:** ${opts.marketSummary}`,
    `**Pengaju:** <@${opts.proposal.submitted_by_discord_id}> | **Guild:** ${opts.proposal.guild_id || "-"} | **Prioritas Default:** 55`,
  ];

  if (opts.proposal.notes) {
    lines.push("", `**Catatan:** ${truncateText(opts.proposal.notes, 500)}`);
  }

  if (opts.decisionText) {
    lines.push("", `**Keputusan:** ${opts.decisionText}`);
  }

  const disabled = Boolean(opts.decisionText);
  return {
    embeds: [
      {
        title: `Moderasi Usulan Role · ${opts.proposal.id}`,
        description: truncateText(lines.join("\n"), 4096),
        color: ACCENT_COLOR,
      },
    ],
    components: [
      {
        type: 1,
        components: [
          {
            type: 2,
            style: 3,
            label: "Approve Role",
            custom_id: `adm_approve_role:${opts.proposal.id}`,
            disabled,
          },
          {
            type: 2,
            style: 4,
            label: "Tolak Role",
            custom_id: `adm_reject_role:${opts.proposal.id}`,
            disabled,
          },
        ],
      },
    ],
  };
}
