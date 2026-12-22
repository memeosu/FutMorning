import assert from "node:assert/strict";
import { test } from "node:test";
import { _test } from "../src/index.ts";
import { legacySchema, makeEnv } from "./helpers.js";

const { MIGRATIONS, SCHEMA, ensureSchema } = _test;
const recorded = async (env) => (await env.DB.prepare("SELECT id FROM schema_migrations ORDER BY id").all()).results.map((r) => r.id);
const ALL = MIGRATIONS.map((m) => m.id);

test("migrations are numbered 1, 2, 3... with nothing skipped", () => {
  assert.deepEqual(ALL, ALL.map((_, i) => i + 1));
});

test("a new database gets every table and column", async () => {
  const env = makeEnv();
  await ensureSchema(env);
  assert.deepEqual(env.DB.tables(), ["admin_sessions", "analyses", "channels", "deliveries", "follows", "images", "matches", "messages", "rate", "schema_migrations", "state",
    "team_fixtures", "team_matches", "usage", "users"]);
  assert.ok(env.DB.columns("follows").includes("pos"));
  assert.ok(env.DB.columns("images").includes("sig"));
  assert.ok(env.DB.columns("users").includes("onboard"));
  assert.deepEqual(await recorded(env), ALL);
});

test("a database from before schema_migrations is adopted as it is", async () => {
  const env = makeEnv();
  await legacySchema(env, SCHEMA);
  await env.DB.prepare("INSERT INTO users (chat_id, name, status, created) VALUES ('7', 'Sam', 'active', 0)").run();
  await ensureSchema(env);
  assert.deepEqual(await recorded(env), ALL);
  assert.equal((await env.DB.prepare("SELECT name FROM users WHERE chat_id = '7'").first()).name, "Sam");
  // the time window is off for people who had one: every match from now on
  assert.equal((await env.DB.prepare("SELECT window_on FROM users WHERE chat_id = '7'").first()).window_on, 0);
});

test("what bot.py kept per match is copied into the deliveries ledger", async () => {
  const env = makeEnv();
  await legacySchema(env, SCHEMA);
  const st = { kickoff: "2026-11-29T20:00:00+00:00", files: {}, chats: { 7: { report: true, link: true }, 8: { report: true, videos: ["https://v/1"] }, 9: {} } };
  await env.DB.prepare("INSERT INTO state (key, value, t) VALUES (?, ?, ?)").bind("20261129T2000-4002", JSON.stringify(st), Date.parse(st.kickoff)).run();
  await env.DB.prepare("INSERT INTO state (key, value, t) VALUES ('_pictures', '{}', 1)").run();
  await ensureSchema(env);
  const rows = (await env.DB.prepare("SELECT chat_id, kind, item, status, kickoff FROM deliveries ORDER BY chat_id, kind").all()).results.map((r) => ({ ...r }));
  const ko = Date.parse(st.kickoff);
  assert.deepEqual(rows, [
    { chat_id: "7", kind: "link", item: "", status: "sent", kickoff: ko },
    { chat_id: "7", kind: "report", item: "", status: "sent", kickoff: ko },
    { chat_id: "8", kind: "report", item: "", status: "sent", kickoff: ko },
    { chat_id: "8", kind: "video", item: "https://v/1", status: "sent", kickoff: ko },
  ]);
});

// The same database seen by another Worker instance, which hasn't checked it yet
const elsewhere = (env) => ({ DB: new Proxy(env.DB, {}) });

test("running again changes nothing", async () => {
  const env = makeEnv();
  await ensureSchema(env);
  await ensureSchema(elsewhere(env));
  assert.deepEqual(await recorded(env), ALL);
});

test("a migration that really fails stops with its name, and isn't recorded", async () => {
  const env = makeEnv();
  await ensureSchema(env);
  const broken = { id: ALL.length + 1, name: "broken", sql: ["ALTER TABLE nowhere ADD COLUMN x TEXT"] };
  MIGRATIONS.push(broken);
  try {
    await assert.rejects(() => ensureSchema(elsewhere(env)), /migration \d+ \(broken\) failed/);
    assert.deepEqual(await recorded(env), ALL);
  } finally {
    MIGRATIONS.pop();
  }
});
