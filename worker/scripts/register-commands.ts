/// <reference types="node" />
import { pathToFileURL } from "node:url";
import { DISCORD_COMMANDS } from "../src/discord/commands";

export { DISCORD_COMMANDS };

const DISCORD_API_BASE = "https://discord.com/api/v10";

/** Register all slash commands globally or scoped to a specific guild. */
export async function registerDiscordCommands(
  applicationId: string,
  botToken: string,
  guildId?: string,
  fetchFn: typeof fetch = fetch,
): Promise<unknown> {
  if (!applicationId || !botToken) {
    throw new Error("DISCORD_APPLICATION_ID and DISCORD_BOT_TOKEN are required");
  }

  const endpoint = guildId
    ? `${DISCORD_API_BASE}/applications/${encodeURIComponent(applicationId)}/guilds/${encodeURIComponent(guildId)}/commands`
    : `${DISCORD_API_BASE}/applications/${encodeURIComponent(applicationId)}/commands`;

  const res = await fetchFn(endpoint, {
    method: "PUT",
    headers: {
      Authorization: `Bot ${botToken}`,
      "Content-Type": "application/json",
      "User-Agent": "DiscordBot (https://github.com/job-radar-discord, 1.0)",
    },
    body: JSON.stringify(DISCORD_COMMANDS),
  });

  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new Error(`Failed to register Discord commands (${res.status}): ${detail}`);
  }

  return res.json();
}

async function main(): Promise<void> {
  const applicationId = process.env.DISCORD_APPLICATION_ID ?? "";
  const botToken = process.env.DISCORD_BOT_TOKEN ?? "";
  const guildId = process.env.DISCORD_GUILD_ID || undefined;

  const registered = await registerDiscordCommands(applicationId, botToken, guildId);
  const count = Array.isArray(registered) ? registered.length : DISCORD_COMMANDS.length;
  const scope = guildId ? `guild ${guildId}` : "global";
  console.log(`Registered ${count} Discord slash commands (${scope}).`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
