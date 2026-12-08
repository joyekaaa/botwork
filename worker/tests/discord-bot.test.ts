import { describe, expect, it, vi } from "vitest";
import { createTestD1 } from "./helpers/d1-sqlite";
import worker, { handleWorkerFetch } from "../src/index";
import { normalizeSubmittedUrl } from "../src/discord/commands";
import { verifyDiscordSignature } from "../src/discord/verify";
import { announceDailySummary } from "../src/discord/rest";
import { DISCORD_COMMANDS, registerDiscordCommands } from "../scripts/register-commands";
import type { Env } from "../src/db/types";

const EMOJI_PATTERN = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

async function createEd25519TestKeys(): Promise<{
  publicKeyHex: string;
  privateKey: CryptoKey;
}> {
  const keyPair = (await crypto.subtle.generateKey(
    { name: "Ed25519" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const rawPub = new Uint8Array(
    (await crypto.subtle.exportKey("raw", keyPair.publicKey)) as ArrayBuffer,
  );
  return {
    publicKeyHex: bytesToHex(rawPub),
    privateKey: keyPair.privateKey,
  };
}

async function signDiscordPayload(
  privateKey: CryptoKey,
  timestamp: string,
  rawBody: string,
): Promise<string> {
  const message = new TextEncoder().encode(timestamp + rawBody);
  const sig = new Uint8Array(await crypto.subtle.sign("Ed25519", privateKey, message));
  return bytesToHex(sig);
}

function makeEnv(
  db: D1Database,
  publicKeyHex: string,
  overrides: Partial<Env> = {},
): Env {
  return {
    DB: db,
    DISCORD_PUBLIC_KEY: publicKeyHex,
    DISCORD_BOT_TOKEN: "bot-token-test",
    DISCORD_APPLICATION_ID: "app-123",
    OWNER_DISCORD_ID: "owner-1",
    INTERNAL_API_TOKEN: "internal-token-test",
    GITHUB_DISPATCH_TOKEN: "ghp-test",
    GITHUB_REPO: "owner/job-radar-discord",
    ...overrides,
  };
}

function makeExecutionContext(): {
  ctx: ExecutionContext;
  waitUntilPromises: Promise<unknown>[];
} {
  const waitUntilPromises: Promise<unknown>[] = [];
  const ctx = {
    waitUntil(promise: Promise<unknown>) {
      waitUntilPromises.push(promise);
    },
    passThroughOnException() {},
    props: {},
  } as unknown as ExecutionContext;
  return { ctx, waitUntilPromises };
}

async function signedInteractionRequest(
  privateKey: CryptoKey,
  payload: unknown,
  timestamp = "1733184000",
): Promise<Request> {
  const rawBody = JSON.stringify(payload);
  const signature = await signDiscordPayload(privateKey, timestamp, rawBody);
  return new Request("https://worker.example/discord/interactions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Signature-Ed25519": signature,
      "X-Signature-Timestamp": timestamp,
    },
    body: rawBody,
  });
}

async function seedDefaultRolesAndGuilds(db: D1Database): Promise<void> {
  await db.batch([
    db
      .prepare(
        `INSERT INTO roles (slug, display_name, keywords_json, exclude_keywords_json, queries_json, is_active, sort_order)
         VALUES (?, ?, '["ui/ux","product designer"]', '[]', '[]', 1, 1)`,
      )
      .bind("ui-ux-design", "UI/UX & Product Design"),
    db
      .prepare(
        `INSERT INTO roles (slug, display_name, keywords_json, exclude_keywords_json, queries_json, is_active, sort_order)
         VALUES (?, ?, '["business analyst"]', '[]', '[]', 1, 2)`,
      )
      .bind("business-analyst", "Business Analyst"),
    db
      .prepare(
        `INSERT INTO guilds (guild_id, guild_name, announce_channel_id, admin_channel_id, is_admin_guild, is_active)
         VALUES (?, ?, ?, ?, 1, 1)`,
      )
      .bind("guild-admin", "Admin Server", "chan-announce-admin", "chan-admin-mod"),
    db
      .prepare(
        `INSERT INTO guilds (guild_id, guild_name, announce_channel_id, admin_channel_id, is_admin_guild, is_active)
         VALUES (?, ?, ?, NULL, 0, 1)`,
      )
      .bind("guild-friends", "Friends Server", "chan-announce-friends"),
  ]);
}

async function seedSampleJobs(db: D1Database, count = 7): Promise<void> {
  await db
    .prepare(
      `INSERT INTO daily_runs (run_date, run_mode, started_at, finished_at, total_new_jobs)
       VALUES ('2026-12-04', 'cloud', '2026-12-04T02:00:00Z', '2026-12-04T02:05:00Z', ?)`,
    )
    .bind(count)
    .run();

  for (let i = 1; i <= count; i += 1) {
    const id = `job-${i}`;
    await db
      .prepare(
        `INSERT INTO jobs (
           id, role_slug, source, company, title, location,
           work_mode, employment_type, seniority,
           exp_min_years, exp_max_years, exp_label,
           estimated_monthly_idr, salary_display, requirements_excerpt,
           apply_url, normalized_url, fingerprint,
           date_posted, date_found, ingest_mode, approval_status, created_at
         ) VALUES (?, 'ui-ux-design', 'greenhouse:acme', ?, ?, 'Jakarta, Indonesia',
                   'remote', 'full_time', 'mid', 2, 4, '2-4 thn',
                   15000000, 'Rp 15 jt/bln', ?, ?, ?, ?,
                   '2026-12-04', '2026-12-04', 'cloud', 'approved', ?)`,
      )
      .bind(
        id,
        `Company ${i}`,
        `Product Designer ${i}`,
        `Requirements for job ${i}: Figma, Design System, Prototyping.`,
        `https://boards.greenhouse.io/acme/jobs/${i}`,
        `https://boards.greenhouse.io/acme/jobs/${i}`,
        `company ${i}::product designer ${i}`,
        `2026-12-04T02:00:0${Math.min(9, i)}Z`,
      )
      .run();
  }

  await db.batch([
    db
      .prepare(
        `INSERT INTO daily_source_logs (
           run_date, role_slug, source_name, tier, status,
           raw_fetched, matched_role, dedup_skipped, newly_added, needs_local_catchup
         ) VALUES ('2026-12-04', 'ui-ux-design', 'greenhouse:acme', 1, 'ok', 20, 8, 1, 7, 0)`,
      ),
    db
      .prepare(
        `INSERT INTO daily_source_logs (
           run_date, role_slug, source_name, tier, status,
           raw_fetched, matched_role, dedup_skipped, newly_added, needs_local_catchup, error_summary
         ) VALUES ('2026-12-04', 'ui-ux-design', 'jobspy:linkedin', 2, 'blocked', 0, 0, 0, 0, 1, 'HTTP 429')`,
      ),
  ]);
}

function collectAllStrings(obj: unknown, out: string[] = []): string[] {
  if (typeof obj === "string") {
    out.push(obj);
  } else if (Array.isArray(obj)) {
    for (const item of obj) collectAllStrings(item, out);
  } else if (obj && typeof obj === "object") {
    for (const val of Object.values(obj)) collectAllStrings(val, out);
  }
  return out;
}

describe("Discord Bot HTTP Interactions, Minimalist UI & Commands", () => {
  it("test_signature_verification_and_ping", async () => {
    const { publicKeyHex, privateKey } = await createEd25519TestKeys();
    const db = createTestD1();
    const env = makeEnv(db, publicKeyHex);
    const { ctx } = makeExecutionContext();

    const pingBody = JSON.stringify({ type: 1 });
    const ts = "1733184000";
    const validSig = await signDiscordPayload(privateKey, ts, pingBody);

    expect(await verifyDiscordSignature(pingBody, validSig, ts, publicKeyHex)).toBe(true);
    expect(await verifyDiscordSignature(pingBody + " ", validSig, ts, publicKeyHex)).toBe(false);
    expect(await verifyDiscordSignature(pingBody, "00".repeat(64), ts, publicKeyHex)).toBe(false);
    expect(await verifyDiscordSignature(pingBody, "not-hex", ts, publicKeyHex)).toBe(false);

    const pingReq = await signedInteractionRequest(privateKey, { type: 1 }, ts);
    const pingRes = await worker.fetch(pingReq, env, ctx);
    expect(pingRes.status).toBe(200);
    expect(await pingRes.json()).toEqual({ type: 1 });

    const invalidReq = new Request("https://worker.example/discord/interactions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Signature-Ed25519": "ab".repeat(64),
        "X-Signature-Timestamp": ts,
      },
      body: pingBody,
    });
    const invalidRes = await worker.fetch(invalidReq, env, ctx);
    expect(invalidRes.status).toBe(401);

    const healthRes = await worker.fetch(new Request("https://worker.example/health"), env, ctx);
    expect(healthRes.status).toBe(200);
    expect(await healthRes.json()).toEqual({ ok: true });

    expect(
      normalizeSubmittedUrl(
        "https://www.linkedin.com/jobs/view/12345/?trk=public_jobs_topcard&utm_source=feed&ref=abc&id=99",
      ),
    ).toBe("https://www.linkedin.com/jobs/view/12345?id=99");
  });

  it("test_guild_allowlist_blocks_unregistered_server_except_owner_setup", async () => {
    const { publicKeyHex, privateKey } = await createEd25519TestKeys();
    const db = createTestD1();
    const env = makeEnv(db, publicKeyHex);
    const { ctx } = makeExecutionContext();

    // Unregistered server /loker is rejected ephemerally
    const lokerBlockedReq = await signedInteractionRequest(privateKey, {
      type: 2,
      id: "int-1",
      application_id: env.DISCORD_APPLICATION_ID,
      token: "tok-1",
      guild_id: "guild-new",
      member: { user: { id: "user-2", username: "friend" } },
      data: { name: "loker", options: [] },
    });
    const lokerBlockedRes = await worker.fetch(lokerBlockedReq, env, ctx);
    expect(lokerBlockedRes.status).toBe(200);
    const lokerBlockedJson = (await lokerBlockedRes.json()) as {
      type: number;
      data: { flags: number; content: string };
    };
    expect(lokerBlockedJson.type).toBe(4);
    expect(lokerBlockedJson.data.flags).toBe(64);
    expect(lokerBlockedJson.data.content.toLowerCase()).toContain("belum terdaftar");

    // Non-owner /setup-channel on unregistered server is refused
    const nonOwnerSetupReq = await signedInteractionRequest(privateKey, {
      type: 2,
      id: "int-2",
      application_id: env.DISCORD_APPLICATION_ID,
      token: "tok-2",
      guild_id: "guild-new",
      member: { user: { id: "user-2", username: "friend" } },
      data: {
        name: "setup-channel",
        options: [{ name: "announce_channel", type: 7, value: "chan-1" }],
      },
    });
    const nonOwnerSetupRes = await worker.fetch(nonOwnerSetupReq, env, ctx);
    expect(nonOwnerSetupRes.status).toBe(200);
    const nonOwnerSetupJson = (await nonOwnerSetupRes.json()) as {
      type: number;
      data: { flags: number };
    };
    expect(nonOwnerSetupJson.type).toBe(4);
    expect(nonOwnerSetupJson.data.flags).toBe(64);

    // Owner /setup-channel on unregistered server succeeds and persists guild
    const ownerSetupReq = await signedInteractionRequest(privateKey, {
      type: 2,
      id: "int-3",
      application_id: env.DISCORD_APPLICATION_ID,
      token: "tok-3",
      guild_id: "guild-new",
      guild: { id: "guild-new", name: "Kawan Dev Server" },
      member: { user: { id: env.OWNER_DISCORD_ID, username: "joy" } },
      data: {
        name: "setup-channel",
        options: [
          { name: "announce_channel", type: 7, value: "chan-announce-1" },
          { name: "admin_channel", type: 7, value: "chan-admin-1" },
          { name: "is_admin_guild", type: 5, value: true },
        ],
      },
    });
    const ownerSetupRes = await worker.fetch(ownerSetupReq, env, ctx);
    expect(ownerSetupRes.status).toBe(200);
    const ownerSetupJson = (await ownerSetupRes.json()) as {
      type: number;
      data: { flags: number; content?: string; embeds?: unknown[] };
    };
    expect(ownerSetupJson.type).toBe(4);
    expect(ownerSetupJson.data.flags).toBe(64);

    const guildRow = await db
      .prepare("SELECT * FROM guilds WHERE guild_id = ?")
      .bind("guild-new")
      .first<{
        guild_id: string;
        announce_channel_id: string;
        admin_channel_id: string;
        is_admin_guild: number;
        is_active: number;
      }>();
    expect(guildRow).toBeTruthy();
    expect(guildRow?.announce_channel_id).toBe("chan-announce-1");
    expect(guildRow?.admin_channel_id).toBe("chan-admin-1");
    expect(guildRow?.is_admin_guild).toBe(1);
    expect(guildRow?.is_active).toBe(1);

    // Now /loker works on guild-new
    await db
      .prepare(
        "INSERT INTO roles (slug, display_name, keywords_json, is_active, sort_order) VALUES ('ui-ux-design', 'UI/UX', '[]', 1, 1)",
      )
      .run();
    const allowedLokerReq = await signedInteractionRequest(privateKey, {
      type: 2,
      id: "int-4",
      application_id: env.DISCORD_APPLICATION_ID,
      token: "tok-4",
      guild_id: "guild-new",
      member: { user: { id: "user-2", username: "friend" } },
      data: { name: "loker", options: [] },
    });
    const allowedLokerRes = await worker.fetch(allowedLokerReq, env, ctx);
    const allowedLokerJson = (await allowedLokerRes.json()) as {
      type: number;
      data: { flags: number; components: unknown[] };
    };
    expect(allowedLokerJson.type).toBe(4);
    expect(allowedLokerJson.data.flags).toBe(64);
    expect(allowedLokerJson.data.components).toHaveLength(5);
  });

  it("test_loker_3_state_ephemeral_flow_has_direct_links_and_minimal_ui", async () => {
    const { publicKeyHex, privateKey } = await createEd25519TestKeys();
    const db = createTestD1();
    await seedDefaultRolesAndGuilds(db);
    await seedSampleJobs(db, 7);
    const env = makeEnv(db, publicKeyHex);
    const { ctx } = makeExecutionContext();

    // 0. Clicking [Cari & Filter Loker] from public announcement opens ephemeral State A (type 4, NOT type 7)
    const openBtnReq = await signedInteractionRequest(privateKey, {
      type: 3,
      id: "int-open",
      application_id: env.DISCORD_APPLICATION_ID,
      token: "tok-open",
      guild_id: "guild-friends",
      member: { user: { id: "user-1" } },
      data: { custom_id: "open_loker", component_type: 2 },
    });
    const openBtnRes = await worker.fetch(openBtnReq, env, ctx);
    const openBtnJson = (await openBtnRes.json()) as {
      type: number;
      data: { flags: number; embeds: Array<{ description?: string }>; components: Array<{ components: Array<Record<string, unknown>> }> };
    };
    expect(openBtnJson.type).toBe(4);
    expect(openBtnJson.data.flags).toBe(64);

    // 1. /loker returns State A (5 action rows, clean minimalist UI)
    const lokerReq = await signedInteractionRequest(privateKey, {
      type: 2,
      id: "int-loker",
      application_id: env.DISCORD_APPLICATION_ID,
      token: "tok-loker",
      guild_id: "guild-friends",
      member: { user: { id: "user-1" } },
      data: { name: "loker", options: [] },
    });
    const lokerRes = await worker.fetch(lokerReq, env, ctx);
    const stateA = (await lokerRes.json()) as {
      type: number;
      data: {
        flags: number;
        embeds: Array<{ title?: string; description?: string }>;
        components: Array<{ components: Array<Record<string, unknown>> }>;
      };
    };
    expect(stateA.type).toBe(4);
    expect(stateA.data.flags).toBe(64);
    expect(stateA.data.components).toHaveLength(5);

    expect(stateA.data.components[0]!.components[0]!.custom_id).toBe("filter_role");
    const modeSelect = stateA.data.components[1]!.components[0]!;
    expect(modeSelect.custom_id).toBe("filter_mode");
    expect(modeSelect.max_values).toBe(3);
    expect(stateA.data.components[2]!.components[0]!.custom_id).toBe("filter_exp");
    expect(stateA.data.components[3]!.components[0]!.custom_id).toBe("filter_salary");
    const row5Ids = stateA.data.components[4]!.components.map((c) => c.custom_id);
    expect(row5Ids).toEqual(["view_jobs:1", "cycle_window", "view_sources"]);

    for (const txt of collectAllStrings(stateA.data)) {
      expect(EMOJI_PATTERN.test(txt)).toBe(false);
    }

    // 2. Update filter_mode (remote + full_time)
    const modeReq = await signedInteractionRequest(privateKey, {
      type: 3,
      id: "int-mode",
      application_id: env.DISCORD_APPLICATION_ID,
      token: "tok-mode",
      guild_id: "guild-friends",
      member: { user: { id: "user-1" } },
      data: {
        custom_id: "filter_mode",
        component_type: 3,
        values: ["mode:remote", "type:full_time"],
      },
    });
    const modeRes = await worker.fetch(modeReq, env, ctx);
    const modeJson = (await modeRes.json()) as { type: number };
    expect(modeJson.type).toBe(7);

    const savedFilter = await db
      .prepare("SELECT work_modes_json, employment_types_json FROM user_filter_state WHERE discord_user_id = 'user-1'")
      .first<{ work_modes_json: string; employment_types_json: string }>();
    expect(JSON.parse(savedFilter!.work_modes_json)).toEqual(["remote"]);
    expect(JSON.parse(savedFilter!.employment_types_json)).toEqual(["full_time"]);

    // 3. Click Tampilkan Loker -> State B (5 jobs/page, direct clickable links, source audit since < 20 jobs)
    const stateBReq = await signedInteractionRequest(privateKey, {
      type: 3,
      id: "int-b1",
      application_id: env.DISCORD_APPLICATION_ID,
      token: "tok-b1",
      guild_id: "guild-friends",
      member: { user: { id: "user-1" } },
      data: { custom_id: "view_jobs:1", component_type: 2 },
    });
    const stateBRes = await worker.fetch(stateBReq, env, ctx);
    const stateB = (await stateBRes.json()) as {
      type: number;
      data: {
        flags: number;
        embeds: Array<{ title?: string; description?: string; fields?: Array<{ name: string; value: string }> }>;
        components: Array<{ components: Array<Record<string, unknown>> }>;
      };
    };
    expect(stateB.type).toBe(7);
    expect(stateB.data.flags).toBe(64);

    const bDesc = stateB.data.embeds[0]!.description ?? "";
    expect(bDesc).toContain("#1 **[Product Designer");
    expect(bDesc).toContain("](https://boards.greenhouse.io/acme/jobs/");
    expect(bDesc).toContain("#5 **[Product Designer");
    // Compact source audit summary included when < 20 jobs
    const bAllText = collectAllStrings(stateB.data.embeds).join("\n");
    expect(bAllText).toContain("greenhouse:acme");
    expect(bAllText).toContain("jobspy:linkedin");
    for (const txt of collectAllStrings(stateB.data)) {
      expect(EMOJI_PATTERN.test(txt)).toBe(false);
    }

    expect(stateB.data.components).toHaveLength(3);
    expect(stateB.data.components[0]!.components[0]!.custom_id).toBe("job_detail:1");
    expect(stateB.data.components[1]!.components.map((c) => c.label)).toEqual([
      "Prev",
      "Hal 1/2",
      "Next",
      "Ubah Filter",
      "Log Sumber",
    ]);
    expect(stateB.data.components[2]!.components[0]!.label).toBe("Kirim Halaman Ini ke DM");

    // 4. Select job-1 in State B -> State C (Job Detail)
    const stateCReq = await signedInteractionRequest(privateKey, {
      type: 3,
      id: "int-c1",
      application_id: env.DISCORD_APPLICATION_ID,
      token: "tok-c1",
      guild_id: "guild-friends",
      member: { user: { id: "user-1" } },
      data: {
        custom_id: "job_detail:1",
        component_type: 3,
        values: ["job-1"],
      },
    });
    const stateCRes = await worker.fetch(stateCReq, env, ctx);
    const stateC = (await stateCRes.json()) as {
      type: number;
      data: {
        flags: number;
        embeds: Array<{ title?: string; description?: string; fields?: Array<{ name: string; value: string }> }>;
        components: Array<{ components: Array<Record<string, unknown>> }>;
      };
    };
    expect(stateC.type).toBe(7);
    const cAllText = collectAllStrings(stateC.data.embeds).join("\n");
    expect(cAllText).toContain("Requirements for job 1");
    const cButtons = stateC.data.components[0]!.components;
    expect(cButtons[0]).toMatchObject({
      type: 2,
      style: 5,
      label: "Apply Sekarang",
      url: "https://boards.greenhouse.io/acme/jobs/1",
    });
    expect(cButtons.map((b) => b.custom_id).slice(1)).toEqual([
      "bookmark:job-1",
      "dm_job:job-1",
      "view_jobs:1",
    ]);

    // 5. Bookmark job-1 and send DM
    const bmReq = await signedInteractionRequest(privateKey, {
      type: 3,
      id: "int-bm",
      application_id: env.DISCORD_APPLICATION_ID,
      token: "tok-bm",
      guild_id: "guild-friends",
      member: { user: { id: "user-1" } },
      message: { components: stateC.data.components },
      data: { custom_id: "bookmark:job-1", component_type: 2 },
    });
    const bmRes = await worker.fetch(bmReq, env, ctx);
    expect(bmRes.status).toBe(200);
    const bmRow = await db
      .prepare("SELECT * FROM user_bookmarks WHERE discord_user_id = 'user-1' AND job_id = 'job-1'")
      .first();
    expect(bmRow).toBeTruthy();

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/users/@me/channels")) {
        return Response.json({ id: "dm-chan-1" }, { status: 200 });
      }
      if (url.endsWith("/channels/dm-chan-1/messages")) {
        return Response.json({ id: "msg-dm-1" }, { status: 200 });
      }
      return new Response("Not found", { status: 404 });
    });

    const dmReq = await signedInteractionRequest(privateKey, {
      type: 3,
      id: "int-dm",
      application_id: env.DISCORD_APPLICATION_ID,
      token: "tok-dm",
      guild_id: "guild-friends",
      member: { user: { id: "user-1" } },
      data: { custom_id: "dm_job:job-1", component_type: 2 },
    });
    const dmRes = await handleWorkerFetch(dmReq, env, ctx, { fetchFn: fetchMock as unknown as typeof fetch });
    const dmJson = (await dmRes.json()) as { type: number; data: { flags: number; content: string } };
    expect(dmJson.type).toBe(4);
    expect(dmJson.data.flags).toBe(64);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("test_upload_loker_unparseable_url_uses_button_to_modal_and_admin_approval", async () => {
    const { publicKeyHex, privateKey } = await createEd25519TestKeys();
    const db = createTestD1();
    await seedDefaultRolesAndGuilds(db);
    const env = makeEnv(db, publicKeyHex);

    const webhookPatches: Array<{ url: string; body: Record<string, unknown> }> = [];
    const channelPosts: Array<{ url: string; body: Record<string, unknown> }> = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/webhooks/") && init?.method === "PATCH") {
        webhookPatches.push({ url, body: JSON.parse(String(init.body)) });
        return Response.json({ id: "orig-msg" }, { status: 200 });
      }
      if (url.includes("/channels/chan-admin-mod/messages") && init?.method === "POST") {
        channelPosts.push({ url, body: JSON.parse(String(init.body)) });
        return Response.json({ id: "admin-msg-1" }, { status: 200 });
      }
      if (url === "https://boards-api.greenhouse.io/v1/boards/newco/jobs?content=true") {
        return Response.json({
          jobs: [
            {
              id: 42,
              title: "Senior Product Designer",
              company_name: "NewCo",
              location: { name: "Remote, Indonesia" },
              content: "<p>Design systems and Figma expertise.</p>",
            },
          ],
        });
      }
      return new Response("Not Found", { status: 404 });
    });

    // 1. Non-owner /upload-loker with LinkedIn Post (unparseable) & no title/company -> DEFERRED
    const { ctx: ctx1, waitUntilPromises: wait1 } = makeExecutionContext();
    const ulReq = await signedInteractionRequest(privateKey, {
      type: 2,
      id: "int-ul-1",
      application_id: env.DISCORD_APPLICATION_ID,
      token: "tok-ul-1",
      guild_id: "guild-friends",
      member: { user: { id: "user-1", username: "kawan" } },
      data: {
        name: "upload-loker",
        options: [
          { name: "url", type: 3, value: "https://www.linkedin.com/posts/someone_hiring-design" },
          { name: "role", type: 3, value: "ui-ux-design" },
        ],
      },
    });
    const ulRes = await handleWorkerFetch(ulReq, env, ctx1, {
      fetchFn: fetchMock as unknown as typeof fetch,
    });
    expect(ulRes.status).toBe(200);
    expect(await ulRes.json()).toEqual({ type: 5, data: { flags: 64 } });
    expect(wait1).toHaveLength(1);
    await Promise.all(wait1);

    expect(webhookPatches).toHaveLength(1);
    const patchBody = webhookPatches[0]!.body as {
      components: Array<{ components: Array<{ custom_id: string; label: string }> }>;
    };
    const manualBtn = patchBody.components[0]!.components[0]!;
    expect(manualBtn.label).toBe("Isi Detail Manual");
    expect(manualBtn.custom_id).toMatch(/^ul_manual:u_[0-9a-f]{8}$/);
    const shortId = manualBtn.custom_id.replace("ul_manual:", "");

    const draftRow = await db
      .prepare("SELECT approval_status FROM jobs WHERE id = ?")
      .bind(shortId)
      .first<{ approval_status: string }>();
    expect(draftRow?.approval_status).toBe("draft");

    // 2. Clicking Isi Detail Manual returns Modal (type 9)
    const { ctx: ctx2 } = makeExecutionContext();
    const clickManualReq = await signedInteractionRequest(privateKey, {
      type: 3,
      id: "int-ul-btn",
      application_id: env.DISCORD_APPLICATION_ID,
      token: "tok-ul-btn",
      guild_id: "guild-friends",
      member: { user: { id: "user-1" } },
      data: { custom_id: `ul_manual:${shortId}`, component_type: 2 },
    });
    const modalRes = await worker.fetch(clickManualReq, env, ctx2);
    const modalJson = (await modalRes.json()) as {
      type: number;
      data: {
        custom_id: string;
        components: Array<{ components: Array<{ custom_id: string }> }>;
      };
    };
    expect(modalJson.type).toBe(9);
    expect(modalJson.data.custom_id).toBe(`ul_modal:${shortId}`);
    expect(modalJson.data.components.map((r) => r.components[0]!.custom_id)).toEqual([
      "title",
      "company",
      "location",
      "work_mode",
      "notes",
    ]);

    // 3. Submitting Modal updates draft to 'pending' and posts Admin Approval card
    const { ctx: ctx3 } = makeExecutionContext();
    const submitModalReq = await signedInteractionRequest(privateKey, {
      type: 5,
      id: "int-ul-modal",
      application_id: env.DISCORD_APPLICATION_ID,
      token: "tok-ul-modal",
      guild_id: "guild-friends",
      member: { user: { id: "user-1", username: "kawan" } },
      data: {
        custom_id: `ul_modal:${shortId}`,
        components: [
          { type: 1, components: [{ type: 4, custom_id: "title", value: "Product Designer" }] },
          { type: 1, components: [{ type: 4, custom_id: "company", value: "Manual Co" }] },
          { type: 1, components: [{ type: 4, custom_id: "location", value: "Jakarta" }] },
          { type: 1, components: [{ type: 4, custom_id: "work_mode", value: "hybrid" }] },
          { type: 1, components: [{ type: 4, custom_id: "notes", value: "Portfolio required" }] },
        ],
      },
    });
    const submitModalRes = await handleWorkerFetch(submitModalReq, env, ctx3, {
      fetchFn: fetchMock as unknown as typeof fetch,
    });
    expect(submitModalRes.status).toBe(200);

    const pendingRow = await db
      .prepare("SELECT approval_status, title, company, work_mode FROM jobs WHERE id = ?")
      .bind(shortId)
      .first<{ approval_status: string; title: string; company: string; work_mode: string }>();
    expect(pendingRow).toEqual({
      approval_status: "pending",
      title: "Product Designer",
      company: "Manual Co",
      work_mode: "hybrid",
    });

    expect(channelPosts).toHaveLength(1);
    const adminCard1 = channelPosts[0]!.body as {
      components: Array<{ components: Array<{ custom_id: string; label: string }> }>;
    };
    expect(adminCard1.components[0]!.components.map((b) => b.label)).toEqual([
      "Approve Loker",
      "Tolak Loker",
    ]);

    // 4. Non-owner /upload-loker with Greenhouse URL detects source candidate and sends 3-button Admin Approval card
    const { ctx: ctx4, waitUntilPromises: wait4 } = makeExecutionContext();
    const ghReq = await signedInteractionRequest(privateKey, {
      type: 2,
      id: "int-ul-gh",
      application_id: env.DISCORD_APPLICATION_ID,
      token: "tok-ul-gh",
      guild_id: "guild-friends",
      member: { user: { id: "user-1", username: "kawan" } },
      data: {
        name: "upload-loker",
        options: [
          { name: "url", type: 3, value: "https://boards.greenhouse.io/newco/jobs/42" },
          { name: "role", type: 3, value: "ui-ux-design" },
        ],
      },
    });
    const ghRes = await handleWorkerFetch(ghReq, env, ctx4, {
      fetchFn: fetchMock as unknown as typeof fetch,
    });
    expect(await ghRes.json()).toEqual({ type: 5, data: { flags: 64 } });
    await Promise.all(wait4);

    expect(channelPosts).toHaveLength(2);
    const adminCard2 = channelPosts[1]!.body as {
      components: Array<{ components: Array<{ custom_id: string; label: string }> }>;
    };
    const bothBtn = adminCard2.components[0]!.components[0]!;
    expect(bothBtn.label).toBe("Approve Loker + Sumber");
    expect(bothBtn.custom_id).toMatch(/^adm_approve_both:u_[0-9a-f]{8}:\d+$/);

    // 5. Owner clicks Approve Loker + Sumber -> job approved + source active in sources_registry
    const { ctx: ctx5 } = makeExecutionContext();
    const approveBothReq = await signedInteractionRequest(privateKey, {
      type: 3,
      id: "int-adm-approve",
      application_id: env.DISCORD_APPLICATION_ID,
      token: "tok-adm-approve",
      guild_id: "guild-admin",
      member: { user: { id: env.OWNER_DISCORD_ID } },
      data: { custom_id: bothBtn.custom_id, component_type: 2 },
    });
    const approveBothRes = await worker.fetch(approveBothReq, env, ctx5);
    expect(approveBothRes.status).toBe(200);

    const [, approvedJobId, candidateId] = bothBtn.custom_id.split(":");
    const approvedJob = await db
      .prepare("SELECT approval_status, title FROM jobs WHERE id = ?")
      .bind(approvedJobId)
      .first<{ approval_status: string; title: string }>();
    expect(approvedJob?.approval_status).toBe("approved");
    expect(approvedJob?.title).toBe("Senior Product Designer");

    const sourceRow = await db
      .prepare("SELECT adapter, slug_or_key, is_active FROM sources_registry WHERE adapter = 'greenhouse' AND slug_or_key = 'newco'")
      .first<{ adapter: string; slug_or_key: string; is_active: number }>();
    expect(sourceRow).toEqual({ adapter: "greenhouse", slug_or_key: "newco", is_active: 1 });

    const candRow = await db
      .prepare("SELECT status FROM source_candidates WHERE id = ?")
      .bind(Number(candidateId))
      .first<{ status: string }>();
    expect(candRow?.status).toBe("approved");
  });

  it("handles /saved, /sources, /admin-sources, /admin-delete-job, and announceDailySummary", async () => {
    const { publicKeyHex, privateKey } = await createEd25519TestKeys();
    const db = createTestD1();
    await seedDefaultRolesAndGuilds(db);
    await seedSampleJobs(db, 3);
    const env = makeEnv(db, publicKeyHex);
    const { ctx } = makeExecutionContext();

    // Bookmark job-1 and job-2 for user-1
    await db
      .prepare("INSERT INTO user_bookmarks (discord_user_id, job_id, status) VALUES ('user-1', 'job-1', 'saved'), ('user-1', 'job-2', 'saved')")
      .run();

    // /saved lists bookmarks
    const savedReq = await signedInteractionRequest(privateKey, {
      type: 2,
      id: "int-saved",
      application_id: env.DISCORD_APPLICATION_ID,
      token: "tok-saved",
      guild_id: "guild-friends",
      member: { user: { id: "user-1" } },
      data: { name: "saved", options: [] },
    });
    const savedRes = await worker.fetch(savedReq, env, ctx);
    const savedJson = (await savedRes.json()) as {
      type: number;
      data: { flags: number; embeds: Array<{ description?: string }>; components: Array<{ components: Array<{ custom_id: string }> }> };
    };
    expect(savedJson.type).toBe(4);
    expect(savedJson.data.flags).toBe(64);
    expect(savedJson.data.embeds[0]!.description).toContain("Product Designer 1");
    expect(savedJson.data.embeds[0]!.description).toContain("Product Designer 2");

    // Remove job-1 from /saved via select menu
    const removeSavedReq = await signedInteractionRequest(privateKey, {
      type: 3,
      id: "int-saved-rm",
      application_id: env.DISCORD_APPLICATION_ID,
      token: "tok-saved-rm",
      guild_id: "guild-friends",
      member: { user: { id: "user-1" } },
      data: { custom_id: "saved_remove:1", component_type: 3, values: ["job-1"] },
    });
    const removeSavedRes = await worker.fetch(removeSavedReq, env, ctx);
    const removeSavedJson = (await removeSavedRes.json()) as {
      type: number;
      data: { embeds: Array<{ description?: string }> };
    };
    expect(removeSavedJson.type).toBe(7);
    expect(removeSavedJson.data.embeds[0]!.description).not.toContain("Product Designer 1");
    expect(removeSavedJson.data.embeds[0]!.description).toContain("Product Designer 2");

    // /sources
    await db
      .prepare(
        "INSERT INTO sources_registry (adapter, slug_or_key, display_name, tier, config_json, is_active) VALUES ('greenhouse', 'acme', 'Acme', 1, '{}', 1)",
      )
      .run();
    const sourcesReq = await signedInteractionRequest(privateKey, {
      type: 2,
      id: "int-src",
      application_id: env.DISCORD_APPLICATION_ID,
      token: "tok-src",
      guild_id: "guild-friends",
      member: { user: { id: "user-1" } },
      data: { name: "sources", options: [] },
    });
    const sourcesRes = await worker.fetch(sourcesReq, env, ctx);
    const sourcesJson = (await sourcesRes.json()) as {
      type: number;
      data: { flags: number; embeds: Array<{ description?: string; fields?: Array<{ name: string; value: string }> }> };
    };
    expect(sourcesJson.type).toBe(4);
    expect(sourcesJson.data.flags).toBe(64);
    const srcText = collectAllStrings(sourcesJson.data.embeds).join("\n");
    expect(srcText).toContain("greenhouse:acme");

    // /admin-sources toggle (owner vs non-owner)
    const nonOwnerAdminSrcReq = await signedInteractionRequest(privateKey, {
      type: 2,
      id: "int-adm-src-no",
      application_id: env.DISCORD_APPLICATION_ID,
      token: "tok-adm-src-no",
      guild_id: "guild-friends",
      member: { user: { id: "user-1" } },
      data: { name: "admin-sources", options: [{ name: "action", type: 3, value: "list" }] },
    });
    const nonOwnerAdminSrcRes = await worker.fetch(nonOwnerAdminSrcReq, env, ctx);
    const nonOwnerAdminSrcJson = (await nonOwnerAdminSrcRes.json()) as { data: { content: string } };
    expect(nonOwnerAdminSrcJson.data.content.toLowerCase()).toContain("owner");

    const ownerToggleSrcReq = await signedInteractionRequest(privateKey, {
      type: 2,
      id: "int-adm-src-yes",
      application_id: env.DISCORD_APPLICATION_ID,
      token: "tok-adm-src-yes",
      guild_id: "guild-admin",
      member: { user: { id: env.OWNER_DISCORD_ID } },
      data: {
        name: "admin-sources",
        options: [
          { name: "action", type: 3, value: "toggle" },
          { name: "id", type: 4, value: 1 },
        ],
      },
    });
    await worker.fetch(ownerToggleSrcReq, env, ctx);
    const toggledSrc = await db
      .prepare("SELECT is_active FROM sources_registry WHERE id = 1")
      .first<{ is_active: number }>();
    expect(toggledSrc?.is_active).toBe(0);

    // /admin-delete-job
    const delJobReq = await signedInteractionRequest(privateKey, {
      type: 2,
      id: "int-del-job",
      application_id: env.DISCORD_APPLICATION_ID,
      token: "tok-del-job",
      guild_id: "guild-admin",
      member: { user: { id: env.OWNER_DISCORD_ID } },
      data: {
        name: "admin-delete-job",
        options: [{ name: "job_id", type: 3, value: "job-3" }],
      },
    });
    await worker.fetch(delJobReq, env, ctx);
    const deletedJob = await db
      .prepare("SELECT approval_status FROM jobs WHERE id = 'job-3'")
      .first<{ approval_status: string }>();
    expect(deletedJob?.approval_status).toBe("rejected");

    // announceDailySummary
    const postedChannels: string[] = [];
    const announceFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      postedChannels.push(String(input));
      const body = JSON.parse(String(init?.body)) as {
        embeds: unknown[];
        components: Array<{ components: Array<{ custom_id: string; label: string }> }>;
      };
      expect(body.components[0]!.components[0]!).toMatchObject({
        custom_id: "open_loker",
        label: "Cari & Filter Loker",
      });
      for (const txt of collectAllStrings(body)) {
        expect(EMOJI_PATTERN.test(txt)).toBe(false);
      }
      return Response.json({ id: "msg-1" }, { status: 200 });
    });

    const announcedCount = await announceDailySummary(
      env,
      {
        runDate: "2026-12-04",
        totalNewJobs: 12,
        roleCounts: [
          { roleSlug: "ui-ux-design", displayName: "UI/UX & Product Design", count: 7 },
          { roleSlug: "business-analyst", displayName: "Business Analyst", count: 5 },
        ],
      },
      announceFetch as unknown as typeof fetch,
    );
    expect(announcedCount).toBe(2);
    expect(postedChannels).toEqual([
      "https://discord.com/api/v10/channels/chan-announce-admin/messages",
      "https://discord.com/api/v10/channels/chan-announce-friends/messages",
    ]);

    // Verify register-commands defines all 9 commands and registers via PUT
    expect(DISCORD_COMMANDS.map((c) => c.name)).toEqual([
      "loker",
      "saved",
      "sources",
      "upload-loker",
      "ajukan-role",
      "setup-channel",
      "admin-sources",
      "admin-roles",
      "admin-delete-job",
    ]);

    const registerFetch = vi.fn(async () => Response.json(DISCORD_COMMANDS, { status: 200 }));
    await registerDiscordCommands(
      env.DISCORD_APPLICATION_ID,
      env.DISCORD_BOT_TOKEN,
      "guild-admin",
      registerFetch as unknown as typeof fetch,
    );
    expect(registerFetch).toHaveBeenCalledWith(
      "https://discord.com/api/v10/applications/app-123/guilds/guild-admin/commands",
      expect.objectContaining({ method: "PUT" }),
    );
  });

  it("handles edge cases: empty State B, pagination, filter controls, SSRF block, owner upload, and internal ingest routing", async () => {
    const { publicKeyHex, privateKey } = await createEd25519TestKeys();
    const db = createTestD1();
    await seedDefaultRolesAndGuilds(db);
    await seedSampleJobs(db, 7);
    const env = makeEnv(db, publicKeyHex);
    const { ctx, waitUntilPromises } = makeExecutionContext();

    // 1. Cycle window 0 -> 7 -> 30 -> 0 and filter_role / filter_exp / filter_salary
    for (const payload of [
      { type: 3, custom_id: "cycle_window", component_type: 2 },
      { type: 3, custom_id: "cycle_window", component_type: 2 },
      { type: 3, custom_id: "filter_role", component_type: 3, values: ["business-analyst"] },
      { type: 3, custom_id: "filter_exp", component_type: 3, values: ["1-3"] },
      { type: 3, custom_id: "filter_salary", component_type: 3, values: ["10000000"] },
      { type: 3, custom_id: "filter_mode", component_type: 3, values: ["mode:freelance"] },
    ]) {
      const req = await signedInteractionRequest(privateKey, {
        ...payload,
        id: "int-f",
        application_id: env.DISCORD_APPLICATION_ID,
        token: "tok-f",
        guild_id: "guild-friends",
        member: { user: { id: "user-edge" } },
        data:
          payload.type === 3 && "values" in payload
            ? { custom_id: payload.custom_id, component_type: payload.component_type, values: payload.values }
            : { custom_id: payload.custom_id, component_type: payload.component_type },
      });
      const res = await worker.fetch(req, env, ctx);
      expect(res.status).toBe(200);
    }

    const edgeFilter = await db
      .prepare("SELECT * FROM user_filter_state WHERE discord_user_id = 'user-edge'")
      .first<{
        role_slug: string;
        employment_types_json: string;
        exp_bucket: string;
        salary_min_idr: number;
        date_window_days: number;
      }>();
    expect(edgeFilter?.role_slug).toBe("business-analyst");
    expect(JSON.parse(edgeFilter!.employment_types_json)).toEqual(["freelance"]);
    expect(edgeFilter?.exp_bucket).toBe("1-3");
    expect(edgeFilter?.salary_min_idr).toBe(10_000_000);
    expect(edgeFilter?.date_window_days).toBe(30);

    // 2. Empty State B (business-analyst has 0 jobs) omits empty select menu and renders valid 1-row controls
    const emptyBReq = await signedInteractionRequest(privateKey, {
      type: 3,
      id: "int-empty-b",
      application_id: env.DISCORD_APPLICATION_ID,
      token: "tok-empty-b",
      guild_id: "guild-friends",
      member: { user: { id: "user-edge" } },
      data: { custom_id: "view_jobs:1", component_type: 2 },
    });
    const emptyBRes = await worker.fetch(emptyBReq, env, ctx);
    const emptyBJson = (await emptyBRes.json()) as {
      type: number;
      data: {
        embeds: Array<{ description?: string; fields?: Array<{ name: string; value: string }> }>;
        components: Array<{ components: Array<{ custom_id: string }> }>;
      };
    };
    expect(emptyBJson.type).toBe(7);
    expect(emptyBJson.data.components).toHaveLength(1);
    expect(emptyBJson.data.embeds[0]!.description).toContain("Tidak ada loker");

    // 3. Autocomplete on /upload-loker role returns matching roles
    const acReq = await signedInteractionRequest(privateKey, {
      type: 4,
      id: "int-ac",
      application_id: env.DISCORD_APPLICATION_ID,
      token: "tok-ac",
      guild_id: "guild-friends",
      member: { user: { id: "user-edge" } },
      data: {
        name: "upload-loker",
        options: [{ name: "role", type: 3, value: "ui", focused: true }],
      },
    });
    const acRes = await worker.fetch(acReq, env, ctx);
    const acJson = (await acRes.json()) as {
      type: number;
      data: { choices: Array<{ value: string }> };
    };
    expect(acJson.type).toBe(8);
    expect(acJson.data.choices.map((c) => c.value)).toEqual(["ui-ux-design"]);

    // 4. SSRF URL on /upload-loker is rejected without inserting draft row
    const webhookPatches: Array<Record<string, unknown>> = [];
    const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/webhooks/") && init?.method === "PATCH") {
        webhookPatches.push(JSON.parse(String(init.body)));
        return Response.json({ id: "orig" }, { status: 200 });
      }
      if (url === "https://boards-api.greenhouse.io/v1/boards/ownerco/jobs?content=true") {
        return Response.json({
          jobs: [
            {
              id: 99,
              title: "Lead Designer",
              company_name: "OwnerCo",
              location: { name: "Remote" },
              content: "<p>Lead design team.</p>",
            },
          ],
        });
      }
      if (url.includes("/channels/chan-announce-")) {
        return Response.json({ id: "ann-1" }, { status: 200 });
      }
      return new Response("Not Found", { status: 404 });
    });

    const ssrfReq = await signedInteractionRequest(privateKey, {
      type: 2,
      id: "int-ssrf",
      application_id: env.DISCORD_APPLICATION_ID,
      token: "tok-ssrf",
      guild_id: "guild-friends",
      member: { user: { id: "user-edge" } },
      data: {
        name: "upload-loker",
        options: [
          { name: "url", type: 3, value: "http://127.0.0.1/internal" },
          { name: "role", type: 3, value: "ui-ux-design" },
        ],
      },
    });
    await handleWorkerFetch(ssrfReq, env, ctx, { fetchFn: mockFetch as unknown as typeof fetch });
    await Promise.all(waitUntilPromises.splice(0));
    expect(webhookPatches).toHaveLength(1);
    const draftCount = await db
      .prepare("SELECT COUNT(*) AS cnt FROM jobs WHERE approval_status = 'draft'")
      .first<number>("cnt");
    expect(draftCount).toBe(0);

    // 5. Owner /upload-loker with Greenhouse URL auto-approves + offers [Aktifkan Sumber]
    const ownerUlReq = await signedInteractionRequest(privateKey, {
      type: 2,
      id: "int-owner-ul",
      application_id: env.DISCORD_APPLICATION_ID,
      token: "tok-owner-ul",
      guild_id: "guild-admin",
      member: { user: { id: env.OWNER_DISCORD_ID } },
      data: {
        name: "upload-loker",
        options: [
          { name: "url", type: 3, value: "https://boards.greenhouse.io/ownerco/jobs/99" },
          { name: "role", type: 3, value: "ui-ux-design" },
        ],
      },
    });
    await handleWorkerFetch(ownerUlReq, env, ctx, { fetchFn: mockFetch as unknown as typeof fetch });
    await Promise.all(waitUntilPromises.splice(0));
    expect(webhookPatches).toHaveLength(2);
    const ownerPatch = webhookPatches[1] as {
      components: Array<{ components: Array<{ custom_id: string; label: string }> }>;
    };
    const activateBtn = ownerPatch.components[0]!.components[0]!;
    expect(activateBtn.label).toBe("Aktifkan Sumber");

    // Non-owner cannot click Aktifkan Sumber
    const nonOwnerActReq = await signedInteractionRequest(privateKey, {
      type: 3,
      id: "int-no-act",
      application_id: env.DISCORD_APPLICATION_ID,
      token: "tok-no-act",
      guild_id: "guild-admin",
      member: { user: { id: "user-edge" } },
      data: { custom_id: activateBtn.custom_id, component_type: 2 },
    });
    const nonOwnerActRes = await worker.fetch(nonOwnerActReq, env, ctx);
    const nonOwnerActJson = (await nonOwnerActRes.json()) as { data: { content: string } };
    expect(nonOwnerActJson.data.content.toLowerCase()).toContain("owner");

    // Owner clicks Aktifkan Sumber
    const ownerActReq = await signedInteractionRequest(privateKey, {
      type: 3,
      id: "int-yes-act",
      application_id: env.DISCORD_APPLICATION_ID,
      token: "tok-yes-act",
      guild_id: "guild-admin",
      member: { user: { id: env.OWNER_DISCORD_ID } },
      data: { custom_id: activateBtn.custom_id, component_type: 2 },
    });
    const ownerActRes = await worker.fetch(ownerActReq, env, ctx);
    expect(ownerActRes.status).toBe(200);
    const ownerCoSource = await db
      .prepare("SELECT is_active FROM sources_registry WHERE adapter = 'greenhouse' AND slug_or_key = 'ownerco'")
      .first<{ is_active: number }>();
    expect(ownerCoSource?.is_active).toBe(1);

    // 6. /api/internal/ingest routed via worker.fetch triggers announceDailySummary automatically
    const ingestReq = new Request("https://worker.example/api/internal/ingest", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.INTERNAL_API_TOKEN}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        run_date: "2026-12-05",
        run_mode: "cloud",
        jobs: [],
        source_logs: [],
      }),
    });
    const ingestRes = await handleWorkerFetch(ingestReq, env, ctx, {
      fetchFn: mockFetch as unknown as typeof fetch,
    });
    expect(ingestRes.status).toBe(200);
    expect(await ingestRes.json()).toEqual({
      inserted_jobs: 0,
      dedup_skipped: 0,
      announced_guilds: 2,
    });
  });

  it("hardens empty OWNER_DISCORD_ID, modal double-submit race (changes === 0), and admin channel post failure recovery", async () => {
    const { publicKeyHex, privateKey } = await createEd25519TestKeys();
    const db = createTestD1();
    await seedDefaultRolesAndGuilds(db);
    const baseEnv = makeEnv(db, publicKeyHex);
    const { ctx, waitUntilPromises } = makeExecutionContext();

    // 1. Unset OWNER_DISCORD_ID + missing member/user ID MUST fail closed across /setup-channel, /admin-sources, /admin-delete-job, and adm_* buttons
    const emptyOwnerEnv = makeEnv(db, publicKeyHex, { OWNER_DISCORD_ID: "" });

    const setupEmptyReq = await signedInteractionRequest(privateKey, {
      type: 2,
      id: "int-empty-owner-setup",
      application_id: emptyOwnerEnv.DISCORD_APPLICATION_ID,
      token: "tok-empty-1",
      guild_id: "guild-unregistered",
      data: {
        name: "setup-channel",
        options: [{ name: "announce_channel", type: 7, value: "chan-x" }],
      },
    });
    const setupEmptyRes = await worker.fetch(setupEmptyReq, emptyOwnerEnv, ctx);
    const setupEmptyJson = (await setupEmptyRes.json()) as { data: { content: string } };
    expect(setupEmptyJson.data.content.toLowerCase()).toContain("belum terdaftar");

    const adminSourcesEmptyReq = await signedInteractionRequest(privateKey, {
      type: 2,
      id: "int-empty-owner-adm",
      application_id: emptyOwnerEnv.DISCORD_APPLICATION_ID,
      token: "tok-empty-2",
      guild_id: "guild-admin",
      data: { name: "admin-sources", options: [{ name: "action", type: 3, value: "list" }] },
    });
    const adminSourcesEmptyRes = await worker.fetch(adminSourcesEmptyReq, emptyOwnerEnv, ctx);
    const adminSourcesEmptyJson = (await adminSourcesEmptyRes.json()) as { data: { content: string } };
    expect(adminSourcesEmptyJson.data.content.toLowerCase()).toContain("owner");

    const admBtnEmptyReq = await signedInteractionRequest(privateKey, {
      type: 3,
      id: "int-empty-owner-btn",
      application_id: emptyOwnerEnv.DISCORD_APPLICATION_ID,
      token: "tok-empty-3",
      guild_id: "guild-admin",
      data: { custom_id: "adm_approve_job:u_nonexistent", component_type: 2 },
    });
    const admBtnEmptyRes = await worker.fetch(admBtnEmptyReq, emptyOwnerEnv, ctx);
    const admBtnEmptyJson = (await admBtnEmptyRes.json()) as { data: { content: string } };
    expect(admBtnEmptyJson.data.content.toLowerCase()).toContain("owner");

    // 2. postAdminApprovalForJob channel error recovery in both /upload-loker and ul_modal submit
    const patches: Array<Record<string, unknown>> = [];
    const failingAdminChannelFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/webhooks/") && init?.method === "PATCH") {
        patches.push(JSON.parse(String(init.body)));
        return Response.json({ id: "orig" }, { status: 200 });
      }
      if (url.includes("/channels/chan-admin-mod/messages")) {
        return new Response("Missing Access", { status: 403 });
      }
      return new Response("Not Found", { status: 404 });
    });

    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      // 2a. Non-owner /upload-loker with pre-filled title+company still succeeds as pending even when admin channel post fails
      const ulPrefilledReq = await signedInteractionRequest(privateKey, {
        type: 2,
        id: "int-ul-prefilled-fail-chan",
        application_id: baseEnv.DISCORD_APPLICATION_ID,
        token: "tok-ul-pf",
        guild_id: "guild-friends",
        member: { user: { id: "user-1" } },
        data: {
          name: "upload-loker",
          options: [
            { name: "url", type: 3, value: "https://www.linkedin.com/posts/someone_prefilled" },
            { name: "role", type: 3, value: "ui-ux-design" },
            { name: "title", type: 3, value: "UX Researcher" },
            { name: "company", type: 3, value: "Recovery Co" },
          ],
        },
      });
      await handleWorkerFetch(ulPrefilledReq, baseEnv, ctx, {
        fetchFn: failingAdminChannelFetch as unknown as typeof fetch,
      });
      await Promise.all(waitUntilPromises.splice(0));

      expect(patches).toHaveLength(1);
      const patchEmbed = (patches[0] as { embeds: Array<{ title: string; description: string }> }).embeds[0]!;
      expect(patchEmbed.title).toBe("Setoran Loker Diterima");
      expect(patchEmbed.description).toContain("Menunggu persetujuan");

      const pendingPrefilled = await db
        .prepare("SELECT approval_status FROM jobs WHERE company = 'Recovery Co'")
        .first<{ approval_status: string }>();
      expect(pendingPrefilled?.approval_status).toBe("pending");

      // 2b. Modal submit still succeeds as pending even when admin channel post fails
      await db
        .prepare(
          `INSERT INTO jobs (
             id, role_slug, source, company, title, location, work_mode, employment_type, seniority,
             apply_url, normalized_url, fingerprint, date_found, ingest_mode, approval_status,
             submitted_by_discord_id, submitted_guild_id
           ) VALUES ('u_deadbeef', 'ui-ux-design', 'linkedin.com', '', '', '', 'unknown', 'unknown', 'unknown',
                     'https://www.linkedin.com/posts/modal-recovery', 'https://www.linkedin.com/posts/modal-recovery',
                     'draft::u_deadbeef', '2026-12-04', 'manual', 'draft', 'user-1', 'guild-friends')`,
        )
        .run();

      const modalFailChanReq = await signedInteractionRequest(privateKey, {
        type: 5,
        id: "int-modal-fail-chan",
        application_id: baseEnv.DISCORD_APPLICATION_ID,
        token: "tok-modal-fc",
        guild_id: "guild-friends",
        member: { user: { id: "user-1" } },
        data: {
          custom_id: "ul_modal:u_deadbeef",
          components: [
            { type: 1, components: [{ type: 4, custom_id: "title", value: "UI Designer" }] },
            { type: 1, components: [{ type: 4, custom_id: "company", value: "Modal Recovery Co" }] },
            { type: 1, components: [{ type: 4, custom_id: "location", value: "Bandung" }] },
            { type: 1, components: [{ type: 4, custom_id: "work_mode", value: "remote" }] },
            { type: 1, components: [{ type: 4, custom_id: "notes", value: "Strong portfolio" }] },
          ],
        },
      });
      const modalFailChanRes = await handleWorkerFetch(modalFailChanReq, baseEnv, ctx, {
        fetchFn: failingAdminChannelFetch as unknown as typeof fetch,
      });
      expect(modalFailChanRes.status).toBe(200);
      const modalFailChanJson = (await modalFailChanRes.json()) as {
        type: number;
        data: { embeds: Array<{ title: string; description: string }> };
      };
      expect(modalFailChanJson.type).toBe(7);
      expect(modalFailChanJson.data.embeds[0]!.title).toBe("Setoran Loker Diterima");
    } finally {
      errSpy.mockRestore();
    }

    // 3. Double-submit race in handleModalSubmit: when UPDATE ... WHERE approval_status = 'draft' affects 0 rows,
    // return "Draft lowongan ini sudah diproses." and DO NOT post Admin Approval card again.
    await db
      .prepare(
        `INSERT INTO jobs (
           id, role_slug, source, company, title, location, work_mode, employment_type, seniority,
           apply_url, normalized_url, fingerprint, date_found, ingest_mode, approval_status,
           submitted_by_discord_id, submitted_guild_id
         ) VALUES ('u_race0001', 'ui-ux-design', 'linkedin.com', '', '', '', 'unknown', 'unknown', 'unknown',
                   'https://www.linkedin.com/posts/race-test', 'https://www.linkedin.com/posts/race-test',
                   'draft::u_race0001', '2026-12-04', 'manual', 'draft', 'user-1', 'guild-friends')`,
      )
      .run();

    // Wrap db.prepare so the conditional UPDATE sees 0 changes (simulating a concurrent winner flipping draft -> pending)
    const racingDb = {
      prepare(query: string) {
        const stmt = db.prepare(query);
        if (query.includes("UPDATE jobs") && query.includes("approval_status = 'draft'")) {
          return {
            bind(...params: unknown[]) {
              const bound = stmt.bind(...params);
              return {
                ...bound,
                async run() {
                  await db
                    .prepare("UPDATE jobs SET approval_status = 'pending' WHERE id = 'u_race0001'")
                    .run();
                  return bound.run();
                },
              };
            },
          };
        }
        return stmt;
      },
      batch: db.batch.bind(db),
      exec: db.exec.bind(db),
      withSession: db.withSession.bind(db),
      dump: db.dump.bind(db),
    } as unknown as D1Database;

    const raceEnv = makeEnv(racingDb, publicKeyHex);
    const raceAdminPostFetch = vi.fn(async () => Response.json({ id: "should-not-send" }, { status: 200 }));

    const raceModalReq = await signedInteractionRequest(privateKey, {
      type: 5,
      id: "int-modal-race",
      application_id: raceEnv.DISCORD_APPLICATION_ID,
      token: "tok-modal-race",
      guild_id: "guild-friends",
      member: { user: { id: "user-1" } },
      data: {
        custom_id: "ul_modal:u_race0001",
        components: [
          { type: 1, components: [{ type: 4, custom_id: "title", value: "Product Designer" }] },
          { type: 1, components: [{ type: 4, custom_id: "company", value: "Race Co" }] },
          { type: 1, components: [{ type: 4, custom_id: "location", value: "Jakarta" }] },
          { type: 1, components: [{ type: 4, custom_id: "work_mode", value: "hybrid" }] },
          { type: 1, components: [{ type: 4, custom_id: "notes", value: "Race check" }] },
        ],
      },
    });
    const raceModalRes = await handleWorkerFetch(raceModalReq, raceEnv, ctx, {
      fetchFn: raceAdminPostFetch as unknown as typeof fetch,
    });
    const raceModalJson = (await raceModalRes.json()) as {
      type: number;
      data: { flags: number; content: string };
    };
    expect(raceModalJson.type).toBe(4);
    expect(raceModalJson.data.flags).toBe(64);
    expect(raceModalJson.data.content).toBe("Draft lowongan ini sudah diproses.");
    expect(raceAdminPostFetch).not.toHaveBeenCalled();
  });

  it("handles /ajukan-role 2-stage pre-filter, admin approve/reject + DM + idempotency, owner auto-approve, and /admin-roles", async () => {
    const { publicKeyHex, privateKey } = await createEd25519TestKeys();
    const db = createTestD1();
    await seedDefaultRolesAndGuilds(db);
    const env = makeEnv(db, publicKeyHex);
    const { ctx, waitUntilPromises } = makeExecutionContext();

    const flushWaitUntil = async () => {
      await Promise.all(waitUntilPromises.splice(0, waitUntilPromises.length));
    };

    // 1. Stage 1 static rejection: invalid name + generic keyword + duplicate -> no market fetch, no DB insert
    const noFetch = vi.fn(async () => Response.json({ jobs: [] }, { status: 200 }));
    const stage1Req = await signedInteractionRequest(privateKey, {
      type: 2,
      id: "int-ajukan-1",
      application_id: env.DISCORD_APPLICATION_ID,
      token: "tok-ajukan-1",
      guild_id: "guild-friends",
      member: { user: { id: "user-proposer" } },
      data: {
        name: "ajukan-role",
        options: [
          { name: "nama", type: 3, value: "X!" },
          { name: "kata_kunci", type: 3, value: "engineer, engineer" },
        ],
      },
    });
    const stage1Res = await handleWorkerFetch(stage1Req, env, ctx, {
      fetchFn: noFetch as unknown as typeof fetch,
    });
    const stage1Ack = (await stage1Res.json()) as { type: number; data: { flags: number } };
    expect(stage1Ack).toEqual({ type: 5, data: { flags: 64 } });
    await flushWaitUntil();

    // Only the PATCH @original webhook call should have occurred (0 external market fetches)
    expect(noFetch).toHaveBeenCalledTimes(1);
    const [stage1PatchUrl, stage1PatchInit] = noFetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(stage1PatchUrl).toContain("/messages/@original");
    const stage1PatchPayload = JSON.parse(String(stage1PatchInit.body)) as {
      embeds: Array<{ title: string; description: string }>;
    };
    expect(stage1PatchPayload.embeds[0]!.title).toBe("Usulan Role Ditolak");
    expect(stage1PatchPayload.embeds[0]!.description).toContain("terlalu umum");
    expect(stage1PatchPayload.embeds[0]!.description).toContain("duplikat");
    expect(EMOJI_PATTERN.test(JSON.stringify(stage1PatchPayload))).toBe(false);
    expect(await db.prepare("SELECT COUNT(*) AS cnt FROM role_proposals").first<number>("cnt")).toBe(0);

    // 2. Stage 2 zero-match rejection (at least one source responded 200 OK with 0 matches)
    const zeroMarketCalls: Array<{ url: string; body?: string }> = [];
    const zeroMarketFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      zeroMarketCalls.push({ url, body: init?.body ? String(init.body) : undefined });
      if (url.includes("kalibrr.com") || url.includes("himalayas.app") || url.includes("remotive.com")) {
        return Response.json({ jobs: [] }, { status: 200 });
      }
      return Response.json({}, { status: 200 });
    });

    const stage2RejectReq = await signedInteractionRequest(privateKey, {
      type: 2,
      id: "int-ajukan-2",
      application_id: env.DISCORD_APPLICATION_ID,
      token: "tok-ajukan-2",
      guild_id: "guild-friends",
      member: { user: { id: "user-proposer" } },
      data: {
        name: "ajukan-role",
        options: [
          { name: "nama", type: 3, value: "Quantum Astrologer" },
          { name: "kata_kunci", type: 3, value: "quantum astrologer" },
        ],
      },
    });
    await handleWorkerFetch(stage2RejectReq, env, ctx, {
      fetchFn: zeroMarketFetch as unknown as typeof fetch,
    });
    await flushWaitUntil();

    const zeroPatchCall = zeroMarketCalls.find((c) => c.url.includes("/messages/@original"));
    expect(zeroPatchCall).toBeDefined();
    expect(zeroPatchCall!.body).toContain("belum ada loker berjudul itu di sumber publik");
    expect(await db.prepare("SELECT COUNT(*) AS cnt FROM role_proposals").first<number>("cnt")).toBe(0);

    // 3. Stage 2 fail-open when ALL 3 sources fail -> saved pending + admin card flagged "tidak terverifikasi"
    const allFailCalls: Array<{ url: string; body?: string }> = [];
    const allFailFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      allFailCalls.push({ url, body: init?.body ? String(init.body) : undefined });
      if (url.includes("kalibrr.com") || url.includes("himalayas.app") || url.includes("remotive.com")) {
        return new Response("Blocked", { status: 403 });
      }
      return Response.json({ id: "msg-1" }, { status: 200 });
    });

    const unverifiedReq = await signedInteractionRequest(privateKey, {
      type: 2,
      id: "int-ajukan-3",
      application_id: env.DISCORD_APPLICATION_ID,
      token: "tok-ajukan-3",
      guild_id: "guild-friends",
      member: { user: { id: "user-proposer" } },
      data: {
        name: "ajukan-role",
        options: [
          { name: "nama", type: 3, value: "QA Automation" },
          { name: "kata_kunci", type: 3, value: "qa automation, sdet" },
        ],
      },
    });
    await handleWorkerFetch(unverifiedReq, env, ctx, {
      fetchFn: allFailFetch as unknown as typeof fetch,
    });
    await flushWaitUntil();

    const unverifiedCardCall = allFailCalls.find((c) => c.url.includes("/channels/chan-admin-mod/messages"));
    expect(unverifiedCardCall).toBeDefined();
    expect(unverifiedCardCall!.body!.toLowerCase()).toContain("tidak terverifikasi");

    // Clean up unverified pending proposal before testing verified flow
    await db.prepare("DELETE FROM role_proposals WHERE slug = 'qa-automation'").run();

    // 4. Valid member submission with market match -> pending proposal, NOT yet in roles, Admin Approval card sent
    const validCalls: Array<{ url: string; body?: string }> = [];
    const validFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      validCalls.push({ url, body: init?.body ? String(init.body) : undefined });
      if (url.includes("kalibrr.com")) {
        return Response.json({ jobs: [{ name: "Senior Data Engineer" }] }, { status: 200 });
      }
      if (url.includes("himalayas.app") || url.includes("remotive.com")) {
        return Response.json({ jobs: [] }, { status: 200 });
      }
      return Response.json({ id: "admin-card-1" }, { status: 200 });
    });

    const memberProposeReq = await signedInteractionRequest(privateKey, {
      type: 2,
      id: "int-ajukan-4",
      application_id: env.DISCORD_APPLICATION_ID,
      token: "tok-ajukan-4",
      guild_id: "guild-friends",
      member: { user: { id: "user-proposer" } },
      data: {
        name: "ajukan-role",
        options: [
          { name: "nama", type: 3, value: "Data Engineer" },
          { name: "kata_kunci", type: 3, value: "data engineer, etl developer" },
          { name: "catatan", type: 3, value: "Banyak dibutuhkan tim data" },
        ],
      },
    });
    await handleWorkerFetch(memberProposeReq, env, ctx, {
      fetchFn: validFetch as unknown as typeof fetch,
    });
    await flushWaitUntil();

    const pendingProp = await db
      .prepare("SELECT * FROM role_proposals WHERE slug = 'data-engineer' LIMIT 1")
      .first<{ id: string; status: string }>();
    expect(pendingProp).toBeDefined();
    expect(pendingProp!.status).toBe("pending");

    // Must NOT be in `roles` before admin approval
    expect(
      await db.prepare("SELECT 1 FROM roles WHERE slug = 'data-engineer'").first(),
    ).toBeNull();

    const adminCardPost = validCalls.find((c) => c.url.includes("/channels/chan-admin-mod/messages"));
    expect(adminCardPost).toBeDefined();
    const adminCardPayload = JSON.parse(adminCardPost!.body!) as {
      embeds: Array<{ title: string; description: string }>;
      components: Array<{ components: Array<{ label: string; custom_id: string }> }>;
    };
    expect(EMOJI_PATTERN.test(JSON.stringify(adminCardPayload))).toBe(false);
    const approveBtn = adminCardPayload.components[0]!.components[0]!;
    const rejectBtn = adminCardPayload.components[0]!.components[1]!;
    expect(approveBtn.custom_id).toBe(`adm_approve_role:${pendingProp!.id}`);
    expect(rejectBtn.custom_id).toBe(`adm_reject_role:${pendingProp!.id}`);
    expect(approveBtn.custom_id.length).toBeLessThanOrEqual(100);
    expect(rejectBtn.custom_id.length).toBeLessThanOrEqual(100);

    // 5. Non-owner clicking approve button is refused
    const nonOwnerApproveReq = await signedInteractionRequest(privateKey, {
      type: 3,
      guild_id: "guild-admin",
      member: { user: { id: "user-proposer" } },
      data: { custom_id: approveBtn.custom_id },
    });
    const nonOwnerApproveRes = await handleWorkerFetch(nonOwnerApproveReq, env, ctx);
    expect(((await nonOwnerApproveRes.json()) as { data: { content: string } }).data.content).toContain(
      "Hanya owner bot",
    );

    // 6. Owner clicks Approve -> role activated (priority 55), card updated, DM fails 403 yet approval succeeds
    const dmCalls: string[] = [];
    const dmFailFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      dmCalls.push(url);
      if (url.includes("/users/@me/channels")) {
        return new Response("Cannot send messages to this user", { status: 403 });
      }
      return Response.json({ id: "dm-msg" }, { status: 200 });
    });

    const ownerApproveReq = await signedInteractionRequest(privateKey, {
      type: 3,
      guild_id: "guild-admin",
      member: { user: { id: "owner-1" } },
      data: { custom_id: approveBtn.custom_id },
    });
    const ownerApproveRes = await handleWorkerFetch(ownerApproveReq, env, ctx, {
      fetchFn: dmFailFetch as unknown as typeof fetch,
    });
    await flushWaitUntil();

    const ownerApproveJson = (await ownerApproveRes.json()) as {
      type: number;
      data: { embeds: Array<{ description: string }>; components: Array<{ components: Array<{ disabled?: boolean }> }> };
    };
    expect(ownerApproveJson.type).toBe(7);
    expect(ownerApproveJson.data.components[0]!.components.every((b) => b.disabled === true)).toBe(true);
    expect(dmCalls.some((u) => u.includes("/users/@me/channels"))).toBe(true);

    const activatedRole = await db
      .prepare("SELECT slug, is_active, priority, sort_order FROM roles WHERE slug = 'data-engineer'")
      .first<{ slug: string; is_active: number; priority: number; sort_order: number }>();
    expect(activatedRole).toEqual({
      slug: "data-engineer",
      is_active: 1,
      priority: 55,
      sort_order: 3,
    });

    // 7. Double-click Approve -> idempotent, NO second role, NO second DM
    const dmCallsBeforeSecond = dmCalls.length;
    const secondApproveReq = await signedInteractionRequest(privateKey, {
      type: 3,
      guild_id: "guild-admin",
      member: { user: { id: "owner-1" } },
      data: { custom_id: approveBtn.custom_id },
    });
    const secondApproveRes = await handleWorkerFetch(secondApproveReq, env, ctx, {
      fetchFn: dmFailFetch as unknown as typeof fetch,
    });
    await flushWaitUntil();
    const secondApproveJson = (await secondApproveRes.json()) as {
      type: number;
      data: { components: Array<{ components: Array<{ disabled?: boolean }> }> };
    };
    expect(secondApproveJson.type).toBe(7);
    expect(secondApproveJson.data.components[0]!.components.every((b) => b.disabled === true)).toBe(true);
    expect(dmCalls.length).toBe(dmCallsBeforeSecond);

    // 8. Reject flow + best-effort DM + no role row created
    await db
      .prepare(
        `INSERT INTO role_proposals (
           id, slug, display_name, keywords_json, queries_json, status, submitted_by_discord_id, guild_id
         ) VALUES ('rp_rej1', 'qa-engineer', 'QA Engineer', '["qa engineer"]', '["QA Engineer"]', 'pending', 'user-proposer', 'guild-friends')`,
      )
      .run();
    const dmSuccessFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/users/@me/channels")) {
        return Response.json({ id: "dm-chan-1" }, { status: 200 });
      }
      return Response.json({ id: "dm-msg-1" }, { status: 200 });
    });
    const rejectReq = await signedInteractionRequest(privateKey, {
      type: 3,
      guild_id: "guild-admin",
      member: { user: { id: "owner-1" } },
      data: { custom_id: "adm_reject_role:rp_rej1" },
    });
    const rejectRes = await handleWorkerFetch(rejectReq, env, ctx, {
      fetchFn: dmSuccessFetch as unknown as typeof fetch,
    });
    await flushWaitUntil();
    expect(((await rejectRes.json()) as { type: number }).type).toBe(7);
    expect(dmSuccessFetch).toHaveBeenCalledTimes(2);
    expect(await db.prepare("SELECT 1 FROM roles WHERE slug = 'qa-engineer'").first()).toBeNull();
    expect(
      await db.prepare("SELECT status FROM role_proposals WHERE id = 'rp_rej1'").first<string>("status"),
    ).toBe("rejected");

    // 9. Owner submitting /ajukan-role auto-approves immediately without admin card
    const ownerCalls: string[] = [];
    const ownerAutoFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      ownerCalls.push(url);
      if (url.includes("kalibrr.com")) {
        return Response.json({ jobs: [{ name: "Flutter Developer" }] }, { status: 200 });
      }
      return Response.json({ jobs: [] }, { status: 200 });
    });
    const ownerProposeReq = await signedInteractionRequest(privateKey, {
      type: 2,
      id: "int-ajukan-owner",
      application_id: env.DISCORD_APPLICATION_ID,
      token: "tok-ajukan-owner",
      guild_id: "guild-admin",
      member: { user: { id: "owner-1" } },
      data: {
        name: "ajukan-role",
        options: [
          { name: "nama", type: 3, value: "Flutter Engineer" },
          { name: "kata_kunci", type: 3, value: "flutter developer, flutter engineer" },
        ],
      },
    });
    await handleWorkerFetch(ownerProposeReq, env, ctx, {
      fetchFn: ownerAutoFetch as unknown as typeof fetch,
    });
    await flushWaitUntil();

    expect(ownerCalls.some((u) => u.includes("/channels/chan-admin-mod/messages"))).toBe(false);
    const ownerRole = await db
      .prepare("SELECT is_active, priority FROM roles WHERE slug = 'flutter-engineer'")
      .first<{ is_active: number; priority: number }>();
    expect(ownerRole).toEqual({ is_active: 1, priority: 55 });

    // 10. /admin-roles (non-owner refused, list, priority, toggle, autocomplete includes inactive)
    const nonOwnerAdminRoles = await signedInteractionRequest(privateKey, {
      type: 2,
      guild_id: "guild-friends",
      member: { user: { id: "user-proposer" } },
      data: { name: "admin-roles", options: [{ name: "action", type: 3, value: "list" }] },
    });
    const nonOwnerAdminRolesRes = await handleWorkerFetch(nonOwnerAdminRoles, env, ctx);
    expect(((await nonOwnerAdminRolesRes.json()) as { data: { content: string } }).data.content).toContain(
      "Hanya owner bot",
    );

    const toggleReq = await signedInteractionRequest(privateKey, {
      type: 2,
      guild_id: "guild-admin",
      member: { user: { id: "owner-1" } },
      data: {
        name: "admin-roles",
        options: [
          { name: "action", type: 3, value: "toggle" },
          { name: "slug", type: 3, value: "flutter-engineer" },
        ],
      },
    });
    const toggleRes = await handleWorkerFetch(toggleReq, env, ctx);
    expect(((await toggleRes.json()) as { data: { content: string } }).data.content).toContain("nonaktif");

    const prioReq = await signedInteractionRequest(privateKey, {
      type: 2,
      guild_id: "guild-admin",
      member: { user: { id: "owner-1" } },
      data: {
        name: "admin-roles",
        options: [
          { name: "action", type: 3, value: "priority" },
          { name: "slug", type: 3, value: "data-engineer" },
          { name: "priority", type: 4, value: 25 },
        ],
      },
    });
    const prioRes = await handleWorkerFetch(prioReq, env, ctx);
    expect(((await prioRes.json()) as { data: { content: string } }).data.content).toContain("25");
    expect(
      await db.prepare("SELECT priority FROM roles WHERE slug = 'data-engineer'").first<number>("priority"),
    ).toBe(25);

    const listReq = await signedInteractionRequest(privateKey, {
      type: 2,
      guild_id: "guild-admin",
      member: { user: { id: "owner-1" } },
      data: { name: "admin-roles", options: [{ name: "action", type: 3, value: "list" }] },
    });
    const listRes = await handleWorkerFetch(listReq, env, ctx);
    const listJson = (await listRes.json()) as { data: { embeds: Array<{ title: string; fields: Array<{ value: string }> }> } };
    expect(listJson.data.embeds[0]!.title).toBe("Admin Roles");
    expect(EMOJI_PATTERN.test(JSON.stringify(listJson))).toBe(false);

    // /admin-roles autocomplete includes inactive roles
    const acAdminReq = await signedInteractionRequest(privateKey, {
      type: 4,
      guild_id: "guild-admin",
      member: { user: { id: "owner-1" } },
      data: {
        name: "admin-roles",
        options: [
          { name: "action", type: 3, value: "toggle" },
          { name: "slug", type: 3, value: "flutter", focused: true },
        ],
      },
    });
    const acAdminRes = await handleWorkerFetch(acAdminReq, env, ctx);
    const acAdminJson = (await acAdminRes.json()) as {
      type: number;
      data: { choices: Array<{ name: string; value: string }> };
    };
    expect(acAdminJson.type).toBe(8);
    expect(acAdminJson.data.choices.some((c) => c.value === "flutter-engineer")).toBe(true);
  });
});
