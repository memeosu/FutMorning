// /settings and its buttons: team order, dropping a team, the morning window, clearing the chat.
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import worker, { _test } from "../src/index.js";
import { OWNER, fakeFetch, legacySchema, makeCtx, makeEnv, telegramUpdate } from "./helpers.js";

let env, net;
beforeEach(async () => {
  env = makeEnv();
  await legacySchema(env, _test.SCHEMA);
  await _test.ensureSchema(env);
  net = fakeFetch();
  await env.DB.prepare("INSERT INTO users (chat_id, name, status, created) VALUES (?, 'owner', 'active', 0)").bind(OWNER).run();
  for (const [teamId, name] of [[8633, "Real Madrid"], [8634, "Barcelona"], [8650, "Liverpool"]]) {
    await env.DB.prepare("INSERT INTO follows (chat_id, fotmob, name) VALUES (?, ?, ?)").bind(OWNER, teamId, name).run();
  }
});

async function send(update) {
  const before = net.calls.length;
  const ctx = makeCtx();
  await worker.fetch(telegramUpdate(env, update), env, ctx);
  await ctx.done();
  return net.calls.slice(before);
}
const say = (text) => send({ message: { message_id: 50, chat: { id: Number(OWNER), type: "private" }, from: { first_name: "Sam" }, text } });
const press = (data, messageId = 70) => send({ callback_query: { id: "q", data, message: { message_id: messageId, chat: { id: Number(OWNER) } } } });
const only = (calls, method) => calls.filter((c) => c.url.endsWith(`/${method}`)).map((c) => c.body);
const names = () => env.DB.prepare("SELECT name FROM follows WHERE chat_id = ? ORDER BY COALESCE(pos, rowid), rowid")
  .bind(OWNER).all().then((r) => r.results.map((t) => t.name));
const answer = (calls) => only(calls, "answerCallbackQuery")[0]?.text;

test("/settings lists the teams in order with their buttons, and ticks every match or the window", async () => {
  const [view] = only(await say("/settings"), "sendMessage");
  assert.match(view.text, /1\. Real Madrid\n2\. Barcelona\n3\. Liverpool/);
  assert.match(view.text, /Every match: the card and highlights as soon as it's over/);
  const rows = view.reply_markup.inline_keyboard;
  const teamRows = rows.filter((r) => r.some((b) => /^st:(up|rm):/.test(b.callback_data || "")));
  assert.deepEqual(teamRows.slice(0, 2), [
    [{ text: "✖️ Real Madrid", callback_data: "st:rm:8633" }], // the first can't move up
    [{ text: "⬆️ Barcelona", callback_data: "st:up:8634" }, { text: "✖️ Barcelona", callback_data: "st:rm:8634" }],
  ]);
  const windows = rows.flat().filter((b) => (b.callback_data || "").startsWith("st:win:"));
  assert.deepEqual(windows.map((b) => b.text), ["✓ 📬 Every match", "00:00–08:00", "01:00–08:00", "02:00–09:00", "05:00–11:00"]);

  await env.DB.prepare("UPDATE users SET window_on = 1 WHERE chat_id = ?").bind(OWNER).run();
  const [on] = only(await say("/settings"), "sendMessage");
  assert.match(on.text, /kickoffs 01:00–08:00, sent by 08:00/);
  assert.deepEqual(on.reply_markup.inline_keyboard.flat().filter((b) => (b.callback_data || "").startsWith("st:win:")).map((b) => b.text),
    ["📬 Every match", "00:00–08:00", "✓ 01:00–08:00", "02:00–09:00", "05:00–11:00"]);
});

test("/settings with no teams says how to follow one", async () => {
  await env.DB.prepare("DELETE FROM follows").run();
  const [view] = only(await say("/settings"), "sendMessage");
  assert.match(view.text, /None yet: \/follow Real Madrid/);
});

test("⬆️ moves a team up one place and redraws the settings in the same message", async () => {
  const calls = await press("st:up:8650");
  assert.deepEqual(await names(), ["Real Madrid", "Liverpool", "Barcelona"]);
  assert.equal(answer(calls), "Liverpool moved up");
  const [edit] = only(calls, "editMessageText");
  assert.equal(edit.message_id, 70);
  assert.match(edit.text, /2\. Liverpool\n3\. Barcelona/);
});

test("the new order lasts: moving up twice puts a team first", async () => {
  await press("st:up:8650");
  await press("st:up:8650");
  assert.deepEqual(await names(), ["Liverpool", "Real Madrid", "Barcelona"]);
});

test("✖️ asks before dropping a team, and only 'yes' drops it", async () => {
  const ask = await press("st:rm:8634");
  assert.deepEqual(await names(), ["Real Madrid", "Barcelona", "Liverpool"]);
  const [buttons] = only(ask, "editMessageReplyMarkup");
  assert.deepEqual(buttons.reply_markup.inline_keyboard[0].map((b) => b.callback_data), ["st:rm:8634:yes", "st:back"]);

  const done = await press("st:rm:8634:yes");
  assert.deepEqual(await names(), ["Real Madrid", "Liverpool"]);
  assert.equal(answer(done), "Stopped following Barcelona");
});

test("a button for a team already dropped says so", async () => {
  await env.DB.prepare("DELETE FROM follows WHERE fotmob = 8634").run();
  assert.equal(answer(await press("st:rm:8634:yes")), "That team isn't in your list any more.");
});

test("a window button turns the window on, and Every match turns it off", async () => {
  await env.DB.prepare("INSERT INTO images (key, id, title, pos, png, t) VALUES (?, 'p', '', 0, x'00', 0)").bind(`next:${OWNER}`).run();
  const row = () => env.DB.prepare("SELECT window_start, window_end, window_on FROM users WHERE chat_id = ?").bind(OWNER).first();
  let calls = await press("st:win:0200-0900");
  assert.deepEqual({ ...(await row()) }, { window_start: "02:00", window_end: "09:00", window_on: 1 });
  assert.equal(answer(calls), "Time window 02:00–09:00");
  assert.match(only(calls, "editMessageText")[0].text, /kickoffs 02:00–09:00/);
  assert.equal((await env.DB.prepare("SELECT COUNT(*) AS n FROM images").first()).n, 0);

  calls = await press("st:win:off");
  assert.equal((await row()).window_on, 0);
  assert.equal(answer(calls), "Every match, as soon as it's over");
  assert.match(only(calls, "editMessageText")[0].text, /Every match/);
});

test("a malformed window button changes nothing", async () => {
  assert.equal(answer(await press("st:win:9am-5pm")), undefined);
  const u = await env.DB.prepare("SELECT window_start, window_end, window_on FROM users WHERE chat_id = ?").bind(OWNER).first();
  assert.deepEqual([u.window_start, u.window_end, u.window_on], ["01:00", "08:00", 0]);
});

test("someone who isn't an active user can't press settings buttons", async () => {
  await env.DB.prepare("UPDATE users SET status = 'pending' WHERE chat_id = ?").bind(OWNER).run();
  await press("st:rm:8634:yes");
  await press("st:win:0200-0900");
  assert.deepEqual(await names(), ["Real Madrid", "Barcelona", "Liverpool"]);
});

test("🧹 clear asks first, then deletes the last 47 hours of messages and forgets them", async () => {
  const now = Date.now();
  for (const [id, t] of [[10, now - 3600e3], [11, now - 46 * 3600e3], [12, now - 50 * 3600e3]]) {
    await env.DB.prepare("INSERT INTO messages (chat_id, message_id, t) VALUES (?, ?, ?)").bind(OWNER, id, t).run();
  }
  const ask = await press("clr:ask");
  assert.deepEqual(only(ask, "editMessageReplyMarkup")[0].reply_markup.inline_keyboard[0].map((b) => b.callback_data), ["clr:yes", "st:back"]);
  assert.equal(only(ask, "deleteMessages").length, 0);

  const done = await press("clr:yes");
  // too old to delete: 12 (Telegram allows 48 hours); the settings message itself goes too
  assert.deepEqual(only(done, "deleteMessages").map((d) => d.message_ids.sort((a, b) => a - b)), [[10, 11, 70]]);
  assert.equal(answer(done), "Cleared 3 messages");
  assert.equal((await env.DB.prepare("SELECT COUNT(*) AS n FROM messages WHERE chat_id = ?").bind(OWNER).first()).n, 0);
});
