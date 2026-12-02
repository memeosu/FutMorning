// Telegram commands for the football report bot, running on Cloudflare Workers.
//
// Friends send /start; the owner (TELEGRAM_CHAT_ID) gets Approve / Decline
// buttons, and at most MAX_USERS people can be in. Each user has their own
// teams, time zone and morning window, kept in a D1 database.
//
// Telegram pushes each message to /telegram (a webhook), so replies are instant.
// The heavy work (images, video) runs on GitHub Actions. The Worker starts it
// only when someone's morning delivery is due and something is still to send;
// the run reads users from /api/users, keeps what it sent in /api/state, and
// reports message ids to /api/messages so they can be cleared.
//
// Secrets: TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID (owner), WEBHOOK_SECRET, GITHUB_TOKEN, BOT_API_KEY
// Vars:    GITHUB_REPO, MAX_USERS, MAX_TEAMS, MAX_REPORTS
// The GitHub token only needs Actions read/write: it starts the workflow.
// D1:      DB

const FOTMOB = "https://www.fotmob.com/api/data";
const UA = "football-report/2.0";
const DAY = 86400e3;

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS users (chat_id TEXT PRIMARY KEY, name TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'pending', tz TEXT NOT NULL DEFAULT 'Asia/Singapore', window_start TEXT NOT NULL DEFAULT '01:00', window_end TEXT NOT NULL DEFAULT '08:00', clear_days INTEGER NOT NULL DEFAULT 1, reports_day TEXT NOT NULL DEFAULT '', reports_count INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS follows (chat_id TEXT NOT NULL, fotmob INTEGER NOT NULL, name TEXT NOT NULL, espn INTEGER, youtube TEXT NOT NULL DEFAULT '[]', PRIMARY KEY (chat_id, fotmob))`,
  `CREATE TABLE IF NOT EXISTS messages (chat_id TEXT NOT NULL, message_id INTEGER NOT NULL, t INTEGER NOT NULL, PRIMARY KEY (chat_id, message_id))`,
  // per match: what each chat was sent and reusable Telegram file ids (written by bot.py)
  `CREATE TABLE IF NOT EXISTS state (key TEXT PRIMARY KEY, value TEXT NOT NULL, t INTEGER NOT NULL)`,
  // official YouTube channels found by bot.py, per club ("team:<fotmob id>") and league ("league:<fotmob id>")
  `CREATE TABLE IF NOT EXISTS channels (key TEXT PRIMARY KEY, ids TEXT NOT NULL, t INTEGER NOT NULL)`,
  // /next and /table pictures drawn by bot.py ("next:<chat>", "table:<chat>:<league>"), served at /img/<id>.png
  `CREATE TABLE IF NOT EXISTS images (key TEXT PRIMARY KEY, id TEXT NOT NULL, title TEXT NOT NULL DEFAULT '', pos INTEGER NOT NULL DEFAULT 0, png BLOB NOT NULL, t INTEGER NOT NULL)`,
];
// columns added after the first release (a duplicate column error means it's already there)
const MIGRATIONS = [
  "ALTER TABLE follows ADD COLUMN pos INTEGER",
  "ALTER TABLE images ADD COLUMN sig TEXT",
  "ALTER TABLE users ADD COLUMN onboard TEXT", // step waiting for typed text: team / tz (":s" = a single choice, not the full set-up)
];

let schemaReady = false;
async function ensureSchema(env) {
  if (schemaReady) return;
  await env.DB.batch(SCHEMA.map((s) => env.DB.prepare(s)));
  for (const sql of MIGRATIONS) {
    await env.DB.prepare(sql).run().catch((e) => {
      if (!/duplicate column/i.test(String(e.message || e))) throw e;
    });
  }
  schemaReady = true;
}

const COMMANDS = [
  ["next", "Next match"],
  ["last", "Last result"],
  ["table", "League table"],
  ["settings", "Teams, order and morning window, with buttons"],
  ["clear", "Clear this chat"],
  ["teams", "Your teams and settings"],
  ["follow", "Follow a team: /follow Liverpool"],
  ["unfollow", "Stop following a team"],
  ["timezone", "Your time zone: /timezone London"],
  ["window", "Kickoff window: /window 01:00-08:00"],
  ["report", "Full card + highlights of the last match"],
  ["help", "What the bot can do"],
];
const OWNER_COMMANDS = [...COMMANDS, ["users", "Who uses the bot"]];

function help(u) {
  return [
    "<b>Commands</b>",
    "/settings: your teams, their order and your morning window, with buttons",
    "/clear: delete the bot's messages and your commands from this chat",
    "/next: next match for each of your teams",
    "/last: last result, with a button for the full card + highlights",
    "/table: league table",
    "/teams: your teams and settings",
    "/follow <i>team</i>: e.g. <code>/follow Liverpool</code>",
    "/unfollow <i>team</i>: stop following",
    "/timezone <i>city</i>: e.g. <code>/timezone London</code>",
    "/window <i>from-to</i>: which kickoffs you get, e.g. <code>/window 01:00-08:00</code>",
    "/report: the full card + highlights of your latest match now (add a team name for another)",
    "",
    `Every morning, matches that kicked off ${u.window_start}–${u.window_end} (${esc(u.tz)}) arrive by ${u.window_end}.`,
    "Add a team name to /next, /last or /table to ask about any team, e.g. <code>/table Arsenal</code>.",
  ].join("\n");
}

const num = (v, d) => (Number.isFinite(Number(v)) && v !== "" && v != null ? Number(v) : d);
const limits = (env) => ({
  users: num(env.MAX_USERS, 10),
  teams: num(env.MAX_TEAMS, 5),
  reports: num(env.MAX_REPORTS, 5),
});

export default {
  async fetch(request, env, ctx) {
    await ensureSchema(env);
    const url = new URL(request.url);
    env.PUBLIC_URL = url.origin; // where Telegram fetches the /next and /table pictures
    const img = url.pathname.match(/^\/img\/([0-9a-f-]{36})\.png$/);
    if (img && request.method === "GET") {
      const row = await env.DB.prepare("SELECT png FROM images WHERE id = ?").bind(img[1]).first();
      if (!row) return new Response("not found", { status: 404 });
      return new Response(new Uint8Array(row.png), { headers: { "content-type": "image/png", "cache-control": "public, max-age=86400" } });
    }
    if (url.pathname === "/telegram" && request.method === "POST") {
      if (request.headers.get("X-Telegram-Bot-Api-Secret-Token") !== env.WEBHOOK_SECRET) {
        return new Response("forbidden", { status: 403 });
      }
      const update = await request.json();
      ctx.waitUntil(handleUpdate(update, env).catch((e) => console.log("update failed", e.stack || e)));
      return new Response("ok");
    }
    if (url.pathname.startsWith("/api/")) {
      if (!env.BOT_API_KEY || request.headers.get("authorization") !== `Bearer ${env.BOT_API_KEY}`) {
        return new Response("forbidden", { status: 403 });
      }
      if (url.pathname === "/api/users") return Response.json({ users: await apiUsers(env) });
      if (url.pathname === "/api/state" && request.method === "GET") {
        const since = Number(url.searchParams.get("since")) || 0;
        const { results } = await env.DB.prepare("SELECT key, value FROM state WHERE t >= ?").bind(since).all();
        return Response.json({ entries: Object.fromEntries(results.map((r) => [r.key, JSON.parse(r.value)])) });
      }
      if (url.pathname === "/api/state" && request.method === "POST") {
        const { entries = {} } = await request.json();
        const rows = Object.entries(entries);
        if (rows.length) {
          await env.DB.batch(rows.map(([key, v]) => env.DB.prepare("INSERT OR REPLACE INTO state (key, value, t) VALUES (?, ?, ?)")
            .bind(key, JSON.stringify(v), Date.parse(v.kickoff) || Date.now())));
        }
        return Response.json({ ok: true, stored: rows.length });
      }
      if (url.pathname === "/api/channels" && request.method === "GET") {
        const { results } = await env.DB.prepare("SELECT key, ids, t FROM channels").all();
        return Response.json({ channels: Object.fromEntries(results.map((r) => [r.key, { ids: JSON.parse(r.ids), t: r.t }])) });
      }
      if (url.pathname === "/api/channels" && request.method === "POST") {
        const { channels = {} } = await request.json();
        const rows = Object.entries(channels).filter(([key, ids]) => /^(team|league):\d+$/.test(key) &&
          Array.isArray(ids) && ids.length <= 5 && ids.every((id) => /^UC[\w-]{22}$/.test(id)));
        if (rows.length) {
          await env.DB.batch(rows.map(([key, ids]) => env.DB.prepare("INSERT OR REPLACE INTO channels (key, ids, t) VALUES (?, ?, ?)")
            .bind(key, JSON.stringify(ids), Date.now())));
        }
        return Response.json({ ok: true, stored: rows.length });
      }
      if (url.pathname === "/api/images" && request.method === "GET") {
        const { results } = await env.DB.prepare("SELECT key, t, sig, pos FROM images").all();
        return Response.json({ images: Object.fromEntries(results.map((r) => [r.key, { t: r.t, sig: r.sig, pos: r.pos }])) });
      }
      if (url.pathname === "/api/images" && request.method === "POST") {
        const { key, title = "", pos = 0, png, sig = null } = await request.json();
        if (!/^(next:-?\d+|table:-?\d+:[\w-]+)$/.test(key || "") || typeof png !== "string") {
          return new Response("bad image", { status: 400 });
        }
        const bytes = Uint8Array.from(atob(png), (ch) => ch.charCodeAt(0));
        if (bytes.length > 1.8e6) return new Response("image too big", { status: 413 });
        await env.DB.prepare("INSERT OR REPLACE INTO images (key, id, title, pos, png, t, sig) VALUES (?, ?, ?, ?, ?, ?, ?)")
          .bind(key, crypto.randomUUID(), String(title).slice(0, 80), Number(pos) || 0, bytes, Date.now(), sig ? String(sig).slice(0, 20000) : null).run();
        return Response.json({ ok: true });
      }
      if (url.pathname === "/api/messages" && request.method === "POST") {
        const { messages = [] } = await request.json();
        await rememberMany(env, messages);
        return Response.json({ ok: true, stored: messages.length });
      }
      return new Response("not found", { status: 404 });
    }
    if (url.pathname === "/setup" && url.searchParams.get("key") === env.WEBHOOK_SECRET) {
      return Response.json(await setup(url.origin, env));
    }
    return new Response("football report bot", { status: 200 });
  },

  async scheduled(event, env, ctx) {
    await ensureSchema(env);
    const job = event.cron === "5 * * * *" ? maybeStartRun(env) : clearOld(env).then(() => fillEspnIds(env)).then(() => updateCommands(env));
    ctx.waitUntil(job.catch((e) => console.log(event.cron, "failed", e.stack || e)));
  },
};

// ------------------------------------------------------------ telegram ----
async function tg(env, method, body) {
  const r = await fetch(`${env.TELEGRAM_API || "https://api.telegram.org"}/bot${env.TELEGRAM_BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const j = await r.json();
  if (!j.ok) throw new Error(`Telegram ${method}: ${j.description}`);
  return j.result;
}

async function send(env, chat, text, extra = {}) {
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

async function setup(origin, env) {
  const webhook = await tg(env, "setWebhook", {
    url: `${origin}/telegram`,
    secret_token: env.WEBHOOK_SECRET,
    allowed_updates: ["message", "callback_query"],
    drop_pending_updates: true,
  });
  const asList = (cmds) => cmds.map(([command, description]) => ({ command, description }));
  await tg(env, "setMyCommands", { commands: asList(COMMANDS) });
  await tg(env, "setMyCommands", { commands: asList(OWNER_COMMANDS), scope: { type: "chat", chat_id: Number(env.TELEGRAM_CHAT_ID) } });
  await ensureOwner(env);
  return { webhook, tables: SCHEMA.length };
}

// -------------------------------------------------------------- users ----
const isOwner = (env, chat) => String(chat) === String(env.TELEGRAM_CHAT_ID);
const getUser = (env, chat) => env.DB.prepare("SELECT * FROM users WHERE chat_id = ?").bind(String(chat)).first();

async function getFollows(env, chat) {
  const { results } = await env.DB.prepare("SELECT * FROM follows WHERE chat_id = ? ORDER BY COALESCE(pos, rowid), rowid").bind(String(chat)).all();
  return results.map((r) => ({ name: r.name, fotmob: r.fotmob, espn: r.espn ?? null, youtube: JSON.parse(r.youtube || "[]") }));
}

async function countUsers(env) {
  const r = await env.DB.prepare("SELECT COUNT(*) AS n FROM users WHERE status IN ('active', 'pending')").first();
  return r.n;
}

// The owner is always in (default settings; teams are added with /follow).
async function ensureOwner(env) {
  await env.DB.prepare("INSERT OR IGNORE INTO users (chat_id, name, status, created) VALUES (?, 'owner', 'active', ?)")
    .bind(String(env.TELEGRAM_CHAT_ID), Date.now()).run();
}

async function apiUsers(env) {
  await ensureOwner(env);
  const { results: users } = await env.DB.prepare("SELECT * FROM users WHERE status = 'active'").all();
  const { results: follows } = await env.DB.prepare("SELECT * FROM follows ORDER BY COALESCE(pos, rowid), rowid").all();
  return users.map((u) => ({
    chat_id: u.chat_id, name: u.name, tz: u.tz, window_start: u.window_start, window_end: u.window_end,
    teams: follows.filter((f) => f.chat_id === u.chat_id)
      .map((f) => ({ name: f.name, fotmob: f.fotmob, espn: f.espn ?? null, youtube: JSON.parse(f.youtube || "[]") })),
  }));
}

function displayName(from) {
  const n = [from?.first_name, from?.last_name].filter(Boolean).join(" ") || "Someone";
  return from?.username ? `${n} (@${from.username})` : n;
}

async function join(env, chat, from) {
  const user = await getUser(env, chat);
  if (user?.status === "pending") return send(env, chat, "⏳ Still waiting for the owner to approve you.");
  if (user?.status === "declined") return send(env, chat, "Sorry, this bot isn't open to new users.");
  const lim = limits(env);
  if ((await countUsers(env)) >= lim.users) {
    return send(env, chat, "Sorry, the bot is full right now. Ask the owner to make room.");
  }
  const name = displayName(from);
  await env.DB.prepare("INSERT OR REPLACE INTO users (chat_id, name, status, created) VALUES (?, ?, 'pending', ?)")
    .bind(String(chat), name, Date.now()).run();
  await send(env, chat, "👋 Hi! I've asked the owner to let you in. You'll get a message here once you're approved.");
  const used = await countUsers(env);
  await send(env, env.TELEGRAM_CHAT_ID, `🙋 <b>${esc(name)}</b> wants to use the bot (${used}/${lim.users} places, counting them).`, {
    reply_markup: { inline_keyboard: [[
      { text: "✅ Approve", callback_data: `approve:${chat}` },
      { text: "❌ Decline", callback_data: `decline:${chat}` },
    ]] },
  });
}

async function decide(env, q, action, chat) {
  const user = await getUser(env, chat);
  const done = (text) => tg(env, "editMessageText", {
    chat_id: q.message.chat.id, message_id: q.message.message_id, text, parse_mode: "HTML",
  }).catch(() => {});
  if (!user) return done("That request is gone.");
  if (action === "approve") {
    if (user.status !== "active") {
      await env.DB.prepare("UPDATE users SET status = 'active' WHERE chat_id = ?").bind(chat).run();
      await startOnboarding(env, { ...user, status: "active" }, "✅ You're in!\n\n");
    }
    return done(`✅ Approved <b>${esc(user.name)}</b>`);
  }
  if (action === "decline") {
    await env.DB.prepare("UPDATE users SET status = 'declined' WHERE chat_id = ?").bind(chat).run();
    await send(env, chat, "Sorry, the owner didn't approve access.").catch(() => {});
    return done(`❌ Declined <b>${esc(user.name)}</b>`);
  }
  if (action === "remove") {
    await env.DB.batch([
      env.DB.prepare("DELETE FROM users WHERE chat_id = ?").bind(chat),
      env.DB.prepare("DELETE FROM follows WHERE chat_id = ?").bind(chat),
    ]);
    return done(`🗑 Removed <b>${esc(user.name)}</b>. They can ask again with /start.`);
  }
}

// ---------------------------------------------------- message clear-up ----
// Every message (commands, replies, reports) is deleted the morning after,
// an hour before the user's window ends (06:55 for an 08:00 window).
async function remember(env, chat, id) {
  await rememberMany(env, [{ chat_id: chat, message_id: id, t: Date.now() }]);
}

async function rememberMany(env, items) {
  if (!items.length) return;
  await env.DB.batch(items.map((m) => env.DB.prepare("INSERT OR IGNORE INTO messages (chat_id, message_id, t) VALUES (?, ?, ?)")
    .bind(String(m.chat_id), Number(m.message_id), Number(m.t) || Date.now())));
}

async function clearOld(env, now = Date.now()) {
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

// ------------------------------------------------- starting GitHub runs ----
// Hourly at :05. A run is started only if some user is in their delivery
// period (from 1h45 after their window opens, until 5 hours after it closes) and
// one of their teams has a finished match in that window that they haven't fully had yet
// (report, plus the video or YouTube link). Most hours nothing is started.
const FINISH_AFTER = 105 * 60e3; // a match can't be over sooner after kickoff
const VIDEO_WAIT = 8 * 3600e3; // as in bot.py: how long after kickoff a video may still be on its way

async function maybeStartRun(env, now = Date.now(), dispatch = true) {
  const { results: users } = await env.DB.prepare("SELECT * FROM users WHERE status = 'active'").all();
  const { results: follows } = await env.DB.prepare("SELECT chat_id, fotmob FROM follows").all();
  const { results: rows } = await env.DB.prepare("SELECT key, value FROM state WHERE t >= ?").bind(now - 3 * DAY).all();
  const state = Object.fromEntries(rows.map((r) => [r.key, JSON.parse(r.value)]));
  const pending = [];
  for (const u of users) {
    const teams = follows.filter((f) => f.chat_id === u.chat_id).map((f) => f.fotmob);
    for (const back of [0, 1]) { // today and, for late windows, yesterday
      const day = startOfDay(now, u.tz) - back * DAY;
      const start = day + toMin(u.window_start) * 60e3, end = day + toMin(u.window_end) * 60e3;
      if (!(start + FINISH_AFTER <= now && now < end + 5 * 3600e3)) continue;
      for (const id of teams) {
        const d = await fotmobTeam(id).catch(() => null);
        if (!d) { pending.push(`${u.chat_id}: FotMob unreachable for ${id}`); continue; }
        for (const f of fixtures(d)) {
          const ko = Date.parse(f.status?.utcTime);
          if (f.status?.cancelled || !(start <= ko && ko < end)) continue;
          if (!f.status?.finished && now - ko < 4 * 3600e3) continue; // still playing: nothing to send yet
          const st = state[matchKey(ko, f.id)] || {};
          const got = st.chats?.[u.chat_id] || {};
          // a video may still come after the report and link: keep checking until it's sent
          const waitVideo = st.expect_video && now - ko < VIDEO_WAIT;
          if (!(got.report && ((got.videos || []).length || (got.link && !waitVideo)))) pending.push(`${u.chat_id}: ${f.home.name} v ${f.away.name}`);
        }
      }
    }
  }
  if (!pending.length) return { started: false, pending, refreshed: await maybeRefreshImages(env, users, follows, now, dispatch) };
  console.log("starting run for", pending.join("; "));
  if (dispatch) {
    await gh(env, `/actions/workflows/football-report.yml/dispatches`, {
      method: "POST", body: JSON.stringify({ ref: "main", inputs: {} }),
    });
  }
  return { started: true, pending }; // that run redraws the pictures too
}

// Someone's /next or /table picture is missing or a day old: a short drawing run,
// at most every 3 hours (about a minute of GitHub Actions each).
async function maybeRefreshImages(env, users, follows, now, dispatch) {
  // hourly: redraw as soon as anyone's pictures no longer match the live data
  for (const u of users) {
    if (!follows.some((f) => f.chat_id === u.chat_id)) continue;
    const want = await expectedPictures(env, u, true).catch(() => null);
    if (!want) continue;
    const next = (await storedImages(env, `next:${u.chat_id}`))[0];
    const tables = await storedImages(env, `table:${u.chat_id}:%`);
    if (next?.sig === want.next && tablesMatch(u, tables, want)) continue;
    console.log("pictures out of date for", u.chat_id);
    return dispatch ? requestRedraw(env, now) : true;
  }
  return false;
}

// same key bot.py uses: kickoff (UTC) + FotMob match id
function matchKey(ms, id) {
  const iso = new Date(ms).toISOString(); // 2026-11-28T20:00:00.000Z
  return `${iso.slice(0, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}T${iso.slice(11, 13)}${iso.slice(14, 16)}-${id}`;
}

// ------------------------------------------------------------ commands ----
async function handleUpdate(update, env) {
  const chat = String(update.message?.chat?.id ?? update.callback_query?.message?.chat?.id ?? "");
  if (!chat || (update.message && update.message.chat.type !== "private")) return; // private chats only
  if (isOwner(env, chat)) await ensureOwner(env);
  const user = await getUser(env, chat);
  const active = user?.status === "active";

  if (update.callback_query) {
    const q = update.callback_query;
    const [action, arg] = (q.data || "").split(":");
    let note = "";
    try {
      if (["approve", "decline", "remove"].includes(action) && isOwner(env, chat)) {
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
    if (cmd === "start") return join(env, chat, msg.from);
    if (user?.status === "pending") return send(env, chat, "⏳ Still waiting for the owner to approve you.");
    if (user?.status === "declined") return;
    return tg(env, "sendMessage", { chat_id: chat, text: "Send /start to ask for access." });
  }
  if (!m) {
    if (user.onboard) return onboardText(env, user, msg.text.trim()).catch((e) => send(env, chat, `⚠️ ${esc(e.message)}`));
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
      report: () => cmdReport(env, user, arg),
      users: () => (isOwner(env, chat) ? cmdUsers(env) : null),
    }[cmd];
    if (!handler) return send(env, chat, "I don't know that one. Send /help to see the commands.");
    await tg(env, "sendChatAction", { chat_id: chat, action: "typing" });
    await handler();
  } catch (e) {
    console.log(cmd, "failed", e.stack || e);
    await send(env, chat, `⚠️ /${cmd} failed: ${esc(e.message)}`);
  }
}

// ----------------------------------------------------------- onboarding ----
// New users choose teams, time zone and window with buttons (callback data "ob:<step>[:arg][:s]").
// ":s" marks a single choice (/follow or /timezone without text): confirm and stop, no further steps.
// users.onboard holds the step waiting for typed text ("team", "tz", with ":s" for a single choice).
const POPULAR = [
  ["Real Madrid", 8633, "Real Madrid", "LaLiga"], ["Barcelona", 8634, "Barcelona", "LaLiga"],
  ["Arsenal", 9825, "Arsenal", "Premier League"], ["Liverpool", 8650, "Liverpool", "Premier League"],
  ["Man City", 8456, "Manchester City", "Premier League"], ["Man Utd", 10260, "Manchester United", "Premier League"],
  ["Chelsea", 8455, "Chelsea", "Premier League"], ["Bayern", 9823, "Bayern München", "Bundesliga"],
  ["PSG", 9847, "Paris Saint-Germain", "Ligue 1"], ["Inter", 8636, "Inter", "Serie A"],
];
const ZONES = [
  ["Singapore", "Asia/Singapore"], ["London", "Europe/London"], ["New York", "America/New_York"], ["Los Angeles", "America/Los_Angeles"],
  ["Sydney", "Australia/Sydney"], ["Kuala Lumpur", "Asia/Kuala_Lumpur"], ["Madrid", "Europe/Madrid"], ["Dubai", "Asia/Dubai"],
];

const setOnboard = (env, user, value) => {
  user.onboard = value;
  return env.DB.prepare("UPDATE users SET onboard = ? WHERE chat_id = ?").bind(value, user.chat_id).run();
};

async function editStep(env, user, messageId, view) {
  await tg(env, "editMessageText", { chat_id: user.chat_id, message_id: messageId, text: view.text, parse_mode: "HTML", link_preview_options: { is_disabled: true }, reply_markup: view.reply_markup })
    .catch((e) => { if (!/not modified/i.test(e.message)) throw e; });
}

const startOnboarding = async (env, user, greeting = "") => {
  const v = await teamStep(env, user, false, greeting);
  return send(env, user.chat_id, v.text, { reply_markup: v.reply_markup });
};

async function teamStep(env, user, solo = false, greeting = "") {
  const mine = new Set((await getFollows(env, user.chat_id)).map((t) => t.fotmob));
  const s = solo ? ":s" : "";
  const rows = chunk(POPULAR.map(([label, id]) => ({ text: (mine.has(id) ? "✓ " : "") + label, callback_data: `ob:t:${id}${s}` })), 2);
  rows.push([{ text: "🔎 Another team", callback_data: `ob:find${s}` }]);
  return { text: `${greeting}⚽ Which team do you follow?`, reply_markup: { inline_keyboard: rows } };
}

function tzStep(user, solo = true) {
  const now = new Date(), s = solo ? ":s" : "";
  const rows = chunk(ZONES.map(([city, tz]) => ({
    text: `${tz === user.tz ? "✓ " : ""}${city} · ${fmtTime(now, tz)}`, callback_data: `ob:tz:${tz}${s}`,
  })), 2);
  rows.push([{ text: "🔎 Other city", callback_data: `ob:tzfind${s}` }]);
  const here = ZONES.some(([, tz]) => tz === user.tz) ? "" : `\nNow: <b>${esc(user.tz)}</b> (${fmtTime(now, user.tz)}).`;
  return { text: `🕐 Where are you? Reports arrive in your morning.${here}`, reply_markup: { inline_keyboard: rows } };
}

function windowStep() {
  const rows = WINDOWS.map((w, i) => [{ text: w.replace("-", "–") + (w === "01:00-08:00" ? " (recommended)" : ""), callback_data: `ob:w:${i}` }]);
  return { text: "🌅 Which matches should land in your morning report? (kickoff times, your time)", reply_markup: { inline_keyboard: rows } };
}

async function doneStep(env, user) {
  const teams = (await getFollows(env, user.chat_id)).map((t) => esc(t.name));
  const text = [
    "🎉 <b>You're all set!</b>",
    "",
    `⚽ Teams: ${teams.join(", ") || "none yet (add one with /follow Real Madrid)"}`,
    `🕐 Time zone: ${esc(user.tz)} (now ${fmtTime(new Date(), user.tz)})`,
    `🌅 Window: kickoffs ${user.window_start}–${user.window_end}, sent by ${user.window_end}`,
    "",
    "Each morning, for the matches in your window:",
    "• the match card",
    "• lineups with player ratings",
    "• the highlights video, or a link where there's no video",
    "• a digest if there were 2 or more matches",
    "",
    "Handy: /next /last /table /report",
    "Change anything later with /settings.",
  ].join("\n");
  return { text };
}

const afterFollow = (text, solo) => ({
  text,
  reply_markup: solo ? undefined : { inline_keyboard: [[
    { text: "➕ Add another team", callback_data: "ob:more" },
    { text: "Next →", callback_data: "ob:next" },
  ]] },
});

async function onboardAction(env, user, [step, arg, flag], q) {
  const messageId = q.message.message_id;
  const solo = (step === "t" || step === "tz" ? flag : arg) === "s";
  const s = solo ? ":s" : "";
  const edit = (v) => editStep(env, user, messageId, v);
  if (step === "t") {
    const id = Number(arg);
    let found = POPULAR.find((p) => p[1] === id);
    if (found) found = { id, name: found[2], leagueName: found[3] };
    else { // candidate from a typed search: the button text is "Name · League"
      const label = (q.message.reply_markup?.inline_keyboard || []).flat().find((b) => b.callback_data === q.data)?.text;
      const [name, leagueName] = (label || "").split(" · ");
      if (!name) return "That button is out of date.";
      found = { id, name, leagueName };
    }
    const r = await followTeam(env, user, found);
    await setOnboard(env, user, null);
    if (solo) await edit({ text: r.state === "ok" ? `${r.text}\n${HIGHLIGHTS}` : r.text });
    else await edit(afterFollow(r.state === "ok" ? `✅ Following <b>${esc(found.name)}</b>.` : r.text, false));
    return r.state === "ok" ? "" : r.text.replace(/<[^>]+>/g, "");
  }
  if (step === "find") {
    await setOnboard(env, user, "team" + s);
    await edit({ text: "🔎 Type the team's name", reply_markup: { inline_keyboard: [[{ text: "↩️ Back", callback_data: `ob:back${s}` }]] } });
  } else if (step === "back" || step === "more") {
    await setOnboard(env, user, null);
    await edit(await teamStep(env, user, solo));
  } else if (step === "next") {
    await setOnboard(env, user, null);
    await edit(tzStep(user, false));
  } else if (step === "tzfind") {
    await setOnboard(env, user, "tz" + s);
    await edit({ text: "🔎 Type your city, e.g. Tokyo or Berlin", reply_markup: { inline_keyboard: [[{ text: "↩️ Back", callback_data: `ob:tzback${s}` }]] } });
  } else if (step === "tzback") {
    await setOnboard(env, user, null);
    await edit(tzStep(user, solo));
  } else if (step === "tz") {
    if (!validTz(arg)) return "Unknown time zone.";
    await setOnboard(env, user, null);
    await setTimezone(env, user, arg);
    await edit(solo ? { text: tzDone(user) } : windowStep());
  } else if (step === "w") {
    const w = WINDOWS[Number(arg)];
    if (!w) return "";
    const [start, end] = w.split("-");
    await setWindow(env, user, start, end);
    await edit(await doneStep(env, user));
  }
  return "";
}

const tzDone = (user) => `🕐 Time zone set to <b>${esc(user.tz)}</b> (now ${fmtTime(new Date(), user.tz)}).\nReports for kickoffs ${user.window_start}–${user.window_end} your time arrive by ${user.window_end}.`;

// Plain text while a step is waiting for it.
async function onboardText(env, user, text) {
  const [step, flag] = user.onboard.split(":");
  const solo = flag === "s", s = solo ? ":s" : "";
  const term = text.slice(0, 60);
  const back = (cb) => [[{ text: "↩️ Back", callback_data: cb }]];
  if (step === "team") {
    const found = await searchTeams(term, 3);
    if (!found.length) {
      return send(env, user.chat_id, `Couldn't find a team called "${esc(term)}". Type another name.`, { reply_markup: { inline_keyboard: back(`ob:back${s}`) } });
    }
    const rows = found.map((t) => [{ text: `${t.name}${t.leagueName ? ` · ${t.leagueName}` : ""}`, callback_data: `ob:t:${t.id}${s}` }]);
    return send(env, user.chat_id, "Which one?", { reply_markup: { inline_keyboard: [...rows, ...back(`ob:back${s}`)] } });
  }
  if (step === "tz") {
    const tz = findTimezone(term);
    if (!tz) {
      return send(env, user.chat_id, `I don't know "${esc(term)}". Try a big city near you, or a zone like Europe/London.`, { reply_markup: { inline_keyboard: back(`ob:tzback${s}`) } });
    }
    await setOnboard(env, user, null);
    await setTimezone(env, user, tz);
    if (solo) return send(env, user.chat_id, tzDone(user));
    const v = windowStep();
    return send(env, user.chat_id, `🕐 Time zone: <b>${esc(tz)}</b> (now ${fmtTime(new Date(), tz)}).\n\n${v.text}`, { reply_markup: v.reply_markup });
  }
  await setOnboard(env, user, null);
}

// ------------------------------------------------- pictures (drawn by bot.py) ----
async function storedImages(env, pattern) {
  const { results } = await env.DB.prepare("SELECT key, id, title, pos, t, sig FROM images WHERE key LIKE ? ORDER BY pos")
    .bind(pattern).all();
  return results;
}

// Picture fingerprints: what /next and each table picture show, computed from live FotMob data.
// They must match next_sig/table_sig in bot.py; a picture is only sent while its fingerprint
// equals the live one, so a picture never shows outdated data.
const val = (v) => (v === null || v === undefined ? "" : String(v));

function nextSig(user, datas, now = Date.now()) {
  const items = new Map();
  for (const d of datas) {
    for (const fx of fixtures(d)) {
      const st = fx.status || {};
      if (st.finished || st.cancelled || !st.utcTime) continue;
      const ko = Date.parse(st.utcTime);
      if (now - 2 * 3600e3 <= ko && ko <= now + 7 * 86400e3) {
        items.set(String(fx.id), [ko, st.utcTime + (st.matchTimeTbd || st.matchDateTbd ? "?" : "")]);
      }
    }
  }
  const rows = [...items].sort((a, b) => a[1][0] - b[1][0] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)).slice(0, 14);
  const day = new Intl.DateTimeFormat("en-CA", { timeZone: user.tz }).format(new Date(now));
  return day + "|" + rows.map(([id, v]) => `${id}@${v[1]}`).join(",");
}

function leagueTables(d) {
  const out = [];
  for (const entry of d?.table || []) {
    const x = entry.data || {};
    const subs = x.table ? [[x.leagueName, x.table]] : (x.tables || []).map((t) => [`${x.leagueName} · ${t.leagueName}`, t.table]);
    subs.forEach(([name, table], i) => {
      const rows = table?.all || [];
      if (rows.length) out.push({ key: String(x.leagueId) + (subs.length > 1 ? `-${i}` : ""), name, rows, leagueId: x.leagueId });
    });
  }
  return out;
}

// The tables a club is in: its own first, then other competitions only while they're
// ongoing for it (a match still to play, or one in the last two weeks). As team_tables() in bot.py.
function teamTables(d, teamId, now = Date.now()) {
  const mine = leagueTables(d).filter((t) => t.rows.some((r) => r.id === teamId));
  const fx = fixtures(d);
  const ongoing = (id) => fx.some((f) => {
    const st = f.status || {};
    if (String(f.tournament?.leagueId) !== String(id) || st.cancelled) return false;
    return !st.finished || (st.utcTime && now - Date.parse(st.utcTime) < 14 * 86400e3);
  });
  return mine.filter((t, i) => i === 0 || ongoing(t.leagueId));
}

const tableSig = (key, rows) => key + "#3|" + rows.map((r) => `${val(r.id)}:${val(r.played)}:${val(r.pts)}`).join(",");

// The fingerprints the user's pictures should have now, or null if FotMob can't say.
async function expectedPictures(env, user, withTables) {
  const follows = await getFollows(env, user.chat_id);
  if (!follows.length) return null;
  const datas = await Promise.all(follows.map((f) => fotmobTeam(f.fotmob, withTables))).catch(() => null);
  if (!datas) return null;
  const out = { next: nextSig(user, datas), tables: null };
  if (withTables) {
    const found = follows.map((f, i) => teamTables(datas[i], f.fotmob));
    const done = new Set();
    out.tables = [];
    for (const t of [...found.filter((ts) => ts.length).map((ts) => ts[0]), ...found.flatMap((ts) => ts.slice(1))]) {
      if (done.has(t.key)) continue;
      done.add(t.key);
      out.tables.push({ key: t.key, sig: tableSig(t.key, t.rows) });
    }
  }
  return out;
}

function tablesMatch(user, pics, want) {
  return want.tables.length === pics.length &&
    want.tables.every((w, i) => pics[i].key === `table:${user.chat_id}:${w.key}` && pics[i].sig === w.sig);
}

// Start a drawing run for changed pictures (at most one every 5 minutes).
async function requestRedraw(env, now = Date.now()) {
  const last = await env.DB.prepare("SELECT t FROM state WHERE key = '_pictures'").first();
  if (last && now - last.t < 5 * 60e3) return false;
  await env.DB.prepare("INSERT OR REPLACE INTO state (key, value, t) VALUES ('_pictures', '{}', ?)").bind(now).run();
  await gh(env, `/actions/workflows/football-report.yml/dispatches`, {
    method: "POST", body: JSON.stringify({ ref: "main", inputs: { refresh: "true" } }),
  });
  return true;
}

const UPDATING = "🔄 The picture is being updated with the latest data: ask again in a minute or two.";

async function dropImages(env, chat) {
  // the user's teams, zone or window changed: back to text until the next drawing run
  await env.DB.prepare("DELETE FROM images WHERE key = ? OR key LIKE ?").bind(`next:${chat}`, `table:${chat}:%`).run();
}

const picUrl = (env, pic) => `${env.PUBLIC_URL}/img/${pic.id}.png?v=${pic.t}`;

async function sendPicture(env, chat, pic, caption, extra = {}) {
  const msg = await tg(env, "sendPhoto", { chat_id: chat, photo: picUrl(env, pic), caption, parse_mode: "HTML", ...extra });
  await remember(env, chat, msg.message_id);
  return msg;
}

// One message for all the user's tables: buttons switch between leagues.
async function showTable(env, user, index, messageId, subset) {
  const all = await storedImages(env, `table:${user.chat_id}:%`);
  // subset: indices of the pictures to offer (one team's tables); default all of them
  const shown = (subset && subset.length ? subset : all.map((_, j) => j)).filter((j) => all[j]);
  if (!shown.length) return null;
  const i = shown.includes(index) ? index : shown[0];
  const pics = all;
  const tag = subset && subset.length ? `:${subset.join(".")}` : "";
  const buttons = shown.length > 1
    ? { inline_keyboard: chunk(shown.map((j) => ({ text: (j === i ? "• " : "") + all[j].title, callback_data: `tbl:${j}${tag}` })), 2) }
    : undefined;
  const caption = `🏆 <b>${esc(pics[i].title)}</b>`;
  if (messageId) {
    return tg(env, "editMessageMedia", {
      chat_id: user.chat_id, message_id: messageId,
      media: { type: "photo", media: picUrl(env, pics[i]), caption, parse_mode: "HTML" }, reply_markup: buttons,
    }).catch((e) => { if (!/not modified/i.test(e.message)) throw e; });
  }
  return sendPicture(env, user.chat_id, pics[i], caption, buttons ? { reply_markup: buttons } : {});
}

function chunk(list, n) {
  const out = [];
  for (let i = 0; i < list.length; i += n) out.push(list.slice(i, i + n));
  return out;
}

// ------------------------------------------------------------ /settings ----
const WINDOWS = ["00:00-08:00", "01:00-08:00", "02:00-09:00", "05:00-11:00"];

async function settingsView(env, user) {
  const teams = await getFollows(env, user.chat_id);
  const text = [
    "⚙️ <b>Settings</b>",
    "",
    "<b>Your teams</b> (the first leads your digest and tables)",
    ...(teams.length ? teams.map((t, i) => `${i + 1}. ${esc(t.name)}`) : ["None yet: /follow Real Madrid"]),
    "",
    `🌅 <b>Morning window</b>: kickoffs ${user.window_start}–${user.window_end}, sent by ${user.window_end}`,
    `🕐 <b>Time zone</b>: ${esc(user.tz)} (change with <code>/timezone London</code>)`,
    "",
    "Add a team with <code>/follow Liverpool</code>.",
  ].join("\n");
  const rows = teams.map((t, i) => [
    ...(i ? [{ text: `⬆️ ${t.name}`, callback_data: `st:up:${t.fotmob}` }] : []),
    { text: `✖️ ${t.name}`, callback_data: `st:rm:${t.fotmob}` },
  ]);
  const current = `${user.window_start}-${user.window_end}`;
  rows.push(WINDOWS.map((w) => ({ text: (w === current ? "✓ " : "") + w.replace("-", "–"), callback_data: `st:win:${w.replace(/:/g, "")}` })).slice(0, 2));
  rows.push(WINDOWS.map((w) => ({ text: (w === current ? "✓ " : "") + w.replace("-", "–"), callback_data: `st:win:${w.replace(/:/g, "")}` })).slice(2));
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

async function cmdSettings(env, user) {
  const v = await settingsView(env, user);
  return send(env, user.chat_id, v.text, { reply_markup: v.reply_markup });
}

async function settingsAction(env, user, [what, arg, confirm], messageId) {
  const teams = await getFollows(env, user.chat_id);
  let note = "";
  if (what === "up" || what === "rm") {
    const i = teams.findIndex((t) => String(t.fotmob) === arg);
    if (i < 0) return "That team isn't in your list any more.";
    if (what === "up" && i > 0) {
      [teams[i - 1], teams[i]] = [teams[i], teams[i - 1]];
      await env.DB.batch(teams.map((t, j) => env.DB.prepare("UPDATE follows SET pos = ? WHERE chat_id = ? AND fotmob = ?").bind(j, user.chat_id, t.fotmob)));
      note = `${teams[i - 1].name} moved up`;
    }
    if (what === "rm") {
      if (confirm !== "yes") { // ask first: a stray tap shouldn't drop a team
        await tg(env, "editMessageReplyMarkup", {
          chat_id: user.chat_id, message_id: messageId,
          reply_markup: { inline_keyboard: [[
            { text: `Yes, stop following ${teams[i].name}`, callback_data: `st:rm:${arg}:yes` },
            { text: "Cancel", callback_data: "st:back" },
          ]] },
        });
        return "";
      }
      await env.DB.prepare("DELETE FROM follows WHERE chat_id = ? AND fotmob = ?").bind(user.chat_id, teams[i].fotmob).run();
      note = `Stopped following ${teams[i].name}`;
    }
    await dropImages(env, user.chat_id);
  } else if (what === "win") {
    const m = (arg || "").match(/^(\d{2})(\d{2})-(\d{2})(\d{2})$/);
    if (!m) return "";
    const start = `${m[1]}:${m[2]}`, end = `${m[3]}:${m[4]}`;
    await setWindow(env, user, start, end);
    note = `Morning window ${start}–${end}`;
  }
  const v = await settingsView(env, user);
  await tg(env, "editMessageText", { chat_id: user.chat_id, message_id: messageId, text: v.text, parse_mode: "HTML", reply_markup: v.reply_markup })
    .catch((e) => { if (!/not modified/i.test(e.message)) throw e; });
  return note;
}

// ---------------------------------------------------------------- /clear ----
// Telegram lets a bot delete messages in a private chat for 48 hours, its own and
// the user's; every message id is already recorded for the morning clean-up.
const CLEAR_CONFIRM = (cancel) => ({ inline_keyboard: [[
  { text: "🧹 Yes, clear chat", callback_data: "clr:yes" },
  { text: "Cancel", callback_data: cancel },
]] });

async function clearAction(env, user, arg, messageId) {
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
    .bind(user.chat_id, Date.now() - 47 * 3600e3).all();
  const ids = [...new Set([...results.map((r) => r.message_id), messageId])];
  let failed = 0;
  for (let i = 0; i < ids.length; i += 100) {
    try {
      await tg(env, "deleteMessages", { chat_id: user.chat_id, message_ids: ids.slice(i, i + 100) });
    } catch (e) {
      failed++;
      console.log("clear failed", user.chat_id, e.message);
    }
  }
  await env.DB.prepare("DELETE FROM messages WHERE chat_id = ?").bind(user.chat_id).run();
  return failed ? "Some messages couldn't be deleted (older than 48 hours?)" : `Cleared ${ids.length} messages`;
}

// Teams to answer about: the one named in the command, or all of the user's teams.
async function targetTeams(env, user, arg) {
  const mine = await getFollows(env, user.chat_id);
  if (!arg) {
    if (!mine.length) throw new Error("you don't follow a team yet: try /follow Real Madrid");
    return { mine, teams: mine };
  }
  const own = mine.find((t) => sameName(t.name, arg));
  if (own) return { mine, teams: [own] };
  const found = await searchTeam(arg);
  if (!found) throw new Error(`no team called "${arg}"`);
  return { mine, teams: [{ name: found.name, fotmob: Number(found.id) }] };
}

async function cmdNext(env, user, arg, all = false) {
  if (!arg && !all && (await askTeam(env, user, "next", "📅 Next match for which team?"))) return;
  let updating = false;
  if (!arg) {
    const pic = (await storedImages(env, `next:${user.chat_id}`))[0];
    const want = await expectedPictures(env, user, false);
    if (pic && (!want || pic.sig === want.next)) { // FotMob down: the picture is the best there is
      return sendPicture(env, user.chat_id, pic, "📅 <b>Coming up</b> · /next Arsenal for one team");
    }
    updating = await requestRedraw(env).catch(() => false) || Boolean(pic);
  }
  const { mine, teams } = await targetTeams(env, user, arg);
  const lines = [];
  for (const t of teams) {
    const fx = nextFixture(await fotmobTeam(t.fotmob));
    if (!fx) {
      lines.push(`<b>${esc(t.name)}</b>: no match scheduled`);
      continue;
    }
    const ko = new Date(fx.status.utcTime);
    const home = fx.home.id === t.fotmob;
    const inWindow = mine.some((x) => x.fotmob === t.fotmob) && kickoffInWindow(ko, user);
    lines.push(
      `📅 <b>${esc(t.name)}</b> v ${esc(fx.opponent.name)} (${home ? "H" : "A"})\n` +
        `${fmtDate(ko, user.tz)} · ${fx.status.started ? "🔴 playing now" : `in ${until(ko)}`}` +
        (fx.tournament?.name ? ` · ${esc(fx.tournament.name)}` : "") +
        (inWindow ? `\n🌅 Report and highlights by ${user.window_end}` : ""),
    );
  }
  await send(env, user.chat_id, lines.join("\n\n") + (updating ? `\n\n${UPDATING}` : ""));
}

async function cmdLast(env, user, arg, all = false) {
  if (!arg && !all && (await askTeam(env, user, "last", "🔙 Last result for which team?"))) return;
  const { mine, teams } = await targetTeams(env, user, arg);
  for (const t of teams) {
    const fx = lastFixture(await fotmobTeam(t.fotmob));
    if (!fx) {
      await send(env, user.chat_id, `<b>${esc(t.name)}</b>: no recent match`);
      continue;
    }
    const details = await fotmobMatch(fx.id).catch(() => null);
    const ko = new Date(fx.status.utcTime);
    const us = fx.home.id === t.fotmob ? fx.home.score : fx.away.score;
    const them = fx.home.id === t.fotmob ? fx.away.score : fx.home.score;
    const icon = us > them ? "✅" : us < them ? "❌" : "🟰";
    let text =
      `${icon} <b>${esc(fx.home.name)} ${fx.home.score}–${fx.away.score} ${esc(fx.away.name)}</b>\n` +
      `${esc(fx.tournament?.name || "")} · ${fmtDate(ko, user.tz)}`;
    const goals = details ? goalLines(details) : [];
    if (goals.length) text += "\n\n" + goals.join("\n");
    const followed = mine.some((x) => x.fotmob === t.fotmob);
    await send(env, user.chat_id, text, followed ? {
      reply_markup: { inline_keyboard: [[{ text: "📊 Full card + highlights", callback_data: `report:${fx.id}` }]] },
    } : {});
  }
}

const REPORT_RECENT = 7 * 86400e3; // /report offers the matches of the last week

async function cmdReport(env, user, arg, all = false) {
  const { teams } = await targetTeams(env, user, arg);
  const last = await Promise.all(teams.map((t) => fotmobTeam(t.fotmob).then(lastFixture).catch(() => null)));
  const seen = new Set();
  const matches = last.filter((fx) => fx && !seen.has(fx.id) && seen.add(fx.id))
    .sort((a, b) => Date.parse(b.status.utcTime) - Date.parse(a.status.utcTime));
  if (!matches.length) return send(env, user.chat_id, "No recent match to report.");
  const recent = matches.filter((fx) => Date.now() - Date.parse(fx.status.utcTime) < REPORT_RECENT);
  if (all && recent.length > 1) return reportMany(env, user, recent);
  if (recent.length > 1) { // several teams played this week: let them pick
    const rows = recent.map((fx) => [{ text: `${matchLabel(fx)} · ${fmtDay(new Date(fx.status.utcTime), user.tz)}`.slice(0, 60), callback_data: `pick:report:${fx.id}` }]);
    rows.push([{ text: `📦 All ${recent.length}`, callback_data: "pick:report:all" }]);
    return send(env, user.chat_id, "🎬 Full card + highlights for which match?", { reply_markup: { inline_keyboard: rows } });
  }
  return reportOne(env, user, (recent[0] || matches[0]));
}

async function reportOne(env, user, fx) {
  const r = await startReport(env, user, String(fx.id));
  await send(env, user.chat_id, r.ok ? `⏳ ${esc(r.note)}: ${esc(fx.home.name)} v ${esc(fx.away.name)}.` : esc(r.note));
}

async function reportMany(env, user, list) {
  const lines = [];
  for (const fx of list) {
    const r = await startReport(env, user, String(fx.id));
    lines.push(r.ok ? `⏳ ${esc(fx.home.name)} v ${esc(fx.away.name)}` : `⚠️ ${esc(fx.home.name)} v ${esc(fx.away.name)}: ${esc(r.note)}`);
    if (!r.ok) break; // out of today's requests
  }
  await send(env, user.chat_id, `Sending the cards + highlights (about 2 min each):\n${lines.join("\n")}`);
}

const matchLabel = (fx) => `${shortName(fx.home.name)} ${fx.home.score}–${fx.away.score} ${shortName(fx.away.name)}`;
const fmtDay = (d, tz) => new Intl.DateTimeFormat("en-GB", { timeZone: tz, weekday: "short", day: "numeric", month: "short" }).format(d);

// With more than one team followed and none named, ask which (or all) with buttons.
async function askTeam(env, user, cmd, question) {
  const mine = await getFollows(env, user.chat_id);
  if (mine.length < 2) return false;
  const buttons = mine.map((t) => ({ text: t.name, callback_data: `pick:${cmd}:${t.fotmob}` }));
  const rows = chunk(buttons, 2);
  if (cmd !== "table") rows.push([{ text: "📋 All teams", callback_data: `pick:${cmd}:all` }]); // a table is per team
  await send(env, user.chat_id, question, { reply_markup: { inline_keyboard: rows } });
  return true;
}

async function pickAction(env, user, [cmd, value]) {
  const run = { next: cmdNext, last: cmdLast, table: cmdTable }[cmd];
  if (cmd === "report") {
    if (value === "all") return cmdReport(env, user, "", true);
    const d = await fotmobMatch(value).catch(() => null);
    const t = d?.header?.teams || [];
    return reportOne(env, user, { id: value, home: { name: t[0]?.name || "?" }, away: { name: t[1]?.name || "?" } });
  }
  if (!run) return;
  if (value === "all") return run(env, user, "", true);
  const team = (await getFollows(env, user.chat_id)).find((t) => String(t.fotmob) === value);
  if (team) return run(env, user, team.name, true);
}

async function cmdTable(env, user, arg, all = false) {
  if (!arg && !all && (await askTeam(env, user, "table", "🏆 Table for which team?"))) return;
  let updating = false;
  if (!arg) {
    const pics = await storedImages(env, `table:${user.chat_id}:%`);
    const want = await expectedPictures(env, user, true);
    if (pics.length && (!want || tablesMatch(user, pics, want))) return showTable(env, user, 0);
    updating = await requestRedraw(env).catch(() => false) || pics.length > 0;
  }
  const { mine, teams } = await targetTeams(env, user, arg);
  const now = Date.now();
  const seen = new Set();
  const tables = []; // every table of the chosen team(s): own league, then ongoing competitions
  for (const t of teams) {
    const d = await fotmobTeam(t.fotmob, true);
    const list = teamTables(d, t.fotmob, now);
    if (!list.length) await send(env, user.chat_id, `<b>${esc(t.name)}</b>: no league table`);
    for (const x of list) if (!seen.has(x.key)) { seen.add(x.key); tables.push(x); }
  }
  if (arg && teams.length === 1 && mine.some((m) => m.fotmob === teams[0].fotmob) && tables.length) {
    // one of the user's own teams: its pictures, as long as they're current
    const pics = await storedImages(env, `table:${user.chat_id}:%`);
    const idx = tables.map((x) => pics.findIndex((p) => p.key === `table:${user.chat_id}:${x.key}`));
    if (idx.every((j, n) => j >= 0 && pics[j].sig === tableSig(tables[n].key, tables[n].rows))) {
      return showTable(env, user, idx[0], undefined, idx);
    }
    updating = await requestRedraw(env).catch(() => false) || pics.length > 0;
  }
  const ids = new Set(teams.map((x) => x.fotmob));
  for (const tbl of tables) {
    const rows = tbl.rows.map((r) => {
      const mark = ids.has(r.id) ? "▶" : " ";
      const gd = (r.goalConDiff > 0 ? "+" : "") + r.goalConDiff;
      return `${mark}${pad(r.idx, 2)} ${padEnd(shortName(r.name), 13)} ${pad(r.played, 2)} ${pad(gd, 3)} ${pad(r.pts, 3)}`;
    });
    const head = `  #  Team          P  GD Pts`;
    await send(env, user.chat_id, `🏆 <b>${esc(tbl.name)}</b>\n<pre>${esc([head, ...rows].join("\n"))}</pre>`);
  }
  if (updating) await send(env, user.chat_id, UPDATING);
}

async function cmdTeams(env, user) {
  const mine = await getFollows(env, user.chat_id);
  const lines = mine.map((t) => {
    return `• <b>${esc(t.name)}</b>`;
  });
  await send(env, user.chat_id,
    `<b>Your teams</b>\n${lines.join("\n") || "None yet: try /follow Real Madrid"}\n\n` +
      `🕐 ${esc(user.tz)} (now ${fmtTime(new Date(), user.tz)})\n` +
      `🌅 Matches kicking off ${user.window_start}–${user.window_end}, sent by ${user.window_end}`);
}

const HIGHLIGHTS = "🎬 Highlights: a video in the chat where one is available, otherwise a link to the official highlights on YouTube.";

// The one way to follow a team: limit and duplicate checks, then the insert.
async function teamLimit(env, user) {
  const lim = limits(env);
  if (isOwner(env, user.chat_id) || (await getFollows(env, user.chat_id)).length < lim.teams) return "";
  return `You can follow up to ${lim.teams} teams. /unfollow one first.`;
}

async function followTeam(env, user, found) {
  const limit = await teamLimit(env, user);
  if (limit) return { state: "limit", text: limit };
  const fotmob = Number(found.id);
  if ((await getFollows(env, user.chat_id)).some((t) => t.fotmob === fotmob)) {
    return { state: "dup", text: `Already following <b>${esc(found.name)}</b>.` };
  }
  const espn = await espnTeamId(found.name, found.leagueName).catch(() => null);
  // reuse a YouTube channel someone else already set for this team
  const other = await env.DB.prepare("SELECT youtube FROM follows WHERE fotmob = ? AND youtube != '[]' LIMIT 1").bind(fotmob).first();
  await env.DB.prepare("INSERT INTO follows (chat_id, fotmob, name, espn, youtube) VALUES (?, ?, ?, ?, ?)")
    .bind(user.chat_id, fotmob, found.name, espn, other?.youtube || "[]").run();
  await dropImages(env, user.chat_id);
  return { state: "ok", text: `✅ Now following <b>${esc(found.name)}</b>${found.leagueName ? ` (${esc(found.leagueName)})` : ""}.` };
}

async function cmdFollow(env, user, arg) {
  if (!arg) {
    const v = await teamStep(env, user, true);
    return send(env, user.chat_id, v.text, { reply_markup: v.reply_markup });
  }
  const limit = await teamLimit(env, user);
  if (limit) return send(env, user.chat_id, limit);
  const found = await searchTeam(arg);
  if (!found) return send(env, user.chat_id, `Couldn't find a team called "${esc(arg)}".`);
  const r = await followTeam(env, user, found);
  await send(env, user.chat_id, r.state === "ok" ? `${r.text}\n${HIGHLIGHTS}` : r.text);
}

async function cmdUnfollow(env, user, arg) {
  if (!arg) return send(env, user.chat_id, "Which team? e.g. <code>/unfollow Liverpool</code>");
  const team = (await getFollows(env, user.chat_id)).find((t) => sameName(t.name, arg));
  if (!team) return send(env, user.chat_id, `You don't follow "${esc(arg)}". /teams shows your teams.`);
  await env.DB.prepare("DELETE FROM follows WHERE chat_id = ? AND fotmob = ?").bind(user.chat_id, team.fotmob).run();
  await dropImages(env, user.chat_id);
  await send(env, user.chat_id, `Stopped following <b>${esc(team.name)}</b>.`);
}

async function cmdTimezone(env, user, arg) {
  if (!arg) {
    const v = tzStep(user);
    return send(env, user.chat_id, v.text, { reply_markup: v.reply_markup });
  }
  const tz = findTimezone(arg);
  if (!tz) return send(env, user.chat_id, `I don't know "${esc(arg)}". Try a big city near you, e.g. <code>/timezone London</code>.`);
  await setTimezone(env, user, tz);
  await send(env, user.chat_id, `🕐 Time zone set to <b>${esc(tz)}</b> (now ${fmtTime(new Date(), tz)}).\nReports for kickoffs ${user.window_start}–${user.window_end} your time arrive by ${user.window_end}.`);
}

async function setTimezone(env, user, tz) {
  await env.DB.prepare("UPDATE users SET tz = ? WHERE chat_id = ?").bind(tz, user.chat_id).run();
  user.tz = tz;
  await dropImages(env, user.chat_id);
}

async function setWindow(env, user, start, end) {
  await env.DB.prepare("UPDATE users SET window_start = ?, window_end = ? WHERE chat_id = ?").bind(start, end, user.chat_id).run();
  Object.assign(user, { window_start: start, window_end: end });
  await dropImages(env, user.chat_id);
}

async function cmdWindow(env, user, arg) {
  const m = arg.match(/^(\d{1,2})[:.]?(\d{2})\s*(?:-|–|to)\s*(\d{1,2})[:.]?(\d{2})$/i);
  if (!m) {
    return send(env, user.chat_id, `Your window: kickoffs <b>${user.window_start}–${user.window_end}</b>, sent by ${user.window_end}.\nChange it like <code>/window 01:00-08:00</code>.`);
  }
  const fmt = (h, mm) => `${String(h).padStart(2, "0")}:${mm}`;
  const start = fmt(Number(m[1]), m[2]), end = fmt(Number(m[3]), m[4]);
  if (Number(m[1]) > 23 || Number(m[3]) > 23 || Number(m[2]) > 59 || Number(m[4]) > 59 || toMin(end) - toMin(start) < 60) {
    return send(env, user.chat_id, "The window must be at least an hour within one day, e.g. <code>/window 01:00-08:00</code>.");
  }
  await setWindow(env, user, start, end);
  await send(env, user.chat_id, `🌅 You'll get matches kicking off <b>${start}–${end}</b> (${esc(user.tz)}), sent by ${end}.`);
}

async function cmdUsers(env) {
  const { results } = await env.DB.prepare("SELECT * FROM users WHERE status IN ('active', 'pending') ORDER BY created").all();
  const { results: follows } = await env.DB.prepare("SELECT chat_id, name FROM follows").all();
  const lim = limits(env);
  const lines = results.map((u) => {
    const teams = follows.filter((f) => f.chat_id === u.chat_id).map((f) => f.name).join(", ") || "no teams";
    const who = isOwner(env, u.chat_id) ? "you" : esc(u.name);
    return `• <b>${who}</b>${u.status === "pending" ? " ⏳ waiting" : ""}: ${esc(teams)} · ${esc(u.tz)}`;
  });
  const buttons = results.filter((u) => !isOwner(env, u.chat_id))
    .map((u) => [{ text: `🗑 Remove ${u.name}`.slice(0, 60), callback_data: `remove:${u.chat_id}` }]);
  await send(env, env.TELEGRAM_CHAT_ID, `<b>Users</b> (${results.length}/${lim.users})\n${lines.join("\n")}`,
    buttons.length ? { reply_markup: { inline_keyboard: buttons } } : {});
}

// --------------------------------------------------------------- reports ----
async function startReport(env, user, matchId) {
  if (!/^\d+$/.test(matchId || "")) throw new Error("bad match id");
  const lim = limits(env);
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: user.tz }).format(new Date());
  const used = user.reports_day === today ? user.reports_count : 0;
  if (!isOwner(env, user.chat_id) && used >= lim.reports) {
    return { ok: false, note: `You've used today's ${lim.reports} report request${lim.reports === 1 ? "" : "s"}. Try again tomorrow.` };
  }
  await gh(env, `/actions/workflows/football-report.yml/dispatches`, {
    method: "POST",
    body: JSON.stringify({ ref: "main", inputs: { match: String(matchId), chat: String(user.chat_id) } }),
  });
  await env.DB.prepare("UPDATE users SET reports_day = ?, reports_count = ? WHERE chat_id = ?").bind(today, used + 1, user.chat_id).run();
  user.reports_day = today;
  user.reports_count = used + 1;
  return { ok: true, note: "Sending the card + highlights (about 2 min)" };
}

// -------------------------------------------------------------- FotMob ----
// FotMob's data endpoints started refusing requests (HTTP 401) in December 2026; its
// pages carry the same data in their __NEXT_DATA__ script.
const BROWSER_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36";

async function fotmobPage(path) {
  const r = await fetch(`https://www.fotmob.com${path}`, { headers: { "user-agent": BROWSER_UA, accept: "text/html" } });
  if (!r.ok) throw new Error(`www.fotmob.com${path} returned ${r.status}`);
  return r.text();
}

// The JSON object or array after "key": (the first one at or after `from`), decoded on its own.
function jsonAt(text, key, from = 0) {
  const i = text.indexOf(`"${key}":`, from);
  if (i < 0) return undefined;
  const start = i + key.length + 3;
  if (text[start] !== "{" && text[start] !== "[") return undefined;
  const re = /[{}[\]"]/g; // jump between brackets and quotes instead of reading every character
  re.lastIndex = start;
  let depth = 0;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const ch = m[0];
    if (ch === '"') { // to the closing quote, skipping escaped ones
      let end = m.index;
      for (;;) {
        end = text.indexOf('"', end + 1);
        if (end < 0) return undefined;
        let slashes = 0;
        while (text[end - 1 - slashes] === "\\") slashes++;
        if (slashes % 2 === 0) break;
      }
      re.lastIndex = end + 1;
    } else if (ch === "{" || ch === "[") depth++;
    else if (--depth === 0) return JSON.parse(text.slice(start, m.index + 1));
  }
  return undefined;
}

// Match data: the API, or the header (teams, scores, goals, cards) cut out of the match page.
async function fotmobMatch(id) {
  return fetchJson(`${FOTMOB}/matchDetails?matchId=${encodeURIComponent(id)}`).catch(async (e) => {
    if (!/ 40[13]$/.test(e.message)) throw e;
    const page = await fotmobPage(`/match/${encodeURIComponent(id)}`);
    return { header: jsonAt(page, "header", page.indexOf('"pageProps":')) };
  });
}

async function fetchJson(url, init = {}) {
  const r = await fetch(url, { ...init, headers: { "user-agent": UA, accept: "application/json", ...(init.headers || {}) } });
  if (!r.ok) throw new Error(`${new URL(url).hostname} returned ${r.status}`);
  return r.json();
}

// Cached for a few minutes, so many people asking costs FotMob one request.
async function fotmobTeam(id, withTable = false) {
  const url = `${FOTMOB}/teams?id=${id}`;
  const cache = globalThis.caches?.default;
  const key = new Request(url + (withTable ? "&with=table" : ""));
  const hit = cache && (await cache.match(key));
  if (hit) return hit.json();
  const data = await fetchJson(url).catch(async (e) => {
    if (!/ 40[13]$/.test(e.message)) throw e;
    // the team page: only its fixtures (and tables for /table) are cut out and decoded,
    // since a Worker gets ~10 ms of CPU and the tables alone are ~270 KB
    const page = await fotmobPage(`/teams/${id}`);
    const start = page.indexOf(`"team-${id}":`);
    if (start < 0) throw new Error("FotMob team page without data");
    return { fixtures: { allFixtures: jsonAt(page, "allFixtures", start) || {} },
      table: withTable ? jsonAt(page, "table", start) || [] : [] };
  });
  if (cache) {
    await cache.put(key, new Response(JSON.stringify(data), { headers: { "content-type": "application/json", "cache-control": "max-age=300" } }));
  }
  return data;
}

async function searchTeam(term) {
  const groups = await fetchJson(`${FOTMOB}/search/suggest?term=${encodeURIComponent(term)}`);
  const teams = groups.flatMap((g) => g.suggestions || []).filter((s) => s.type === "team");
  // the best match FotMob gives, preferring men's senior teams
  const plain = teams.filter((s) => !/\((W)\)|U\d\d|\bII\b|\bB$/.test(s.name));
  return plain[0] || teams[0] || null;
}

// Up to n different teams for a typed name, men's senior teams first.
async function searchTeams(term, n = 3) {
  const groups = await fetchJson(`${FOTMOB}/search/suggest?term=${encodeURIComponent(term)}`);
  const teams = groups.flatMap((g) => g.suggestions || []).filter((s) => s.type === "team")
    .filter((s, i, all) => all.findIndex((x) => x.id === s.id) === i);
  const plain = teams.filter((s) => !/\((W)\)|U\d\d|\bII\b|\bB$/.test(s.name));
  return [...plain, ...teams.filter((s) => !plain.includes(s))].slice(0, n);
}

function fixtures(d) {
  return d?.fixtures?.allFixtures?.fixtures || [];
}

function nextFixture(d) {
  const now = Date.now();
  return fixtures(d).find((f) => !f.status.finished && !f.status.cancelled && new Date(f.status.utcTime) > now - 3 * 3600e3) || null;
}

function lastFixture(d) {
  const done = fixtures(d).filter((f) => f.status.finished);
  return done[done.length - 1] || null;
}

function goalLines(details) {
  const ev = details?.header?.events || {};
  const lines = [];
  for (const key of ["homeTeamGoals", "awayTeamGoals"]) {
    for (const goals of Object.values(ev[key] || {})) {
      for (const g of goals) {
        if (g.isPenaltyShootoutEvent) continue;
        const min = g.overloadTime ? `${g.time}+${g.overloadTime}'` : `${g.time}'`;
        const tag = g.ownGoal ? " (OG)" : g.suffix ? ` (${g.suffix})` : "";
        lines.push({ t: g.time * 100 + (g.overloadTime || 0), s: `⚽ ${min} ${esc(g.fullName || g.nameStr)}${esc(tag)}` });
      }
    }
  }
  const reds = [...Object.values(ev.homeTeamRedCards || {}), ...Object.values(ev.awayTeamRedCards || {})].flat();
  for (const r of reds) lines.push({ t: r.time * 100, s: `🟥 ${r.time}' ${esc(r.fullName || r.nameStr)}` });
  return lines.sort((a, b) => a.t - b.t).map((l) => l.s);
}

function leagueTable(d, teamId) {
  for (const entry of d?.table || []) {
    const data = entry.data || {};
    const tables = data.table ? [{ name: data.leagueName, table: data.table }] : (data.tables || []).map((x) => ({ name: `${data.leagueName} · ${x.leagueName}`, table: x.table }));
    for (const t of tables) {
      const rows = t.table?.all || [];
      if (rows.some((r) => r.id === teamId)) return { league: t.name || data.leagueName, rows };
    }
  }
  return null;
}

// ---------------------------------------------------------------- ESPN ----
// Telegram's command menu, updated once after a deploy that changes it.
const COMMANDS_VERSION = "3";
async function updateCommands(env) {
  const row = await env.DB.prepare("SELECT value FROM state WHERE key = '_commands'").first();
  if (row?.value === JSON.stringify(COMMANDS_VERSION)) return;
  const asList = (cmds) => cmds.map(([command, description]) => ({ command, description }));
  await tg(env, "setMyCommands", { commands: asList(COMMANDS) });
  await tg(env, "setMyCommands", { commands: asList(OWNER_COMMANDS), scope: { type: "chat", chat_id: Number(env.TELEGRAM_CHAT_ID) } });
  // a far-future time keeps the row out of the weekly state clean-up
  await env.DB.prepare("INSERT OR REPLACE INTO state (key, value, t) VALUES ('_commands', ?, ?)")
    .bind(JSON.stringify(COMMANDS_VERSION), Date.now() + 3650 * 86400e3).run();
}

// Follows saved without an ESPN id (an older lookup failed): try a few each hour.
async function fillEspnIds(env, max = 5) {
  const { results } = await env.DB.prepare("SELECT DISTINCT fotmob, name FROM follows WHERE espn IS NULL LIMIT ?").bind(max).all();
  for (const f of results) {
    try {
      const team = await searchTeam(f.name);
      const espn = await espnTeamId(f.name, Number(team?.id) === f.fotmob ? team.leagueName : null);
      if (espn != null) await env.DB.prepare("UPDATE follows SET espn = ? WHERE fotmob = ? AND espn IS NULL").bind(espn, f.fotmob).run();
    } catch (e) {
      console.log("ESPN id for", f.name, "failed:", e.message);
    }
  }
}

// ESPN's team search, ranked so the club in the same league wins (FotMob "LaLiga"
// is ESPN "LALIGA", "Bundesliga" is "German Bundesliga"). No league match and no
// exact name: no ESPN id, rather than another club's (Inter Miami for Inter).
const ESPN_SEARCH = ["https://site.api.espn.com/apis/search/v2", "https://site.web.api.espn.com/apis/search/v2"];

async function espnSearch(query) {
  let last;
  for (const base of ESPN_SEARCH) {
    try {
      const j = await fetchJson(`${base}?query=${encodeURIComponent(query)}&limit=10&type=team`);
      return (j.results || []).flatMap((r) => r.contents || []).filter((c) => c.type === "team" && c.sport === "soccer");
    } catch (e) {
      last = e;
    }
  }
  throw last;
}

function words(s) {
  return String(s).normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 4);
}

function espnScore(c, name, leagueName) {
  const a = norm(c.displayName), b = norm(name);
  const exact = a === b;
  const named = exact || a.includes(b) || b.includes(a) ||
    words(c.displayName).some((x) => words(name).some((y) => x.startsWith(y) || y.startsWith(x)));
  const la = norm(c.subtitle || ""), lb = norm(leagueName || "");
  const league = lb && la === lb ? 2 : lb && la && (la.endsWith(lb) || lb.endsWith(la)) ? 1 : 0;
  if (!named || (!league && !exact)) return 0;
  return league * 4 + (exact ? 2 : 1);
}

async function espnTeamId(name, leagueName) {
  const queries = [name, words(name)[0]].filter((q, i, all) => q && all.indexOf(q) === i);
  for (const q of queries) { // "Bayern München" finds only the reserves; "bayern" finds the club
    const teams = await espnSearch(q);
    let best = null, top = 0;
    for (const c of teams) {
      const score = espnScore(c, name, leagueName);
      if (score > top) [best, top] = [c, score];
    }
    const id = best?.uid?.match(/~t:(\d+)/)?.[1];
    if (id) return Number(id);
  }
  return null;
}

// -------------------------------------------------------------- GitHub ----
async function gh(env, path, init = {}) {
  const r = await fetch(`https://api.github.com/repos/${env.GITHUB_REPO}${path}`, {
    ...init,
    headers: {
      authorization: `Bearer ${env.GITHUB_TOKEN}`,
      accept: "application/vnd.github+json",
      "user-agent": UA,
      "x-github-api-version": "2022-11-28",
      ...(init.headers || {}),
    },
  });
  if (!r.ok) throw new Error(`GitHub ${init.method || "GET"} ${path.split("?")[0]} returned ${r.status}`);
  return r.status === 204 ? null : r.json();
}

// ------------------------------------------------------------- helpers ----
function esc(s) {
  return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function norm(s) {
  return String(s).normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]/g, "");
}

function sameName(a, b) {
  const x = norm(a), y = norm(b);
  return x === y || (y.length >= 4 && x.includes(y));
}

const TZ_ALIASES = { uk: "Europe/London", england: "Europe/London", sg: "Asia/Singapore", kl: "Asia/Kuala_Lumpur", nyc: "America/New_York", la: "America/Los_Angeles", sydney: "Australia/Sydney" };

function validTz(tz) {
  try {
    new Intl.DateTimeFormat("en", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

function findTimezone(arg) {
  const a = arg.trim();
  if (TZ_ALIASES[norm(a)]) return TZ_ALIASES[norm(a)];
  if (a.includes("/") && validTz(a)) return new Intl.DateTimeFormat("en", { timeZone: a }).resolvedOptions().timeZone;
  const want = norm(a);
  const all = Intl.supportedValuesOf ? Intl.supportedValuesOf("timeZone") : [];
  return all.find((z) => norm(z.split("/").pop()) === want) || all.find((z) => norm(z) === want) || null;
}

// Same rules as short_team() in bot.py, plus a few names too long for the table.
// (settings.json short_names apply to the morning reports only.)
const SHORT_NAMES = {
  "Manchester United": "Man Utd", "Manchester City": "Man City", "Paris Saint-Germain": "PSG",
  "Bayern München": "Bayern", "Tottenham Hotspur": "Spurs", "Borussia Dortmund": "Dortmund",
  "Wolverhampton Wanderers": "Wolves", "Brighton & Hove Albion": "Brighton",
  "Atletico Madrid": "Atlético", "Atlético Madrid": "Atlético", "Internazionale": "Inter",
  "Deportivo A Coruña": "Dépor", "Racing Santander": "Racing", "Rayo Vallecano": "Rayo",
  "Crystal Palace": "C. Palace", "Nottingham Forest": "Nottm Forest",
};

function shortName(s) {
  let n = SHORT_NAMES[s];
  if (!n) {
    let words = String(s).split(/\s+/);
    if (words.length > 1 && words[0] === "Deportivo" && words[1].length > 3) words = words.slice(1);
    const kept = words.filter((w) => !["FC", "CF", "AFC", "SC", "SSC", "AC", "SD", "UD", "CD", "RCD", "KV"].includes(w));
    n = (kept.length ? kept : words).join(" ");
  }
  return n.length > 13 ? n.slice(0, 12).trimEnd() + "." : n;
}

const pad = (v, n) => String(v).padStart(n);
const padEnd = (v, n) => String(v).padEnd(n);
const toMin = (s) => Number(s.split(":")[0]) * 60 + Number(s.split(":")[1]);

function fmtDate(d, tz) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-GB", {
    timeZone: tz, weekday: "short", day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit", hour12: false,
  }).formatToParts(d).map((x) => [x.type, x.value]));
  return `${p.weekday} ${p.day} ${p.month}, ${p.hour}:${p.minute}`;
}

function fmtTime(d, tz) {
  return new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "2-digit", minute: "2-digit", hour12: false }).format(d);
}

function localMinutes(d, tz) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "2-digit", minute: "2-digit", hour12: false })
    .formatToParts(d).map((x) => [x.type, x.value]));
  return (Number(p.hour) % 24) * 60 + Number(p.minute);
}

function kickoffInWindow(d, u) {
  const m = localMinutes(d, u.tz);
  return m >= toMin(u.window_start) && m < toMin(u.window_end);
}

function startOfDay(ms, tz) {
  const d = new Date(ms);
  return ms - localMinutes(d, tz) * 60e3 - d.getUTCSeconds() * 1e3 - d.getUTCMilliseconds();
}

function until(d) {
  const mins = Math.max(0, Math.round((d - Date.now()) / 60e3));
  const days = Math.floor(mins / 1440), hrs = Math.floor((mins % 1440) / 60);
  return days ? `${days}d ${hrs}h` : hrs ? `${hrs}h ${mins % 60}m` : `${mins}m`;
}

// exported for the local test
export const _test = { teamTables, nextSig, tableSig, leagueTables, expectedPictures, fotmobTeam, fotmobMatch, jsonAt, cmdNext, cmdLast, cmdTable, cmdReport, pickAction, clearOld, maybeStartRun, maybeRefreshImages, espnTeamId, searchTeam, fillEspnIds, cmdReport, matchKey, findTimezone, shortName, startOfDay, SCHEMA };
