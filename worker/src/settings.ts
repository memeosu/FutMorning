// /settings and /clear.

import type { Button, Env, User } from "./types.ts";
import { clearWindow, setWindow, windowLine } from "./commands.ts";
import { getFollows } from "./db.ts";
import { dropImages } from "./pictures.ts";
import { appButton, send, tg } from "./telegram.ts";
import { errorText, esc } from "./util.ts";

export const WINDOWS = ["00:00-08:00", "01:00-08:00", "02:00-09:00", "05:00-11:00"];

export async function settingsView(env: Env, user: User) {
  const teams = await getFollows(env, user.chat_id);
  const text = [
    "⚙️ <b>Settings</b>",
    "",
    "<b>Your teams</b> (the first leads your digest and tables)",
    ...(teams.length ? teams.map((t, i) => `${i + 1}. ${esc(t.name)}`) : ["None yet: /follow Real Madrid"]),
    "",
    windowLine(user),
    `🕐 <b>Time zone</b>: ${esc(user.tz)} (change with <code>/timezone London</code>)`,
    "",
    "Add a team with <code>/follow Liverpool</code>.",
  ].join("\n");
  const rows: Button[][] = teams.map((t, i) => [
    ...(i ? [{ text: `⬆️ ${t.name}`, callback_data: `st:up:${t.teamId}` }] : []),
    { text: `✖️ ${t.name}`, callback_data: `st:rm:${t.teamId}` },
  ]);
  if (appButton(env)) rows.unshift(appButton(env, "⚙️ Open settings app")!);
  // every match, or only a time window: the current choice ticked
  const current = user.window_on ? `${user.window_start}-${user.window_end}` : "";
  const win = (w: string): Button => ({ text: (w === current ? "✓ " : "") + w.replace("-", "–"), callback_data: `st:win:${w.replace(/:/g, "")}` });
  rows.push([{ text: `${user.window_on ? "" : "✓ "}📬 Every match`, callback_data: "st:win:off" }]);
  rows.push(WINDOWS.slice(0, 2).map(win));
  rows.push(WINDOWS.slice(2).map(win));
  rows.push([
    { text: "🧹 Clear chat", callback_data: "clr:ask" },
  ]);
  rows.push([
    { text: "📅 Next", callback_data: "go:next" },
    { text: "🏆 Table", callback_data: "go:table" },
    { text: "🎬 Report", callback_data: "go:report" },
  ]);
  return { text, reply_markup: { inline_keyboard: rows } };
}

export async function cmdSettings(env: Env, user: User) {
  const v = await settingsView(env, user);
  return send(env, user.chat_id, v.text, { reply_markup: v.reply_markup });
}

export async function settingsAction(env: Env, user: User, [what, arg, confirm]: string[], messageId: number) {
  const teams = await getFollows(env, user.chat_id);
  let note = "";
  if (what === "up" || what === "rm") {
    const i = teams.findIndex((t) => String(t.teamId) === arg);
    const team = teams[i];
    if (!team) return "That team isn't in your list any more.";
    if (what === "up" && i > 0) {
      [teams[i - 1], teams[i]] = [team, teams[i - 1]!];
      await env.DB.batch(teams.map((t, j) => env.DB.prepare("UPDATE follows SET pos = ? WHERE chat_id = ? AND fotmob = ?").bind(j, user.chat_id, t.teamId)));
      note = `${team.name} moved up`;
    }
    if (what === "rm") {
      if (confirm !== "yes") { // ask first: a stray tap shouldn't drop a team
        await tg(env, "editMessageReplyMarkup", {
          chat_id: user.chat_id, message_id: messageId,
          reply_markup: { inline_keyboard: [[
            { text: `Yes, stop following ${team.name}`, callback_data: `st:rm:${arg}:yes` },
            { text: "Cancel", callback_data: "st:back" },
          ]] },
        });
        return "";
      }
      await env.DB.prepare("DELETE FROM follows WHERE chat_id = ? AND fotmob = ?").bind(user.chat_id, team.teamId).run();
      note = `Stopped following ${team.name}`;
    }
    await dropImages(env, user.chat_id);
  } else if (what === "win") {
    if (arg === "off") {
      await clearWindow(env, user);
      note = "Every match, as soon as it's over";
    } else {
      const m = (arg || "").match(/^(\d{2})(\d{2})-(\d{2})(\d{2})$/);
      if (!m) return "";
      const start = `${m[1]}:${m[2]}`, end = `${m[3]}:${m[4]}`;
      await setWindow(env, user, start, end);
      note = `Time window ${start}–${end}`;
    }
  }
  const v = await settingsView(env, user);
  await tg(env, "editMessageText", { chat_id: user.chat_id, message_id: messageId, text: v.text, parse_mode: "HTML", reply_markup: v.reply_markup })
    .catch((e) => { if (!/not modified/i.test(errorText(e))) throw e; });
  return note;
}

// Telegram lets a bot delete messages in a private chat for 48 hours, its own and
// the user's; every message id is already recorded for the morning clean-up.
export const CLEAR_CONFIRM = (cancel: string) => ({ inline_keyboard: [[
  { text: "🧹 Yes, clear chat", callback_data: "clr:yes" },
  { text: "Cancel", callback_data: cancel },
]] });

export async function clearAction(env: Env, user: User, arg: string | undefined, messageId: number) {
  if (arg === "ask") { // from /settings: confirm in place
    await tg(env, "editMessageReplyMarkup", { chat_id: user.chat_id, message_id: messageId, reply_markup: CLEAR_CONFIRM("st:back") });
    return "";
  }
  if (arg === "no") { // from /clear: drop the question
    await tg(env, "deleteMessages", { chat_id: user.chat_id, message_ids: [messageId] }).catch(() => {});
    return "";
  }
  if (arg !== "yes") return "";
  const { results } = await env.DB.prepare("SELECT message_id FROM messages WHERE chat_id = ? AND t > ?")
    .bind(user.chat_id, Date.now() - 47 * 3600e3).all<{ message_id: number }>();
  const ids = [...new Set([...results.map((r) => r.message_id), messageId])];
  let failed = 0;
  for (let i = 0; i < ids.length; i += 100) {
    try {
      await tg(env, "deleteMessages", { chat_id: user.chat_id, message_ids: ids.slice(i, i + 100) });
    } catch (e) {
      failed++;
      console.log("clear failed", user.chat_id, errorText(e));
    }
  }
  await env.DB.prepare("DELETE FROM messages WHERE chat_id = ?").bind(user.chat_id).run();
  return failed ? "Some messages couldn't be deleted (older than 48 hours?)" : `Cleared ${ids.length} messages`;
}
