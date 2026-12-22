// The D1 database: schema and migrations, users and the teams they follow.

import type { ChatId, Env, Follow, FollowRow, User } from "./types.ts";
import { errorText } from "./util.ts";

// The per-team match stats kept: a column each in team_matches, and what bot.py may send.
// A column list, not free text, so nothing from outside ever reaches the SQL.
export const STATS = ["xg", "xg_open_play", "xg_set_play", "xg_non_penalty", "possession", "shots", "shots_on_target",
  "big_chances", "big_chances_missed", "touches_box", "passes", "pass_accuracy", "corners", "fouls", "offsides", "saves",
  "yellows", "reds", "tackles", "interceptions", "duels_won"] as const;
export type Stat = (typeof STATS)[number];

export const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS users (chat_id TEXT PRIMARY KEY, name TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'pending', tz TEXT NOT NULL DEFAULT 'Asia/Singapore', window_start TEXT NOT NULL DEFAULT '01:00', window_end TEXT NOT NULL DEFAULT '08:00', clear_days INTEGER NOT NULL DEFAULT 1, reports_day TEXT NOT NULL DEFAULT '', reports_count INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS follows (chat_id TEXT NOT NULL, fotmob INTEGER NOT NULL, name TEXT NOT NULL, espn INTEGER, youtube TEXT NOT NULL DEFAULT '[]', PRIMARY KEY (chat_id, fotmob))`,
  `CREATE TABLE IF NOT EXISTS messages (chat_id TEXT NOT NULL, message_id INTEGER NOT NULL, t INTEGER NOT NULL, PRIMARY KEY (chat_id, message_id))`,
  // per match: what each chat was sent and reusable Telegram file ids (written by bot.py)
  `CREATE TABLE IF NOT EXISTS state (key TEXT PRIMARY KEY, value TEXT NOT NULL, t INTEGER NOT NULL)`,
  // official YouTube channels found by bot.py, per club ("team:<team id>") and league ("league:<league id>")
  `CREATE TABLE IF NOT EXISTS channels (key TEXT PRIMARY KEY, ids TEXT NOT NULL, t INTEGER NOT NULL)`,
  // /next and /table pictures drawn by bot.py ("next:<chat>", "table:<chat>:<league>"), served at /img/<id>.png
  `CREATE TABLE IF NOT EXISTS images (key TEXT PRIMARY KEY, id TEXT NOT NULL, title TEXT NOT NULL DEFAULT '', pos INTEGER NOT NULL DEFAULT 0, png BLOB NOT NULL, t INTEGER NOT NULL)`,
];

// Every change to the database is a numbered migration, run once and in order, and recorded
// in schema_migrations. Never change one that's been deployed: add the next number.
// Write each so that running it twice is harmless: two Workers starting at once may both
// try, and "already exists" / "duplicate column" errors are taken to mean it's been done.
// Databases from before this table were made by 1-4 already; they're simply recorded.
export const MIGRATIONS: { id: number; name: string; sql: string[] }[] = [
  { id: 1, name: "tables", sql: SCHEMA },
  { id: 2, name: "follows.pos", sql: ["ALTER TABLE follows ADD COLUMN pos INTEGER"] },
  { id: 3, name: "images.sig", sql: ["ALTER TABLE images ADD COLUMN sig TEXT"] },
  // step waiting for typed text: team / tz (":s" = a single choice, not the full set-up)
  { id: 4, name: "users.onboard", sql: ["ALTER TABLE users ADD COLUMN onboard TEXT"] },
  // what each chat was sent, one row per (match, chat, kind, item) so nothing is sent twice
  // (deliveries.ts), filled from the per-match state bot.py kept until now
  {
    id: 5, name: "deliveries", sql: [
      `CREATE TABLE IF NOT EXISTS deliveries (match_key TEXT NOT NULL, chat_id TEXT NOT NULL, kind TEXT NOT NULL, item TEXT NOT NULL DEFAULT '', status TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, error TEXT, kickoff INTEGER NOT NULL, t INTEGER NOT NULL, PRIMARY KEY (match_key, chat_id, kind, item))`,
      "CREATE INDEX IF NOT EXISTS deliveries_kickoff ON deliveries (kickoff)",
      ...["report", "link"].map((kind) => `INSERT OR IGNORE INTO deliveries (match_key, chat_id, kind, item, status, attempts, kickoff, t)
        SELECT s.key, c.key, '${kind}', '', 'sent', 1, s.t, s.t FROM state s, json_each(s.value, '$.chats') c
        WHERE s.key NOT LIKE '\\_%' ESCAPE '\\' AND json_valid(s.value) AND json_extract(c.value, '$.${kind}') = 1`),
      `INSERT OR IGNORE INTO deliveries (match_key, chat_id, kind, item, status, attempts, kickoff, t)
        SELECT s.key, c.key, 'video', v.value, 'sent', 1, s.t, s.t FROM state s, json_each(s.value, '$.chats') c, json_each(c.value, '$.videos') v
        WHERE s.key NOT LIKE '\\_%' ESCAPE '\\' AND json_valid(s.value)`,
    ],
  },
  // the admin page: daily usage counters, sign-in links and sessions; per-chat message
  // counts for the rate limit; when each user last sent something
  {
    id: 6, name: "admin", sql: [
      "CREATE TABLE IF NOT EXISTS usage (day TEXT NOT NULL, key TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, key))",
      "CREATE TABLE IF NOT EXISTS admin_sessions (id TEXT PRIMARY KEY, kind TEXT NOT NULL, expires INTEGER NOT NULL)",
      "CREATE TABLE IF NOT EXISTS rate (chat_id TEXT PRIMARY KEY, minute INTEGER NOT NULL, n INTEGER NOT NULL)",
      "ALTER TABLE users ADD COLUMN last_seen INTEGER",
    ],
  },
  // where each person came from: the tag in their invite link (t.me/<bot>?start=github), if any
  { id: 7, name: "users.source", sql: ["ALTER TABLE users ADD COLUMN source TEXT"] },
  // the time window is optional: off (every match as soon as it's over) unless someone turns it on
  { id: 8, name: "users.window_on", sql: ["ALTER TABLE users ADD COLUMN window_on INTEGER NOT NULL DEFAULT 0"] },
  // every finished match a run builds, kept for /ask and /mcp (history.ts): one row a match,
  // and one per team with the stats as columns, so "xG by month" is a plain query
  {
    id: 9, name: "match history", sql: [
      "CREATE TABLE IF NOT EXISTS matches (match_id TEXT PRIMARY KEY, kickoff INTEGER NOT NULL, finished_at INTEGER, league_id INTEGER, league TEXT NOT NULL, round TEXT NOT NULL DEFAULT '', status TEXT NOT NULL, home_id INTEGER NOT NULL, home TEXT NOT NULL, away_id INTEGER NOT NULL, away TEXT NOT NULL, home_score INTEGER NOT NULL, away_score INTEGER NOT NULL, home_pens INTEGER, away_pens INTEGER, motm TEXT, goals TEXT NOT NULL DEFAULT '[]', t INTEGER NOT NULL)",
      "CREATE INDEX IF NOT EXISTS matches_kickoff ON matches (kickoff)",
      `CREATE TABLE IF NOT EXISTS team_matches (team_id INTEGER NOT NULL, match_id TEXT NOT NULL REFERENCES matches (match_id), kickoff INTEGER NOT NULL, team TEXT NOT NULL, opponent_id INTEGER NOT NULL, opponent TEXT NOT NULL, home INTEGER NOT NULL, goals_for INTEGER NOT NULL, goals_against INTEGER NOT NULL, ${STATS.map((s) => `${s} REAL`).join(", ")}, PRIMARY KEY (team_id, match_id))`,
      "CREATE INDEX IF NOT EXISTS team_matches_kickoff ON team_matches (team_id, kickoff)",
    ],
  },
  // for the hourly check: each followed team's fixtures around now, so it needn't load every
  // team's page every hour (runs.ts)
  { id: 10, name: "team fixtures", sql: ["CREATE TABLE IF NOT EXISTS team_fixtures (team_id INTEGER PRIMARY KEY, fixtures TEXT NOT NULL, t INTEGER NOT NULL)"] },
  // for the status page: when each message first arrived (t moves when /report sends it again)
  // and what each match analysis took. And /ask questions a day
  {
    id: 11, name: "reliability", sql: [
      "ALTER TABLE deliveries ADD COLUMN first_sent INTEGER",
      "UPDATE deliveries SET first_sent = t WHERE status = 'sent' AND attempts <= 1 AND first_sent IS NULL",
      "CREATE TABLE IF NOT EXISTS analyses (match_key TEXT NOT NULL, focus TEXT NOT NULL, model TEXT NOT NULL, seconds REAL, input_tokens INTEGER NOT NULL DEFAULT 0, cached_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0, cost_usd REAL, tool_calls INTEGER NOT NULL DEFAULT 0, unsupported_first INTEGER NOT NULL DEFAULT 0, revised INTEGER NOT NULL DEFAULT 0, dropped INTEGER NOT NULL DEFAULT 0, t INTEGER NOT NULL, PRIMARY KEY (match_key, focus))",
      "CREATE INDEX IF NOT EXISTS analyses_t ON analyses (t)",
      "ALTER TABLE users ADD COLUMN asks_day TEXT NOT NULL DEFAULT ''",
      "ALTER TABLE users ADD COLUMN asks_count INTEGER NOT NULL DEFAULT 0",
    ],
  },
];

const DONE_ALREADY = /duplicate column|already exists/i;
const migrated = new WeakSet<D1Database>(); // databases this Worker instance has brought up to date

export async function ensureSchema(env: Env) {
  if (migrated.has(env.DB)) return;
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS schema_migrations (id INTEGER PRIMARY KEY, name TEXT NOT NULL, t INTEGER NOT NULL)").run();
  const { results } = await env.DB.prepare("SELECT id FROM schema_migrations").all<{ id: number }>();
  const done = new Set(results.map((r) => r.id));
  for (const m of MIGRATIONS) {
    if (done.has(m.id)) continue;
    for (const sql of m.sql) {
      await env.DB.prepare(sql).run().catch((e) => {
        if (!DONE_ALREADY.test(String(errorText(e)))) throw new Error(`migration ${m.id} (${m.name}) failed: ${errorText(e)}`);
      });
    }
    await env.DB.prepare("INSERT OR IGNORE INTO schema_migrations (id, name, t) VALUES (?, ?, ?)").bind(m.id, m.name, Date.now()).run();
    console.log(`database: migration ${m.id} (${m.name}) applied`);
  }
  migrated.add(env.DB);
}

export const num = (v: unknown, d: number) => (Number.isFinite(Number(v)) && v !== "" && v != null ? Number(v) : d);

export const limits = (env: Env) => ({
  users: num(env.MAX_USERS, 10),
  teams: num(env.MAX_TEAMS, 5),
  reports: num(env.MAX_REPORTS, 5),
  asks: num(env.MAX_ASKS, 10), // /ask questions per person per day
  signupsPerDay: num(env.MAX_SIGNUPS_DAY, 5), // open sign-up: more than this a day wait for the owner
  perMinute: num(env.MAX_PER_MINUTE, 20),     // messages and button presses per person per minute
});

export const isOwner = (env: Env, chat: ChatId) => String(chat) === String(env.TELEGRAM_CHAT_ID);

export const getUser = (env: Env, chat: ChatId) => env.DB.prepare("SELECT * FROM users WHERE chat_id = ?").bind(String(chat)).first<User>();

export async function getFollows(env: Env, chat: ChatId): Promise<Follow[]> {
  const { results } = await env.DB.prepare("SELECT * FROM follows WHERE chat_id = ? ORDER BY COALESCE(pos, rowid), rowid").bind(String(chat)).all<FollowRow>();
  return results.map((r) => ({ name: r.name, teamId: r.fotmob, backupTeamId: r.espn ?? null, youtube: JSON.parse(r.youtube || "[]") }));
}

export async function countUsers(env: Env) {
  const r = await env.DB.prepare("SELECT COUNT(*) AS n FROM users WHERE status IN ('active', 'pending')").first<number>("n");
  return r ?? 0;
}

// The owner is always in (default settings; teams are added with /follow).
export async function ensureOwner(env: Env) {
  await env.DB.prepare("INSERT OR IGNORE INTO users (chat_id, name, status, created) VALUES (?, 'owner', 'active', ?)")
    .bind(String(env.TELEGRAM_CHAT_ID), Date.now()).run();
}

export async function apiUsers(env: Env) {
  await ensureOwner(env);
  const { results: users } = await env.DB.prepare("SELECT * FROM users WHERE status = 'active'").all<User>();
  const { results: follows } = await env.DB.prepare("SELECT * FROM follows ORDER BY COALESCE(pos, rowid), rowid").all<FollowRow>();
  return users.map((u) => ({
    chat_id: u.chat_id, name: u.name, tz: u.tz, window_start: u.window_start, window_end: u.window_end, window_on: Boolean(u.window_on),
    teams: follows.filter((f) => f.chat_id === u.chat_id)
      .map((f) => ({ name: f.name, team_id: f.fotmob, backup_team_id: f.espn ?? null, youtube: JSON.parse(f.youtube || "[]") })),
  }));
}
