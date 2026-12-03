import { handleInternalRequest } from "./api/internal";
import { handleScheduled, type CronEnv } from "./cron";
import {
  ephemeralTextResponse,
  getUserId,
  handleAutocomplete,
  handleSlashCommand,
} from "./discord/commands";
import { handleMessageComponent, handleModalSubmit } from "./discord/components";
import { announceDailySummary } from "./discord/rest";
import { verifyDiscordSignature } from "./discord/verify";
import {
  DiscordInteractionType,
  DiscordResponseType,
  type DiscordInteraction,
} from "./discord/views";
import type { Env } from "./db/types";

export interface WorkerFetchDeps {
  fetchFn?: typeof fetch;
}

async function handleDiscordInteraction(
  req: Request,
  env: Env,
  ctx: ExecutionContext,
  fetchFn?: typeof fetch,
): Promise<Response> {
  if (req.method !== "POST") {
    return Response.json({ error: "Method not allowed" }, { status: 405, headers: { Allow: "POST" } });
  }

  const rawBody = await req.text();
  const signature = req.headers.get("X-Signature-Ed25519") ?? "";
  const timestamp = req.headers.get("X-Signature-Timestamp") ?? "";

  const verified = await verifyDiscordSignature(
    rawBody,
    signature,
    timestamp,
    env.DISCORD_PUBLIC_KEY,
  );
  if (!verified) {
    return new Response("Invalid request signature", { status: 401 });
  }

  let interaction: DiscordInteraction;
  try {
    interaction = JSON.parse(rawBody) as DiscordInteraction;
  } catch {
    return Response.json({ error: "Invalid JSON payload" }, { status: 400 });
  }

  if (interaction.type === DiscordInteractionType.PING) {
    return Response.json({ type: DiscordResponseType.PONG });
  }

  const userId = getUserId(interaction);
  const isOwnerSetup =
    interaction.type === DiscordInteractionType.APPLICATION_COMMAND &&
    interaction.data?.name === "setup-channel" &&
    userId === env.OWNER_DISCORD_ID;

  if (!isOwnerSetup) {
    const guildId = interaction.guild_id;
    if (!guildId) {
      return Response.json(
        ephemeralTextResponse("Bot ini hanya dapat digunakan di server Discord terdaftar."),
      );
    }

    const guild = await env.DB.prepare(
      "SELECT is_active FROM guilds WHERE guild_id = ? LIMIT 1",
    )
      .bind(guildId)
      .first<{ is_active: number }>();

    if (!guild || guild.is_active !== 1) {
      return Response.json(
        ephemeralTextResponse(
          "Server ini belum terdaftar atau tidak aktif untuk menggunakan Job Radar Bot.",
        ),
      );
    }
  }

  switch (interaction.type) {
    case DiscordInteractionType.APPLICATION_COMMAND:
      return Response.json(await handleSlashCommand(interaction, env, ctx, fetchFn));
    case DiscordInteractionType.MESSAGE_COMPONENT:
      return Response.json(await handleMessageComponent(interaction, env, ctx, fetchFn));
    case DiscordInteractionType.APPLICATION_COMMAND_AUTOCOMPLETE:
      return Response.json(await handleAutocomplete(interaction, env));
    case DiscordInteractionType.MODAL_SUBMIT:
      return Response.json(await handleModalSubmit(interaction, env, fetchFn));
    default:
      return Response.json({ error: "Unsupported interaction type" }, { status: 400 });
  }
}

export async function handleWorkerFetch(
  req: Request,
  env: Env,
  ctx: ExecutionContext,
  deps?: WorkerFetchDeps,
): Promise<Response> {
  const { pathname } = new URL(req.url);

  if (pathname === "/health") {
    if (req.method !== "GET") {
      return Response.json({ error: "Method not allowed" }, { status: 405, headers: { Allow: "GET" } });
    }
    return Response.json({ ok: true });
  }

  if (pathname.startsWith("/api/internal/")) {
    return handleInternalRequest(req, env, {
      announceFn: (targetEnv, summary) =>
        announceDailySummary(targetEnv, summary, deps?.fetchFn),
    });
  }

  if (pathname === "/discord/interactions") {
    return handleDiscordInteraction(req, env, ctx, deps?.fetchFn);
  }

  return Response.json({ error: "Not found" }, { status: 404 });
}

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return handleWorkerFetch(req, env, ctx);
  },
  async scheduled(event: ScheduledController, env: CronEnv, _ctx: ExecutionContext): Promise<void> {
    await handleScheduled(event, env);
  },
} satisfies ExportedHandler<CronEnv>;
