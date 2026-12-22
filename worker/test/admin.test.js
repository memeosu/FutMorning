// The admin page: sign-in by a one-time link from the bot, then users, deliveries and quotas.
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import worker, { _test } from "../src/index.ts";
import { OWNER, fakeFetch, makeCtx, makeEnv, telegramUpdate } from "./helpers.js";

let env, net;
beforeEach(async () => {
  env = makeEnv();
  await _test.ensureSchema(env);
  await env.DB.prepare("INSERT INTO users (chat_id, name, status, tz, created) VALUES (?, 'owner', 'active', 'Asia/Singapore', 0)").bind(OWNER).run();
  net = fakeFetch();
});

const req = (path, init = {}) => worker.fetch(new Request(`https://bot.example${path}`, { redirect: "manual", ...init }), env, makeCtx());

async function signIn() {
  const ctx = makeCtx();
  await worker.fetch(telegramUpdate(env, { message: { message_id: 1, chat: { id: Number(OWNER), type: "private" }, from: {}, text: "/admin" } }), env, ctx);
  await ctx.done();
  const msg = net.telegram("sendMessage").at(-1);
  const link = new URL(msg.reply_markup.inline_keyboard[0][0].url);
  const r = await req(link.pathname + link.search);
  assert.equal(r.status, 303);
  return { cookie: r.headers.get("set-cookie").split(";")[0], link };
}

const post = (cookie, fields, origin = "https://bot.example") => req("/admin", {
  method: "POST", body: new URLSearchParams(fields), headers: { cookie, origin, "content-type": "application/x-www-form-urlencoded" },
});

test("the buttons work when the browser sends Origin: null, and still refuse other sites", async () => {
  const { cookie } = await signIn();
  const send = (headers) => req("/admin", { method: "POST", body: new URLSearchParams({ action: "signup", mode: "closed" }),
    headers: { cookie, "content-type": "application/x-www-form-urlencoded", ...headers } });
  assert.equal((await send({ origin: "null", "sec-fetch-site": "same-origin" })).status, 303);
  assert.equal((await send({ origin: "null", "sec-fetch-site": "cross-site" })).status, 403);
  assert.equal((await send({ origin: "null" })).status, 403);
});

test("without signing in there's nothing to see", async () => {
  const r = await req("/admin");
  assert.equal(r.status, 401);
  assert.doesNotMatch(await r.text(), /owner/);
});

test("only the owner gets a link, and it works once", async () => {
  const ctx = makeCtx();
  await env.DB.prepare("INSERT INTO users (chat_id, name, status, created) VALUES ('42', 'Sam', 'active', 0)").run();
  await worker.fetch(telegramUpdate(env, { message: { message_id: 1, chat: { id: 42, type: "private" }, from: {}, text: "/admin" } }), env, ctx);
  await ctx.done();
  assert.doesNotMatch(JSON.stringify(net.telegram("sendMessage")), /admin\/login/);

  const { cookie, link } = await signIn();
  assert.match(cookie, /^fm_admin=[0-9a-f]{64}$/);
  assert.equal((await req(link.pathname + link.search)).status, 403, "used already");
  const page = await req("/admin", { headers: { cookie } });
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-security-policy"), /default-src 'none'/);
  const html = await page.text();
  assert.match(html, /FutMorning admin/);
  assert.match(html, /YouTube Data API units/);
});

test("an expired link doesn't sign in", async () => {
  await env.DB.prepare("INSERT INTO admin_sessions (id, kind, expires) VALUES (?, 'login', ?)").bind("a".repeat(64), Date.now() - 1).run();
  assert.equal((await req(`/admin/login?t=${"a".repeat(64)}`)).status, 403);
});

test("approve, ban and the sign-up mode from the page", async () => {
  const { cookie } = await signIn();
  await env.DB.prepare("INSERT INTO users (chat_id, name, status, created) VALUES ('42', '<b>Sam</b>', 'pending', 0)").run();
  let html = await (await req("/admin", { headers: { cookie } })).text();
  assert.match(html, /&lt;b&gt;Sam&lt;\/b&gt;/, "names are escaped");

  let r = await post(cookie, { action: "approve", chat: "42" });
  assert.equal(r.status, 303);
  assert.match(decodeURIComponent(r.headers.get("location")), /Approved/);
  assert.equal(await env.DB.prepare("SELECT status FROM users WHERE chat_id = '42'").first("status"), "active");

  await post(cookie, { action: "ban", chat: "42" });
  assert.equal(await env.DB.prepare("SELECT status FROM users WHERE chat_id = '42'").first("status"), "banned");

  await post(cookie, { action: "signup", mode: "open" });
  html = await (await req("/admin", { headers: { cookie } })).text();
  assert.match(html, /Anyone can join with \/start/);
});

test("posts from another site are refused", async () => {
  const { cookie } = await signIn();
  await env.DB.prepare("INSERT INTO users (chat_id, name, status, created) VALUES ('42', 'Sam', 'pending', 0)").run();
  assert.equal((await post(cookie, { action: "approve", chat: "42" }, "https://evil.example")).status, 403);
  assert.equal(await env.DB.prepare("SELECT status FROM users WHERE chat_id = '42'").first("status"), "pending");
});

test("failed deliveries are listed and can be dismissed; queue depth shows", async () => {
  const { cookie } = await signIn();
  const ko = Date.now() - 3600e3;
  const key = new Date(ko).toISOString().replace(/[-:]/g, "").slice(0, 13) + "-4003";
  await env.DB.prepare("INSERT INTO deliveries (match_key, chat_id, kind, item, status, attempts, error, kickoff, t) VALUES (?, ?, 'report', '', 'failed', 2, 'Forbidden: bot was blocked', ?, ?)")
    .bind(key, OWNER, ko, Date.now()).run();
  await env.DB.prepare("INSERT INTO deliveries (match_key, chat_id, kind, item, status, attempts, kickoff, t) VALUES (?, '42', 'link', '', 'queued', 0, ?, ?)")
    .bind(key, ko, Date.now()).run();
  let html = await (await req("/admin", { headers: { cookie } })).text();
  assert.match(html, /bot was blocked/);
  assert.match(html, /<b>1<\/b><span>in the queue, oldest/);

  await post(cookie, { action: "dismiss", match: key, chat: OWNER, kind: "report", item: "" });
  html = await (await req("/admin", { headers: { cookie } })).text();
  assert.match(html, /Nothing failed in the last 3 days/);
  assert.equal(await env.DB.prepare("SELECT status FROM deliveries WHERE chat_id = ?").bind(OWNER).first("status"), "dismissed");
});

test("bot.py's YouTube quota use is counted", async () => {
  const r = await req("/api/usage", { method: "POST", headers: { authorization: `Bearer ${env.BOT_API_KEY}` }, body: JSON.stringify({ youtube_units: 201 }) });
  assert.equal(r.status, 200);
  const { cookie } = await signIn();
  const html = await (await req("/admin", { headers: { cookie } })).text();
  assert.match(html, /201 <span class="muted">\/ 10,000/);
});

test("signing out ends the session", async () => {
  const { cookie } = await signIn();
  await req("/admin/logout", { method: "POST", headers: { cookie, origin: "https://bot.example" } });
  assert.equal((await req("/admin", { headers: { cookie } })).status, 401);
});

test("the page still opens when GitHub answers without the runs or the limit", async () => {
  const { cookie } = await signIn();
  net = fakeFetch({ github: 200 }); // "{}" to everything
  const r = await req("/admin", { headers: { cookie } });
  assert.equal(r.status, 200);
  const page = await r.text();
  assert.match(page, /No runs yet\./);
  assert.match(page, /no rate limit in the answer/);
});
