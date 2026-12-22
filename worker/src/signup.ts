// Joining: open sign-up with limits, or the owner's approval. And the abuse limits.
//
// Sign-up mode (set on the admin page; SIGNUP var until then):
//   open:     /start lets people straight in, up to MAX_SIGNUPS_DAY a day; past that,
//             or when something looks off, they wait for the owner as before
//   approval: every /start waits for the owner's ✅ / ❌ (the old way)
//   closed:   no new users
// Always: at most MAX_USERS people, bots and banned chats are ignored, each person may send
// MAX_PER_MINUTE messages or button presses a minute, and accounts that never pick a team
// are removed after IDLE_DAYS, so drive-by sign-ups don't hold places.

import type { Env, TgUser, User } from "./types.ts";
import { countUsers, getUser, isOwner, limits } from "./db.ts";
import { WELCOME, startOnboarding } from "./onboarding.ts";
import { send, tg } from "./telegram.ts";
import { tally, usedToday } from "./usage.ts";
import { esc } from "./util.ts";

export const MODES = ["open", "approval", "closed"];
export const IDLE_DAYS = 3;

export async function signupMode(env: Env) {
  const row = await env.DB.prepare("SELECT value FROM state WHERE key = '_signup'").first<string>("value");
  const mode: string | undefined = row ? JSON.parse(row).mode : env.SIGNUP;
  return mode && MODES.includes(mode) ? mode : "approval";
}

export async function setSignupMode(env: Env, mode: string) {
  if (!MODES.includes(mode)) throw new Error(`sign-up mode must be one of ${MODES.join(", ")}`);
  // a far-future time keeps the row out of the weekly state clean-up
  await env.DB.prepare("INSERT OR REPLACE INTO state (key, value, t) VALUES ('_signup', ?, ?)").bind(JSON.stringify({ mode }), Date.now() + 3650 * 86400e3).run();
}

// The tag in an invite link (t.me/<bot>?start=github): letters, digits, - and _ only. Anything else is ignored.
export function cleanSource(arg: unknown) {
  const s = String(arg || "").trim().toLowerCase();
  return /^[a-z0-9_-]{1,32}$/.test(s) ? s : null;
}

export function displayName(from: TgUser | undefined) {
  const n = [from?.first_name, from?.last_name].filter(Boolean).join(" ") || "Someone";
  return from?.username ? `${n} (@${from.username})` : n;
}

const ownerButtons = (rows: [text: string, data: string][]) => ({ reply_markup: { inline_keyboard: [rows.map(([text, data]) => ({ text, callback_data: data }))] } });

// quiet: the Mini App is doing the set-up, so no onboarding message in the chat
export async function join(env: Env, chat: string, from: TgUser | undefined, now = Date.now(), { quiet = false, source = null }: { quiet?: boolean; source?: string | null } = {}) {
  if (from?.is_bot) return;
  const user = await getUser(env, chat);
  if (user?.status === "banned") return;
  if (user?.status === "pending") return send(env, chat, "⏳ Still waiting for the owner to approve you.");
  if (user?.status === "declined") return send(env, chat, "Sorry, this bot isn't open to new users.");
  const mode = await signupMode(env);
  if (mode === "closed") return send(env, chat, "Sorry, the bot isn't taking new users right now.");
  const lim = limits(env);
  if ((await countUsers(env)) >= lim.users) {
    return send(env, chat, "Sorry, the bot is full right now. Try again in a few days.");
  }
  const name = displayName(from);
  const joinedToday = await usedToday(env, "signups", now);
  const open = mode === "open" && joinedToday < lim.signupsPerDay;
  await env.DB.prepare("INSERT OR REPLACE INTO users (chat_id, name, status, created, last_seen, source) VALUES (?, ?, ?, ?, ?, ?)")
    .bind(String(chat), name, open ? "active" : "pending", now, now, source).run();
  const via = source ? ` via <b>${esc(source)}</b>` : "";
  const used = await countUsers(env);
  if (open) {
    tally("signups");
    if (!quiet) await startOnboarding(env, { ...(await getUser(env, chat))! }, WELCOME);
    await send(env, env.TELEGRAM_CHAT_ID, `🆕 <b>${esc(name)}</b> joined${via} (${used}/${lim.users} places).`,
      ownerButtons([["🗑 Remove", `remove:${chat}`], ["🚫 Ban", `ban:${chat}`]]));
    return;
  }
  await send(env, chat, "👋 Hi! I've asked the owner to let you in. You'll get a message here once you're approved.");
  const why = mode === "open" ? ` · today's ${lim.signupsPerDay} open sign-ups are used` : "";
  await send(env, env.TELEGRAM_CHAT_ID, `🙋 <b>${esc(name)}</b>${via} wants to use the bot (${used}/${lim.users} places, counting them${why}).`,
    ownerButtons([["✅ Approve", `approve:${chat}`], ["❌ Decline", `decline:${chat}`], ["🚫 Ban", `ban:${chat}`]]));
}

// approve / decline / remove / ban / unban, from the owner's buttons or the admin page.
// Returns what happened, for the owner.
export async function applyDecision(env: Env, action: string, chat: string) {
  const user = await getUser(env, chat);
  if (!user) return "That person is gone.";
  if (isOwner(env, chat)) return "That's you.";
  const name = esc(user.name);
  if (action === "approve") {
    if (user.status !== "active") {
      await env.DB.prepare("UPDATE users SET status = 'active' WHERE chat_id = ?").bind(chat).run();
      await startOnboarding(env, { ...user, status: "active" }, "✅ You're in! Two taps and you're set up.\n\n");
    }
    return `✅ Approved <b>${name}</b>`;
  }
  if (action === "decline") {
    await env.DB.prepare("UPDATE users SET status = 'declined' WHERE chat_id = ?").bind(chat).run();
    await send(env, chat, "Sorry, the owner didn't approve access.").catch(() => {});
    return `❌ Declined <b>${name}</b>`;
  }
  if (action === "remove" || action === "ban") {
    await env.DB.batch([
      action === "ban"
        ? env.DB.prepare("UPDATE users SET status = 'banned', onboard = NULL WHERE chat_id = ?").bind(chat)
        : env.DB.prepare("DELETE FROM users WHERE chat_id = ?").bind(chat),
      env.DB.prepare("DELETE FROM follows WHERE chat_id = ?").bind(chat),
    ]);
    return action === "ban" ? `🚫 Banned <b>${name}</b>: the bot ignores them now.` : `🗑 Removed <b>${name}</b>. They can ask again with /start.`;
  }
  if (action === "unban") {
    await env.DB.prepare("DELETE FROM users WHERE chat_id = ?").bind(chat).run();
    return `↩️ Unbanned <b>${name}</b>. They can ask again with /start.`;
  }
  throw new Error(`unknown action ${action}`);
}

// Counts this chat's messages and button presses in the current minute. True if over the
// limit: the update is dropped, and the first time they cross it they're told.
export async function overLimit(env: Env, chat: string, isButton: boolean, now = Date.now()) {
  if (isOwner(env, chat)) return false;
  const minute = Math.floor(now / 60e3);
  const n = await env.DB.prepare(
    "INSERT INTO rate (chat_id, minute, n) VALUES (?, ?, 1) ON CONFLICT (chat_id) DO UPDATE SET " +
    "n = CASE WHEN rate.minute = excluded.minute THEN rate.n + 1 ELSE 1 END, minute = excluded.minute RETURNING n",
  ).bind(String(chat), minute).first<number>("n") ?? 0;
  const max = limits(env).perMinute;
  if (n <= max) return false;
  if (n === max + 1 && !isButton) {
    await tg(env, "sendMessage", { chat_id: chat, text: "🐢 Slow down a little: try again in a minute." }).catch(() => {});
  }
  return true;
}

// Hourly: people who joined but never picked a team, and requests nobody answered,
// give their places back.
export async function pruneIdle(env: Env, now = Date.now()) {
  const idle = now - IDLE_DAYS * 86400e3;
  const { results } = await env.DB.prepare(
    "SELECT chat_id, status FROM users WHERE ((status = 'active' AND created < ?) OR (status = 'pending' AND created < ?)) " +
    "AND chat_id NOT IN (SELECT chat_id FROM follows)",
  ).bind(idle, now - 14 * 86400e3).all<Pick<User, "chat_id" | "status">>();
  const gone = results.filter((u) => !isOwner(env, u.chat_id));
  for (const u of gone) {
    await env.DB.prepare("DELETE FROM users WHERE chat_id = ?").bind(u.chat_id).run();
    if (u.status === "active") {
      await tg(env, "sendMessage", { chat_id: u.chat_id, text: "You didn't pick a team, so I've freed your place. Send /start any time to come back." }).catch(() => {});
    }
  }
  if (gone.length) console.log(`freed ${gone.length} idle place(s)`);
  await env.DB.prepare("DELETE FROM rate WHERE minute < ?").bind(Math.floor(now / 60e3) - 60).run();
  await env.DB.prepare("DELETE FROM admin_sessions WHERE expires < ?").bind(now).run();
  return gone.length;
}
