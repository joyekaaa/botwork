import type { DailyAnnouncementSummary } from "../api/internal";
import type { Env } from "../db/types";
import { buildDailyAnnouncementMessage, type DiscordMessagePayload } from "./views";

export const DISCORD_API_BASE = "https://discord.com/api/v10";
const DISCORD_USER_AGENT = "DiscordBot (https://github.com/job-radar-discord, 1.0)";

async function discordRequest<T = unknown>(
  url: string,
  method: string,
  body: unknown,
  botToken: string | null,
  fetchFn: typeof fetch = fetch,
): Promise<T> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "User-Agent": DISCORD_USER_AGENT,
  };
  if (botToken) {
    headers.Authorization = `Bot ${botToken}`;
  }

  const res = await fetchFn(url, {
    method,
    headers,
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new Error(`Discord API ${method} ${url} failed (${res.status}): ${detail}`);
  }

  const text = await res.text();
  if (!text) return undefined as T;
  return JSON.parse(text) as T;
}

/** Update the initial deferred interaction response via Discord webhook PATCH. */
export async function patchOriginalInteractionResponse(
  applicationId: string,
  interactionToken: string,
  payload: DiscordMessagePayload,
  fetchFn: typeof fetch = fetch,
): Promise<void> {
  const url = `${DISCORD_API_BASE}/webhooks/${encodeURIComponent(applicationId)}/${encodeURIComponent(interactionToken)}/messages/@original`;
  await discordRequest(url, "PATCH", payload, null, fetchFn);
}

/** Post a message to a Discord guild channel using the Bot token. */
export async function sendChannelMessage(
  env: Env,
  channelId: string,
  payload: DiscordMessagePayload,
  fetchFn: typeof fetch = fetch,
): Promise<void> {
  const url = `${DISCORD_API_BASE}/channels/${encodeURIComponent(channelId)}/messages`;
  await discordRequest(url, "POST", payload, env.DISCORD_BOT_TOKEN, fetchFn);
}

/** Open a DM channel with a Discord user and send a message. */
export async function sendDirectMessage(
  env: Env,
  userId: string,
  payload: DiscordMessagePayload,
  fetchFn: typeof fetch = fetch,
): Promise<void> {
  const dmChannel = await discordRequest<{ id: string }>(
    `${DISCORD_API_BASE}/users/@me/channels`,
    "POST",
    { recipient_id: userId },
    env.DISCORD_BOT_TOKEN,
    fetchFn,
  );
  if (!dmChannel?.id) {
    throw new Error("Discord API did not return a DM channel id");
  }
  await sendChannelMessage(env, dmChannel.id, payload, fetchFn);
}

/** Post 1 minimalist daily summary embed + button to every active guild's announce channel. */
export async function announceDailySummary(
  env: Env,
  summary: DailyAnnouncementSummary,
  fetchFn: typeof fetch = fetch,
): Promise<number> {
  const res = await env.DB.prepare(
    `SELECT guild_id, announce_channel_id
     FROM guilds
     WHERE is_active = 1 AND announce_channel_id IS NOT NULL
     ORDER BY created_at ASC, guild_id ASC`,
  ).all<{ guild_id: string; announce_channel_id: string }>();

  const targets = res.results;
  if (targets.length === 0) {
    return 0;
  }

  const payload = buildDailyAnnouncementMessage(summary);
  let announced = 0;
  let lastErr: unknown;

  for (const guild of targets) {
    try {
      await sendChannelMessage(env, guild.announce_channel_id, payload, fetchFn);
      announced += 1;
    } catch (err) {
      lastErr = err;
      console.error(`Failed to announce to guild ${guild.guild_id}:`, err);
    }
  }

  if (announced === 0 && lastErr !== undefined) {
    throw lastErr;
  }

  return announced;
}
