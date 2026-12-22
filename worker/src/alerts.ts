// Telling the owner when something breaks, in their own Telegram chat, so the bot never
// fails silently: an hourly run that can't start (e.g. the GitHub token expired), the
// clean-up, or an update that couldn't be handled. The full error is in the logs
// (Cloudflare dashboard -> Workers -> football-report-bot -> Logs).

import type { Env } from "./types.ts";
import { errorText, esc } from "./util.ts";
import { send } from "./telegram.ts";

export const ALERT_EVERY = 6 * 3600e3; // the same problem is reported at most this often

// Never throws: a failing alert must not hide the error it's about.
export async function alertOwner(env: Env, what: string, error: unknown, now = Date.now()) {
  const message = errorText(error).slice(0, 400);
  console.log(`${what} failed:`, error instanceof Error ? error.stack : error);
  try {
    const key = `_alert:${what}`;
    const last = await env.DB.prepare("SELECT t FROM state WHERE key = ?").bind(key).first<{ t: number }>();
    if (last && now - last.t < ALERT_EVERY) return false;
    await env.DB.prepare("INSERT OR REPLACE INTO state (key, value, t) VALUES (?, '{}', ?)").bind(key, now).run();
    const where = env.DEPLOY_ENV === "staging" ? " (staging)" : "";
    await send(env, env.TELEGRAM_CHAT_ID, `⚠️ <b>Bot problem${where}</b>: ${esc(what)} failed\n<code>${esc(message)}</code>\n\n` +
      `<i>Not repeated for 6 hours. Details: Cloudflare → Workers → football-report-bot → Logs.</i>`);
    return true;
  } catch (e) {
    console.log("alert failed too:", e instanceof Error ? e.stack : e);
    return false;
  }
}
