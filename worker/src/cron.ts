import { pruneExpiredData, todayWibIso } from "./db/queries";
import type { Env } from "./db/types";

const CRON_MORNING_DISPATCH = "0 2 * * 1-5";
const CRON_NIGHTLY_PRUNE = "0 19 * * *";

export type CronEnv = Env & { GITHUB_REF?: string };

/** Handle Cloudflare Cron Triggers for morning GitHub workflow dispatch and nightly D1 pruning. */
export async function handleScheduled(
  event: ScheduledController,
  env: CronEnv,
  fetchFn: typeof fetch = fetch,
): Promise<void> {
  if (event.cron === CRON_MORNING_DISPATCH) {
    if (!env.GITHUB_REPO || !env.GITHUB_DISPATCH_TOKEN) {
      throw new Error("Missing GITHUB_REPO or GITHUB_DISPATCH_TOKEN for workflow dispatch");
    }
    const ref = env.GITHUB_REF || "main";
    const url = `https://api.github.com/repos/${env.GITHUB_REPO}/actions/workflows/daily-discovery.yml/dispatches`;
    const res = await fetchFn(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.GITHUB_DISPATCH_TOKEN}`,
        Accept: "application/vnd.github+json",
        "User-Agent": "job-radar-discord-worker",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ ref }),
    });
    if (!res.ok) {
      const detail = await res.text();
      throw new Error(`GitHub workflow dispatch failed (${res.status}): ${detail}`);
    }
    return;
  }

  if (event.cron === CRON_NIGHTLY_PRUNE) {
    await pruneExpiredData(env.DB, todayWibIso());
    return;
  }

  console.warn(`Unhandled cron expression: ${event.cron}`);
}
