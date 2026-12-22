// The Worker end to end: its API for bot.py, Telegram updates, and starting runs.
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import worker, { _test } from "../src/index.ts";
import { OWNER, fakeFetch, fixture, legacySchema, makeCtx, makeEnv, telegramUpdate } from "./helpers.js";

let env, net;
beforeEach(async () => {
  env = makeEnv();
  await legacySchema(env, _test.SCHEMA);
  await _test.ensureSchema(env);
  net = fakeFetch({ teams: { 8633: fixture("primary_team_8633.json") } });
  await env.DB.prepare("INSERT INTO users (chat_id, name, status, created) VALUES (?, 'owner', 'active', 0)").bind(OWNER).run();
});

const api = (path, init = {}, key = env.BOT_API_KEY) => worker.fetch(new Request(`https://bot.example${path}`, {
  ...init, headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
}), env, makeCtx());

async function update(u) {
  const ctx = makeCtx();
  const r = await worker.fetch(telegramUpdate(env, u), env, ctx);
  await ctx.done();
  return r;
}

const message = (chat, text, from = { first_name: "Sam" }) => ({ message: { message_id: 50, chat: { id: Number(chat), type: "private" }, from, text } });
const button = (chat, data, messageId = 70) => ({ callback_query: { id: "q", data, message: { message_id: messageId, chat: { id: Number(chat) } } } });

test("/api/users gives bot.py the key names it reads", async () => {
  await env.DB.prepare("INSERT INTO follows (chat_id, fotmob, name, espn) VALUES (?, 8633, 'Real Madrid', 86)").bind(OWNER).run();
  const { users } = await (await api("/api/users")).json();
  assert.deepEqual(users.find((u) => u.chat_id === OWNER).teams, [{ name: "Real Madrid", team_id: 8633, backup_team_id: 86, youtube: [] }]);
});

test("the API needs the key", async () => {
  assert.equal((await api("/api/users", {}, "wrong")).status, 403);
  const { users } = await (await api("/api/users")).json();
  assert.deepEqual(users.map((u) => [u.chat_id, u.tz, u.window_start, u.window_end]), [[OWNER, "Asia/Singapore", "01:00", "08:00"]]);
});

test("match state round-trips for bot.py", async () => {
  const entry = { kickoff: "2026-11-29T20:00:00+00:00", chats: { [OWNER]: { report: true } }, files: {} };
  await api("/api/state", { method: "POST", body: JSON.stringify({ entries: { "20261129T2000-4002": entry } }) });
  const since = Date.parse("2026-11-28T00:00:00Z");
  const { entries } = await (await api(`/api/state?since=${since}`)).json();
  assert.deepEqual(entries, { "20261129T2000-4002": entry });
});

test("pictures are stored, listed and served", async () => {
  const png = Buffer.from("\x89PNG fake", "latin1").toString("base64");
  assert.equal((await api("/api/images", { method: "POST", body: JSON.stringify({ key: "bad key", png }) })).status, 400);
  await api("/api/images", { method: "POST", body: JSON.stringify({ key: `next:${OWNER}`, title: "Coming up", png, sig: "s1" }) });
  const { images } = await (await api("/api/images")).json();
  assert.equal(images[`next:${OWNER}`].sig, "s1");
  const row = await env.DB.prepare("SELECT id FROM images").first();
  const r = await worker.fetch(new Request(`https://bot.example/img/${row.id}.png`), env, makeCtx());
  assert.equal(r.headers.get("content-type"), "image/png");
  assert.equal(Buffer.from(await r.arrayBuffer()).toString("latin1"), "\x89PNG fake");
});

test("only channel ids that look like YouTube's are saved", async () => {
  const good = "UC" + "a".repeat(22);
  await api("/api/channels", { method: "POST", body: JSON.stringify({ channels: { "team:8633": [good], "team:x": [good], "league:87": ["nope"] } }) });
  const { channels } = await (await api("/api/channels")).json();
  assert.deepEqual(Object.keys(channels), ["team:8633"]);
});

test("Telegram updates need the webhook secret", async () => {
  const r = await worker.fetch(new Request("https://bot.example/telegram", { method: "POST", body: "{}" }), env, makeCtx());
  assert.equal(r.status, 403);
});

test("a stranger asks to join, the owner approves, onboarding starts", async () => {
  await update(message("42", "/start"));
  assert.equal((await env.DB.prepare("SELECT status FROM users WHERE chat_id = '42'").first()).status, "pending");
  const ask = net.telegram("sendMessage").find((m) => String(m.chat_id) === OWNER);
  assert.match(ask.text, /wants to use the bot/);
  assert.deepEqual(ask.reply_markup.inline_keyboard[0].map((b) => b.callback_data), ["approve:42", "decline:42", "ban:42"]);

  await update(button(OWNER, "approve:42"));
  assert.equal((await env.DB.prepare("SELECT status FROM users WHERE chat_id = '42'").first()).status, "active");
  const welcome = net.telegram("sendMessage").filter((m) => String(m.chat_id) === "42").at(-1);
  assert.match(welcome.text, /You're in!/);
  assert.match(welcome.text, /Which team do you follow\?/);
});

test("chat onboarding is a team, then the time zone, and done", async () => {
  await update(message(OWNER, "/start"));
  const first = net.telegram("sendMessage").filter((m) => String(m.chat_id) === OWNER).at(-1);
  assert.match(first.text, /Which team do you follow\?/);
  await update(button(OWNER, "ob:t:8633"));
  await update(button(OWNER, "ob:next"));
  assert.match(net.telegram("editMessageText").at(-1).text, /Last step: where are you\?/);
  await update(button(OWNER, "ob:tz:Europe/London"));
  const done = net.telegram("editMessageText").at(-1);
  assert.match(done.text, /You're all set!/);
  assert.match(done.text, /Real Madrid/);
  assert.match(done.text, /Europe\/London/);
});

test("onboarding: a typed city sets the zone, and an old window button just finishes", async () => {
  await update(message(OWNER, "/start"));
  await update(button(OWNER, "ob:t:8633"));
  await update(button(OWNER, "ob:next"));
  await update(button(OWNER, "ob:tzfind"));
  assert.match(net.telegram("editMessageText").at(-1).text, /Type your city/);
  await update(button(OWNER, "ob:tzback"));
  assert.match(net.telegram("editMessageText").at(-1).text, /where are you\?/);
  await update(button(OWNER, "ob:tzfind"));
  await update(message(OWNER, "Atlantis"));
  assert.match(net.telegram("sendMessage").at(-1).text, /I don't know "Atlantis"/);
  await update(message(OWNER, "Tokyo"));
  const done = net.telegram("sendMessage").at(-1);
  assert.match(done.text, /You're all set!/);
  assert.match(done.text, /as soon as it's over/);
  assert.equal((await env.DB.prepare("SELECT tz FROM users WHERE chat_id = ?").bind(OWNER).first()).tz, "Asia/Tokyo");

  await update(button(OWNER, "ob:w:0100-0800"));
  assert.match(net.telegram("editMessageText").at(-1).text, /You're all set!/);
  const u = await env.DB.prepare("SELECT window_start, window_end FROM users WHERE chat_id = ?").bind(OWNER).first();
  assert.deepEqual([u.window_start, u.window_end], ["01:00", "08:00"]);
});

test("only the owner can approve", async () => {
  await update(message("42", "/start"));
  await update(message("43", "/start"));
  await update(button("43", "approve:42"));
  assert.equal((await env.DB.prepare("SELECT status FROM users WHERE chat_id = '42'").first()).status, "pending");
});

test("the bot turns people away when it's full", async () => {
  for (const chat of ["41", "42", "43"]) await update(message(chat, "/start")); // MAX_USERS 3, the owner included
  const last = net.telegram("sendMessage").filter((m) => String(m.chat_id) === "43").at(-1);
  assert.match(last.text, /full/);
});

test("a run starts only when a finished match still needs sending", async () => {
  await env.DB.prepare("INSERT INTO follows (chat_id, fotmob, name) VALUES (?, 8633, 'Real Madrid')").bind(OWNER).run();
  // Juventus v Real Madrid kicked off 2 Dec 20:00 UTC and is over
  const now = Date.parse("2026-12-03T00:30:00Z");
  let r = await _test.maybeStartRun(env, now, true);
  assert.equal(r.started, true);
  assert.deepEqual(net.dispatches(), [{ ref: "main", inputs: {} }]);

  const done = { kickoff: "2026-12-02T20:00:00Z", chats: { [OWNER]: { report: true, link: true } }, files: {} };
  await api("/api/state", { method: "POST", body: JSON.stringify({ entries: { "20261202T2000-4003": done } }) });
  r = await _test.maybeStartRun(env, now, false);
  assert.equal(r.started, false);
  assert.deepEqual(r.pending, []);
});

test("a match is sent as soon as it's over, whatever time it kicked off where you are", async () => {
  // 20:00 in London: outside the old 01:00-08:00 morning window
  await env.DB.prepare("UPDATE users SET tz = 'Europe/London' WHERE chat_id = ?").bind(OWNER).run();
  await env.DB.prepare("INSERT INTO follows (chat_id, fotmob, name) VALUES (?, 8633, 'Real Madrid')").bind(OWNER).run();
  assert.equal((await _test.maybeStartRun(env, Date.parse("2026-12-02T21:30:00Z"), false)).started, false); // 90 min in: can't be over yet
  const r = await _test.maybeStartRun(env, Date.parse("2026-12-02T22:15:00Z"), false); // 2 h 15 in, full time
  assert.equal(r.started, true);
  assert.match(r.pending.join(), /Juventus v Real Madrid|Real Madrid v Juventus/);
  // 12 hours after kickoff it's left alone
  assert.equal((await _test.maybeStartRun(env, Date.parse("2026-12-03T08:05:00Z"), false)).pending.length, 0);
});

test("with a time window, only kickoffs inside it start a run, until 5 hours after it closes", async () => {
  await env.DB.prepare("INSERT INTO follows (chat_id, fotmob, name) VALUES (?, 8633, 'Real Madrid')").bind(OWNER).run();
  // Juventus v Real Madrid: 2 Dec 20:00 UTC, 04:00 Singapore
  await env.DB.prepare("UPDATE users SET window_on = 1 WHERE chat_id = ?").bind(OWNER).run(); // 01:00-08:00
  assert.equal((await _test.maybeStartRun(env, Date.parse("2026-12-02T22:15:00Z"), false)).started, true);
  assert.equal((await _test.maybeStartRun(env, Date.parse("2026-12-03T04:59:00Z"), false)).started, true); // 12:59
  assert.equal((await _test.maybeStartRun(env, Date.parse("2026-12-03T05:00:00Z"), false)).pending.length, 0); // 13:00: too late
  // 20:00 London is outside a 00:00-08:00 window there
  await env.DB.prepare("UPDATE users SET tz = 'Europe/London', window_start = '00:00' WHERE chat_id = ?").bind(OWNER).run();
  assert.equal((await _test.maybeStartRun(env, Date.parse("2026-12-03T01:00:00Z"), false)).pending.length, 0);
});

test("the Worker's own state rows, like its saved address, don't break the hourly check or bot.py", async () => {
  // a bare address, as saved before the address was stored as JSON
  await env.DB.prepare("INSERT INTO state (key, value, t) VALUES ('_origin', 'https://football-report-bot.example', ?)")
    .bind(Date.now() + 3650 * 86400e3).run();
  await _test.maybeStartRun(env, Date.parse("2026-12-03T00:30:00Z"), false);
  const res = await api("/api/state?since=0");
  assert.equal(res.status, 200);
  assert.deepEqual((await res.json()).entries, {});
});

test("a run waits for a video that's still expected", async () => {
  await env.DB.prepare("INSERT INTO follows (chat_id, fotmob, name) VALUES (?, 8633, 'Real Madrid')").bind(OWNER).run();
  const waiting = { kickoff: "2026-12-02T20:00:00Z", expect_video: true, chats: { [OWNER]: { report: true, link: true } }, files: {} };
  await api("/api/state", { method: "POST", body: JSON.stringify({ entries: { "20261202T2000-4003": waiting } }) });
  assert.equal((await _test.maybeStartRun(env, Date.parse("2026-12-03T00:30:00Z"), false)).started, true);
  assert.equal((await _test.maybeStartRun(env, Date.parse("2026-12-03T04:30:00Z"), false)).started, false); // 8 h after kickoff
});

test("/report starts a run for that match and counts it", async () => {
  await env.DB.prepare("INSERT INTO users (chat_id, name, status, created) VALUES ('42', 'Sam', 'active', 0)").run();
  await update(button("42", "report:4003"));
  assert.deepEqual(net.dispatches(), [{ ref: "main", inputs: { match: "4003", chat: "42" } }]);
  assert.equal((await env.DB.prepare("SELECT reports_count FROM users WHERE chat_id = '42'").first()).reports_count, 1);
});

test("a staging Worker starts staging runs, from its own branch", async () => {
  env.DEPLOY_ENV = "staging";
  env.GITHUB_REF = "my-branch";
  await env.DB.prepare("INSERT INTO follows (chat_id, fotmob, name) VALUES (?, 8633, 'Real Madrid')").bind(OWNER).run();
  await _test.maybeStartRun(env, Date.parse("2026-12-03T00:30:00Z"), true);
  assert.deepEqual(net.dispatches(), [{ ref: "my-branch", inputs: { target: "staging" } }]);
});
