// The D1 database: schema and migrations, users and the teams they follow.

export const SCHEMA = [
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
export const MIGRATIONS = [
  "ALTER TABLE follows ADD COLUMN pos INTEGER",
  "ALTER TABLE images ADD COLUMN sig TEXT",
  "ALTER TABLE users ADD COLUMN onboard TEXT", // step waiting for typed text: team / tz (":s" = a single choice, not the full set-up)
];

let schemaReady = false;

export async function ensureSchema(env) {
  if (schemaReady) return;
  await env.DB.batch(SCHEMA.map((s) => env.DB.prepare(s)));
  for (const sql of MIGRATIONS) {
    await env.DB.prepare(sql).run().catch((e) => {
      if (!/duplicate column/i.test(String(e.message || e))) throw e;
    });
  }
  schemaReady = true;
}

export const num = (v, d) => (Number.isFinite(Number(v)) && v !== "" && v != null ? Number(v) : d);

export const limits = (env) => ({
  users: num(env.MAX_USERS, 10),
  teams: num(env.MAX_TEAMS, 5),
  reports: num(env.MAX_REPORTS, 5),
});

export const isOwner = (env, chat) => String(chat) === String(env.TELEGRAM_CHAT_ID);

export const getUser = (env, chat) => env.DB.prepare("SELECT * FROM users WHERE chat_id = ?").bind(String(chat)).first();

export async function getFollows(env, chat) {
  const { results } = await env.DB.prepare("SELECT * FROM follows WHERE chat_id = ? ORDER BY COALESCE(pos, rowid), rowid").bind(String(chat)).all();
  return results.map((r) => ({ name: r.name, fotmob: r.fotmob, espn: r.espn ?? null, youtube: JSON.parse(r.youtube || "[]") }));
}

export async function countUsers(env) {
  const r = await env.DB.prepare("SELECT COUNT(*) AS n FROM users WHERE status IN ('active', 'pending')").first();
  return r.n;
}

// The owner is always in (default settings; teams are added with /follow).
export async function ensureOwner(env) {
  await env.DB.prepare("INSERT OR IGNORE INTO users (chat_id, name, status, created) VALUES (?, 'owner', 'active', ?)")
    .bind(String(env.TELEGRAM_CHAT_ID), Date.now()).run();
}

export async function apiUsers(env) {
  await ensureOwner(env);
  const { results: users } = await env.DB.prepare("SELECT * FROM users WHERE status = 'active'").all();
  const { results: follows } = await env.DB.prepare("SELECT * FROM follows ORDER BY COALESCE(pos, rowid), rowid").all();
  return users.map((u) => ({
    chat_id: u.chat_id, name: u.name, tz: u.tz, window_start: u.window_start, window_end: u.window_end,
    teams: follows.filter((f) => f.chat_id === u.chat_id)
      .map((f) => ({ name: f.name, fotmob: f.fotmob, espn: f.espn ?? null, youtube: JSON.parse(f.youtube || "[]") })),
  }));
}
