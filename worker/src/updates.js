// Each Telegram update: commands, button presses and typed answers.

import { adminLink } from "./admin.js";
import { cmdAsk } from "./ask.ts";
import { cmdFollow, cmdLast, cmdNext, cmdReport, cmdTable, cmdTeams, cmdTimezone, cmdUnfollow, cmdUsers, cmdWindow, decide, pickAction } from "./commands.js";
import { ensureOwner, getFollows, getUser, isOwner } from "./db.ts";
import { onboardAction, onboardText, startOnboarding } from "./onboarding.js";
import { showTable } from "./pictures.ts";
import { startReport } from "./runs.ts";
import { CLEAR_CONFIRM, clearAction, cmdSettings, settingsAction } from "./settings.js";
import { cleanSource, join, overLimit } from "./signup.js";
import { remember, send, tg } from "./telegram.ts";
import { esc } from "./util.ts";

export function help(u) {
  return [
    "<b>Commands</b>",
    "/settings: your teams, their order and an optional time window, with buttons",
    "/clear: delete the bot's messages and your commands from this chat",
    "/next: next match for each of your teams",
    "/last: last result, with a button for the full card + highlights",
    "/table: league table",
    "/ask <i>question</i>: about your teams' matches, e.g. <code>/ask how has our xG changed since October?</code>",
    "/teams: your teams and settings",
    "/follow <i>team</i>: e.g. <code>/follow Liverpool</code>",
    "/unfollow <i>team</i>: stop following",
    "/timezone <i>city</i>: e.g. <code>/timezone London</code>",
    "/window <i>from-to</i>: only get kickoffs in a time window, e.g. <code>/window 01:00-08:00</code> (<code>/window off</code>: every match)",
    "/report: the full card + highlights of your latest match now (add a team name for another)",
    "",
    u.window_on
      ? `Matches that kick off ${u.window_start}–${u.window_end} (${esc(u.tz)}) arrive by ${u.window_end}.`
      : `Every match of your teams arrives as soon as it's over (times in ${esc(u.tz)}).`,
    "Add a team name to /next, /last or /table to ask about any team, e.g. <code>/table Arsenal</code>.",
  ].join("\n");
}

export async function handleUpdate(update, env) {
  const chat = String(update.message?.chat?.id ?? update.callback_query?.message?.chat?.id ?? "");
  if (!chat || (update.message && update.message.chat.type !== "private")) return; // private chats only
  if (isOwner(env, chat)) await ensureOwner(env);
  const user = await getUser(env, chat);
  if (user?.status === "banned") return; // ignored entirely
  if (await overLimit(env, chat, !!update.callback_query)) {
    if (update.callback_query) await tg(env, "answerCallbackQuery", { callback_query_id: update.callback_query.id, text: "Slow down a little" }).catch(() => {});
    return;
  }
  const active = user?.status === "active";
  if (active) await env.DB.prepare("UPDATE users SET last_seen = ? WHERE chat_id = ?").bind(Date.now(), chat).run();

  if (update.callback_query) {
    const q = update.callback_query;
    const [action, arg] = (q.data || "").split(":");
    let note = "";
    try {
      if (["approve", "decline", "remove", "ban"].includes(action) && isOwner(env, chat)) {
        await decide(env, q, action, arg);
      } else if (action === "report" && active) {
        note = (await startReport(env, user, arg)).note;
      } else if (action === "tbl" && active) {
        await showTable(env, user, Number(arg), q.message.message_id, (q.data.split(":")[2] || "").split(".").filter(Boolean).map(Number));
      } else if (action === "st" && active) {
        note = await settingsAction(env, user, q.data.split(":").slice(1), q.message.message_id);
      } else if (action === "ob" && active) {
        note = await onboardAction(env, user, q.data.split(":").slice(1), q);
      } else if (action === "clr" && active) {
        note = await clearAction(env, user, arg, q.message.message_id);
      } else if (action === "pick" && active) {
        await tg(env, "deleteMessages", { chat_id: chat, message_ids: [q.message.message_id] }).catch(() => {});
        await pickAction(env, user, q.data.split(":").slice(1));
      } else if (action === "go" && active) {
        const go = { next: () => cmdNext(env, user, ""), table: () => cmdTable(env, user, ""), report: () => cmdReport(env, user, "") }[arg];
        if (go) await go();
      }
    } catch (e) {
      note = `Failed: ${e.message}`.slice(0, 190);
    }
    await tg(env, "answerCallbackQuery", { callback_query_id: q.id, text: note || undefined }).catch(() => {});
    return;
  }

  const msg = update.message;
  if (!msg?.text) return;
  if (user) await remember(env, chat, msg.message_id);
  const m = msg.text.trim().match(/^\/(\w+)(?:@\w+)?\s*(.*)$/s);
  const cmd = m ? m[1].toLowerCase() : "";
  const arg = m ? m[2].trim() : "";

  if (!active) {
    if (cmd === "start") return join(env, chat, msg.from, Date.now(), { source: cleanSource(arg) });
    if (user?.status === "pending") return send(env, chat, "⏳ Still waiting for the owner to approve you.");
    if (user?.status === "declined") return;
    return tg(env, "sendMessage", { chat_id: chat, text: "Send /start to ask for access." });
  }
  if (!m) {
    if (user.onboard) return onboardText(env, user, msg.text.trim()).catch((e) => send(env, chat, `⚠️ ${esc(e.message)}`));
    if (/\?$/.test(msg.text.trim()) && env.DEEPSEEK_API_KEY) return cmdAsk(env, user, msg.text.trim());
    return send(env, chat, "Send /help to see the commands.");
  }
  if (user.onboard) { // a command ends any step waiting for text
    await env.DB.prepare("UPDATE users SET onboard = NULL WHERE chat_id = ?").bind(chat).run();
    user.onboard = null;
  }

  try {
    const handler = {
      start: async () => ((await getFollows(env, chat)).length ? send(env, chat, help(user)) : startOnboarding(env, user)),
      help: () => send(env, chat, help(user)),
      next: () => cmdNext(env, user, arg),
      last: () => cmdLast(env, user, arg),
      table: () => cmdTable(env, user, arg),
      teams: () => cmdTeams(env, user),
      settings: () => cmdSettings(env, user),
      clear: () => send(env, chat, "🧹 Clear this chat? The bot's messages and your commands from the last 48 hours are deleted.",
        { reply_markup: CLEAR_CONFIRM("clr:no") }),
      follow: () => cmdFollow(env, user, arg),
      unfollow: () => cmdUnfollow(env, user, arg),
      timezone: () => cmdTimezone(env, user, arg),
      window: () => cmdWindow(env, user, arg),
      ask: () => cmdAsk(env, user, arg),
      report: () => cmdReport(env, user, arg),
      users: () => (isOwner(env, chat) ? cmdUsers(env) : null),
      admin: () => (isOwner(env, chat) ? adminLink(env) : null),
    }[cmd];
    if (!handler || (["users", "admin"].includes(cmd) && !isOwner(env, chat))) { // owner-only commands stay hidden
      return send(env, chat, "I don't know that one. Send /help to see the commands.");
    }
    await tg(env, "sendChatAction", { chat_id: chat, action: "typing" });
    await handler();
  } catch (e) {
    console.log(cmd, "failed", e.stack || e);
    await send(env, chat, `⚠️ /${cmd} failed: ${esc(e.message)}`);
  }
}
