// Telegram: the Bot API, the command menu, and remembering every message so it can be cleared.

import type { ChatId, Env, User } from "./types.ts";
import { SCHEMA, ensureOwner } from "./db.ts";
import { DAY, chunk, errorText, localMinutes, startOfDay, toMin } from "./util.ts";

// A sent message, kept so it can be cleared.
export interface MessageRef {
  chat_id: ChatId;
  message_id: number;
  t?: number;
}

export const COMMANDS: [string, string][] = [
  ["next", "Next match"],
  ["last", "Last result"],
  ["table", "League table"],
  ["settings", "Teams, order and time window, with buttons"],
  ["clear", "Clear this chat"],
  ["teams", "Your teams and settings"],
  ["follow", "Follow a team: /follow Liverpool"],
  ["unfollow", "Stop following a team"],
  ["timezone", "Your time zone: /timezone London"],
  ["window", "Optional time window: /window 01:00-08:00"],
  ["ask", "Ask about your teams' matches: /ask how has our xG changed?"],
  ["report", "Full card + highlights of the last match"],
  ["help", "What the bot can do"],
];

export const OWNER_COMMANDS: [string, string][] = [...COMMANDS, ["users", "Who uses the bot"], ["admin", "Admin page: users, failed messages, quotas"]];

// T: the result, when it's used.
export async function tg<T = { message_id: number }>(env: Env, method: string, body: unknown): Promise<T> {
  const r = await fetch(`${env.TELEGRAM_API || "https://api.telegram.org"}/bot${env.TELEGRAM_BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const j = await r.json<{ ok: boolean; description?: string; result: T }>();
  if (!j.ok) throw new Error(`Telegram ${method}: ${j.description}`);
  return j.result;
}

export async function send(env: Env, chat: ChatId, text: string, extra: Record<string, unknown> = {}) {
  const msg = await tg(env, "sendMessage", {
    chat_id: chat,
    text,
    parse_mode: "HTML",
    link_preview_options: { is_disabled: true },
    ...extra,
  });
  await remember(env, chat, msg.message_id);
  return msg;
}

// The button left of the message box opens the Mini App (settings), for everyone.
export const setMenuButton = (env: Env, origin: string) => tg(env, "setChatMenuButton", {
  menu_button: { type: "web_app", text: "Settings", web_app: { url: `${origin}/app` } },
});

// Remembered from the first Telegram update after a deploy, for the hourly jobs, which
// have no request to read it from.
let originSaved = "";
export async function saveOrigin(env: Env, origin: string) {
  if (originSaved === origin) return;
  await env.DB.prepare("INSERT OR REPLACE INTO state (key, value, t) VALUES ('_origin', ?, ?)").bind(JSON.stringify(origin), Date.now() + 3650 * 86400e3).run();
  originSaved = origin;
}

export const appButton = (env: Env, text = "⚙️ Open settings") => (env.PUBLIC_URL ? [{ text, web_app: { url: `${env.PUBLIC_URL}/app` } }] : null);

export async function setup(origin: string, env: Env) {
  const webhook = await tg(env, "setWebhook", {
    url: `${origin}/telegram`,
    secret_token: env.WEBHOOK_SECRET,
    allowed_updates: ["message", "callback_query"],
    drop_pending_updates: true,
  });
  const asList = (cmds: [string, string][]) => cmds.map(([command, description]) => ({ command, description }));
  await tg(env, "setMyCommands", { commands: asList(COMMANDS) });
  await tg(env, "setMyCommands", { commands: asList(OWNER_COMMANDS), scope: { type: "chat", chat_id: Number(env.TELEGRAM_CHAT_ID) } });
  await setMenuButton(env, origin);
  await ensureOwner(env);
  return { webhook, tables: SCHEMA.length };
}

// Every message (commands, replies, reports) from before today is deleted each morning,
// an hour before the user's window_end (06:55 for the default 08:00), window on or off.
export async function remember(env: Env, chat: ChatId, id: number) {
  await rememberMany(env, [{ chat_id: chat, message_id: id, t: Date.now() }]);
}

export async function rememberMany(env: Env, items: MessageRef[]) {
  if (!items.length) return;
  await env.DB.batch(items.map((m) => env.DB.prepare("INSERT OR IGNORE INTO messages (chat_id, message_id, t) VALUES (?, ?, ?)")
    .bind(String(m.chat_id), Number(m.message_id), Number(m.t) || Date.now())));
}

// One query and one batch for everyone whose morning it is: the free plan allows 50 queries a run.
export async function clearOld(env: Env, now = Date.now()) {
  const { results: users } = await env.DB.prepare("SELECT * FROM users WHERE status = 'active' AND clear_days > 0").all<User>();
  const due = users.filter((u) => {
    const clearAt = (toMin(u.window_end) - 65 + 1440) % 1440;
    return Math.floor(localMinutes(new Date(now), u.tz) / 60) === Math.floor(clearAt / 60);
  }).map((u) => ({ chat: u.chat_id, cutoff: startOfDay(now, u.tz) - (u.clear_days - 1) * DAY }));
  if (due.length) {
    const { results } = await env.DB.prepare("SELECT chat_id, message_id, t FROM messages WHERE chat_id IN (SELECT value FROM json_each(?)) AND t < ?")
      .bind(JSON.stringify(due.map((d) => d.chat)), Math.max(...due.map((d) => d.cutoff))).all<Required<MessageRef>>();
    for (const d of due) {
      // Telegram: 48 h max
      const ids = results.filter((m) => String(m.chat_id) === d.chat && m.t < d.cutoff && now - m.t < 47 * 3600e3).map((m) => m.message_id);
      for (const part of chunk(ids, 100)) {
        await tg(env, "deleteMessages", { chat_id: d.chat, message_ids: part }).catch((e) => console.log("delete failed", errorText(e)));
      }
    }
    await env.DB.batch(due.map((d) => env.DB.prepare("DELETE FROM messages WHERE chat_id = ? AND t < ?").bind(d.chat, d.cutoff)));
  }
  await env.DB.prepare("DELETE FROM messages WHERE t < ?").bind(now - 3 * DAY).run(); // removed users, old rows
  await env.DB.prepare("DELETE FROM state WHERE t < ?").bind(now - 7 * DAY).run();
}

// Stored as JSON; rows saved before that hold the bare address.
async function loadOrigin(env: Env) {
  const v = await env.DB.prepare("SELECT value FROM state WHERE key = '_origin'").first<string>("value");
  if (!v) return "";
  try { return JSON.parse(v); } catch { return v; }
}

// Telegram's command menu, updated once after a deploy that changes it.
export const COMMANDS_VERSION = "7"; // 4: the Settings menu button opens the Mini App; 6: /window is optional; 7: /ask

export async function updateCommands(env: Env) {
  const row = await env.DB.prepare("SELECT value FROM state WHERE key = '_commands'").first<{ value: string }>();
  if (row?.value === JSON.stringify(COMMANDS_VERSION)) return;
  const origin = await loadOrigin(env);
  if (!origin) return; // the Worker's address comes with the first Telegram update: try again next hour
  await setMenuButton(env, origin);
  const asList = (cmds: [string, string][]) => cmds.map(([command, description]) => ({ command, description }));
  await tg(env, "setMyCommands", { commands: asList(COMMANDS) });
  await tg(env, "setMyCommands", { commands: asList(OWNER_COMMANDS), scope: { type: "chat", chat_id: Number(env.TELEGRAM_CHAT_ID) } });
  // a far-future time keeps the row out of the weekly state clean-up
  await env.DB.prepare("INSERT OR REPLACE INTO state (key, value, t) VALUES ('_commands', ?, ?)")
    .bind(JSON.stringify(COMMANDS_VERSION), Date.now() + 3650 * 86400e3).run();
}
