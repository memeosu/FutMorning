// Telegram: the Bot API, the command menu, and remembering every message so it can be cleared.

import { SCHEMA, ensureOwner } from "./db.js";
import { DAY, localMinutes, startOfDay, toMin } from "./util.js";

export const COMMANDS = [
  ["next", "Next match"],
  ["last", "Last result"],
  ["table", "League table"],
  ["settings", "Teams and their order, with buttons"],
  ["clear", "Clear this chat"],
  ["teams", "Your teams and settings"],
  ["follow", "Follow a team: /follow Liverpool"],
  ["unfollow", "Stop following a team"],
  ["timezone", "Your time zone: /timezone London"],
  ["report", "Full card + highlights of the last match"],
  ["help", "What the bot can do"],
];

export const OWNER_COMMANDS = [...COMMANDS, ["users", "Who uses the bot"], ["admin", "Admin page: users, failed messages, quotas"]];

export async function tg(env, method, body) {
  const r = await fetch(`${env.TELEGRAM_API || "https://api.telegram.org"}/bot${env.TELEGRAM_BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const j = await r.json();
  if (!j.ok) throw new Error(`Telegram ${method}: ${j.description}`);
  return j.result;
}

export async function send(env, chat, text, extra = {}) {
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
export const setMenuButton = (env, origin) => tg(env, "setChatMenuButton", {
  menu_button: { type: "web_app", text: "Settings", web_app: { url: `${origin}/app` } },
});

// Remembered from the first Telegram update after a deploy, for the hourly jobs, which
// have no request to read it from.
let originSaved = "";
export async function saveOrigin(env, origin) {
  if (originSaved === origin) return;
  await env.DB.prepare("INSERT OR REPLACE INTO state (key, value, t) VALUES ('_origin', ?, ?)").bind(JSON.stringify(origin), Date.now() + 3650 * 86400e3).run();
  originSaved = origin;
}

export const appButton = (env, text = "⚙️ Open settings") => (env.PUBLIC_URL ? [{ text, web_app: { url: `${env.PUBLIC_URL}/app` } }] : null);

export async function setup(origin, env) {
  const webhook = await tg(env, "setWebhook", {
    url: `${origin}/telegram`,
    secret_token: env.WEBHOOK_SECRET,
    allowed_updates: ["message", "callback_query"],
    drop_pending_updates: true,
  });
  const asList = (cmds) => cmds.map(([command, description]) => ({ command, description }));
  await tg(env, "setMyCommands", { commands: asList(COMMANDS) });
  await tg(env, "setMyCommands", { commands: asList(OWNER_COMMANDS), scope: { type: "chat", chat_id: Number(env.TELEGRAM_CHAT_ID) } });
  await setMenuButton(env, origin);
  await ensureOwner(env);
  return { webhook, tables: SCHEMA.length };
}

// Every message (commands, replies, reports) from before today is deleted each morning at
// 06:55 their time (an hour before window_end, which is 08:00 for everyone now that
// there's no window to set; people who set one earlier keep their clean-up time).
export async function remember(env, chat, id) {
  await rememberMany(env, [{ chat_id: chat, message_id: id, t: Date.now() }]);
}

export async function rememberMany(env, items) {
  if (!items.length) return;
  await env.DB.batch(items.map((m) => env.DB.prepare("INSERT OR IGNORE INTO messages (chat_id, message_id, t) VALUES (?, ?, ?)")
    .bind(String(m.chat_id), Number(m.message_id), Number(m.t) || Date.now())));
}

export async function clearOld(env, now = Date.now()) {
  const { results: users } = await env.DB.prepare("SELECT * FROM users WHERE status = 'active' AND clear_days > 0").all();
  for (const u of users) {
    const clearAt = (toMin(u.window_end) - 65 + 1440) % 1440;
    if (Math.floor(localMinutes(new Date(now), u.tz) / 60) !== Math.floor(clearAt / 60)) continue;
    const cutoff = startOfDay(now, u.tz) - (u.clear_days - 1) * DAY;
    const { results } = await env.DB.prepare("SELECT message_id, t FROM messages WHERE chat_id = ? AND t < ?").bind(u.chat_id, cutoff).all();
    const ids = results.filter((m) => now - m.t < 47 * 3600e3).map((m) => m.message_id); // Telegram: 48 h max
    for (let i = 0; i < ids.length; i += 100) {
      try {
        await tg(env, "deleteMessages", { chat_id: u.chat_id, message_ids: ids.slice(i, i + 100) });
      } catch (e) {
        console.log("delete failed", u.chat_id, e.message);
      }
    }
    await env.DB.prepare("DELETE FROM messages WHERE chat_id = ? AND t < ?").bind(u.chat_id, cutoff).run();
  }
  await env.DB.prepare("DELETE FROM messages WHERE t < ?").bind(now - 3 * DAY).run(); // removed users, old rows
  await env.DB.prepare("DELETE FROM state WHERE t < ?").bind(now - 7 * DAY).run();
}

// Stored as JSON; rows saved before that hold the bare address.
async function loadOrigin(env) {
  const v = await env.DB.prepare("SELECT value FROM state WHERE key = '_origin'").first("value");
  if (!v) return "";
  try { return JSON.parse(v); } catch { return v; }
}

// Telegram's command menu, updated once after a deploy that changes it.
export const COMMANDS_VERSION = "5"; // 4: the Settings menu button opens the Mini App; 5: no /window

export async function updateCommands(env) {
  const row = await env.DB.prepare("SELECT value FROM state WHERE key = '_commands'").first();
  if (row?.value === JSON.stringify(COMMANDS_VERSION)) return;
  const origin = await loadOrigin(env);
  if (!origin) return; // the Worker's address comes with the first Telegram update: try again next hour
  await setMenuButton(env, origin);
  const asList = (cmds) => cmds.map(([command, description]) => ({ command, description }));
  await tg(env, "setMyCommands", { commands: asList(COMMANDS) });
  await tg(env, "setMyCommands", { commands: asList(OWNER_COMMANDS), scope: { type: "chat", chat_id: Number(env.TELEGRAM_CHAT_ID) } });
  // a far-future time keeps the row out of the weekly state clean-up
  await env.DB.prepare("INSERT OR REPLACE INTO state (key, value, t) VALUES ('_commands', ?, ?)")
    .bind(JSON.stringify(COMMANDS_VERSION), Date.now() + 3650 * 86400e3).run();
}
