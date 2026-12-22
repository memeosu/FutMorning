// Self-serve sign-up and the abuse limits.
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import worker, { _test } from "../src/index.ts";
import { setSignupMode } from "../src/signup.ts";
import { flushUsage } from "../src/usage.ts";
import { OWNER, fakeFetch, makeCtx, makeEnv, telegramUpdate } from "./helpers.js";

let env, net;
beforeEach(async () => {
  env = makeEnv({ MAX_USERS: "5", MAX_SIGNUPS_DAY: "2", MAX_PER_MINUTE: "4" });
  await _test.ensureSchema(env);
  await env.DB.prepare("INSERT INTO users (chat_id, name, status, created) VALUES (?, 'owner', 'active', 0)").bind(OWNER).run();
  net = fakeFetch();
});

async function update(u) {
  const ctx = makeCtx();
  await worker.fetch(telegramUpdate(env, u), env, ctx);
  await ctx.done();
}
const start = (chat, from = { first_name: "Sam" }, text = "/start") => update({ message: { message_id: 50, chat: { id: Number(chat), type: "private" }, from, text } });
const sourceOf = (chat) => env.DB.prepare("SELECT source FROM users WHERE chat_id = ?").bind(chat).first("source");
const status = (chat) => env.DB.prepare("SELECT status FROM users WHERE chat_id = ?").bind(chat).first("status");
const toOwner = () => net.telegram("sendMessage").filter((m) => String(m.chat_id) === OWNER);
const to = (chat) => net.telegram("sendMessage").filter((m) => String(m.chat_id) === chat);

test("approval is the default: /start waits for the owner", async () => {
  await start("42");
  assert.equal(await status("42"), "pending");
  assert.match(toOwner().at(-1).text, /wants to use the bot/);
});

test("open sign-up lets people straight in, up to the daily limit", async () => {
  await setSignupMode(env, "open");
  await start("42");
  await start("43");
  assert.equal(await status("42"), "active");
  assert.match(to("42").at(-1).text, /Welcome to FutMorning/);
  assert.match(toOwner().at(-1).text, /joined \(3\/5 places\)/);
  assert.deepEqual(toOwner().at(-1).reply_markup.inline_keyboard[0].map((b) => b.callback_data), ["remove:43", "ban:43"]);

  await start("44"); // the day's 2 open places are used: waits for the owner
  assert.equal(await status("44"), "pending");
  assert.match(toOwner().at(-1).text, /today's 2 open sign-ups are used/);
});

test("closed and full turn people away; bots are ignored", async () => {
  await setSignupMode(env, "closed");
  await start("42");
  assert.equal(await status("42"), null);
  assert.match(to("42").at(-1).text, /isn't taking new users/);

  await setSignupMode(env, "open");
  await start("50", { first_name: "Spam", is_bot: true });
  assert.equal(await status("50"), null);
  assert.equal(to("50").length, 0);

  for (const c of ["60", "61", "62", "63"]) {
    await env.DB.prepare("INSERT INTO users (chat_id, name, status, created) VALUES (?, 'x', 'active', 0)").bind(c).run();
  }
  await start("42");
  assert.match(to("42").at(-1).text, /bot is full/);
});

test("a banned chat is ignored, whatever it sends", async () => {
  await start("42");
  await update({ callback_query: { id: "q", data: "ban:42", message: { message_id: 70, chat: { id: Number(OWNER) } } } });
  assert.equal(await status("42"), "banned");
  const before = net.calls.length;
  await start("42");
  await update({ message: { message_id: 51, chat: { id: 42, type: "private" }, from: {}, text: "/help" } });
  assert.equal(net.calls.length, before);
});

test("more than MAX_PER_MINUTE messages a minute are dropped, with one warning", async () => {
  await env.DB.prepare("INSERT INTO users (chat_id, name, status, created) VALUES ('42', 'Sam', 'active', 0)").run();
  for (let i = 0; i < 7; i++) await update({ message: { message_id: 60 + i, chat: { id: 42, type: "private" }, from: {}, text: "/help" } });
  const replies = to("42").map((m) => m.text);
  assert.equal(replies.filter((t) => /Commands/.test(t)).length, 4);
  assert.equal(replies.filter((t) => /Slow down/.test(t)).length, 1);
});

test("the owner is never rate limited", async () => {
  for (let i = 0; i < 7; i++) await update({ message: { message_id: 60 + i, chat: { id: Number(OWNER), type: "private" }, from: {}, text: "/help" } });
  assert.equal(toOwner().filter((m) => /Commands/.test(m.text)).length, 7);
});

test("people who never pick a team give their place back after 3 days", async () => {
  const now = Date.parse("2026-12-07T12:00:00Z");
  const day = 86400e3;
  await env.DB.batch([
    ["42", "active", now - 4 * day], ["43", "active", now - 1 * day], ["44", "active", now - 4 * day], ["45", "pending", now - 20 * day],
  ].map(([c, s, t]) => env.DB.prepare("INSERT INTO users (chat_id, name, status, created) VALUES (?, 'x', ?, ?)").bind(c, s, t)));
  await env.DB.prepare("INSERT INTO follows (chat_id, fotmob, name) VALUES ('44', 8633, 'Real Madrid')").run();
  const { pruneIdle } = await import("../src/signup.ts");
  assert.equal(await pruneIdle(env, now), 2);
  assert.equal(await status("42"), null); // joined 4 days ago, no team
  assert.equal(await status("43"), "active"); // still has time
  assert.equal(await status("44"), "active"); // has a team
  assert.equal(await status("45"), null); // a request nobody answered
  assert.equal(await status(OWNER), "active");
  assert.match(to("42").at(-1).text, /freed your place/);
});

test("usage is counted per day", async () => {
  await setSignupMode(env, "open");
  await start("42");
  await flushUsage(env);
  const r = await env.DB.prepare("SELECT key, n FROM usage WHERE key = 'signups'").first();
  assert.equal(r.n, 1);
});

test("the sign-up mode chosen on the admin page survives the weekly clean-up", async () => {
  await setSignupMode(env, "closed");
  await _test.clearOld(env, Date.now() + 30 * 86400e3);
  const { signupMode } = await import("../src/signup.ts");
  assert.equal(await signupMode(env), "closed");
});

test("the tag in an invite link is saved and shown to the owner", async () => {
  await setSignupMode(env, "open");
  await start("42", { first_name: "Sam" }, "/start github");
  await start("43", { first_name: "Kim" }, "/start Portfolio");
  await start("44", { first_name: "Lee" }, "/start");
  await start("45", { first_name: "Max" }, "/start <b>x</b> bad!");
  assert.equal(await sourceOf("42"), "github");
  assert.equal(await sourceOf("43"), "portfolio");
  assert.equal(await sourceOf("44"), null);
  assert.equal(await sourceOf("45"), null);
  assert.match(toOwner().find((m) => /Sam/.test(m.text)).text, /joined via <b>github<\/b>/);
});

test("the tag also shows on a request that waits for approval", async () => {
  await start("42", { first_name: "Sam" }, "/start portfolio");
  assert.equal(await status("42"), "pending");
  assert.match(toOwner().at(-1).text, /via <b>portfolio<\/b> wants to use the bot/);
});

test("/users counts people by where they joined from", async () => {
  await setSignupMode(env, "open");
  await start("42", { first_name: "Sam" }, "/start github");
  await start("43", { first_name: "Kim" }, "/start github");
  await update({ message: { message_id: 51, chat: { id: Number(OWNER), type: "private" }, from: { first_name: "Owner" }, text: "/users" } });
  assert.match(toOwner().at(-1).text, /Joined via: github 2/);
});
