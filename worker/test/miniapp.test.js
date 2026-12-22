// The Mini App: Telegram-signed initData, settings through its API, and the owner's way into /admin.
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { beforeEach, test } from "node:test";
import worker, { _test } from "../src/index.ts";
import { checkInitData } from "../src/miniapp.js";
import { APP_JS, MOTION_JS } from "../src/miniapp-page.js";
import { setSignupMode } from "../src/signup.js";
import { OWNER, fakeFetch, makeCtx, makeEnv } from "./helpers.js";

let env, net;
beforeEach(async () => {
  env = makeEnv({ MAX_TEAMS: "2", MAX_USERS: "10" });
  await _test.ensureSchema(env);
  await env.DB.prepare("INSERT INTO users (chat_id, name, status, created) VALUES (?, 'owner', 'active', 0)").bind(OWNER).run();
  await env.DB.prepare("INSERT INTO users (chat_id, name, status, created) VALUES ('42', 'Sam', 'active', 0)").run();
  net = fakeFetch();
});

// initData as Telegram signs it (https://core.telegram.org/bots/webapps#validating-data-received-via-the-mini-app)
function initData(id, { token = env.TELEGRAM_BOT_TOKEN, authDate = Math.floor(Date.now() / 1000), extra = {} } = {}) {
  const fields = { auth_date: String(authDate), query_id: "AAH", user: JSON.stringify({ id: Number(id), first_name: "Sam" }), ...extra };
  const check = Object.keys(fields).sort().map((k) => `${k}=${fields[k]}`).join("\n");
  const secret = createHmac("sha256", "WebAppData").update(token).digest();
  const hash = createHmac("sha256", secret).update(check).digest("hex");
  return new URLSearchParams({ ...fields, hash }).toString();
}

const call = async (chat, action, body = {}, data = initData(chat)) => {
  const r = await worker.fetch(new Request(`https://bot.example/app/api/${action}`, {
    method: "POST", headers: { "x-init-data": data, "content-type": "application/json" }, body: JSON.stringify(body),
  }), env, makeCtx());
  return { status: r.status, body: await r.json() };
};

test("initData is checked: signature, bot and age", async () => {
  assert.equal((await checkInitData(env, initData("42"))).id, 42);
  assert.equal(await checkInitData(env, initData("42", { token: "999:other-bot" })), null);
  assert.equal(await checkInitData(env, initData("42").replace("Sam", "Eve")), null, "tampered");
  assert.equal(await checkInitData(env, initData("42", { authDate: Math.floor(Date.now() / 1000) - 2 * 86400 })), null, "too old");
  assert.equal(await checkInitData(env, ""), null);
  assert.equal((await call("42", "state", {}, "hash=00")).status, 401);
});

test("the page and script are served, with a strict CSP", async () => {
  const page = await worker.fetch(new Request("https://bot.example/app"), env, makeCtx());
  assert.match(page.headers.get("content-security-policy"), /connect-src 'self'/);
  assert.match(await page.text(), /telegram-web-app\.js/);
  const js = await worker.fetch(new Request("https://bot.example/app/app.js"), env, makeCtx());
  assert.match(js.headers.get("content-type"), /javascript/);
  assert.doesNotThrow(() => new Function(APP_JS), "the script parses");
  const motion = await worker.fetch(new Request("https://bot.example/app/motion.js"), env, makeCtx());
  assert.match(motion.headers.get("content-type"), /javascript/);
  assert.match(await motion.text(), /Motion/);
  assert.doesNotThrow(() => new Function(MOTION_JS), "motion parses");
});

test("settings: follow, reorder, unfollow, with the team limit", async () => {
  let r = await call("42", "state");
  assert.deepEqual(r.body.teams, []);
  assert.equal(r.body.maxTeams, 2);
  r = await call("42", "follow", { id: 8633, name: "Real Madrid", leagueName: "LaLiga" });
  r = await call("42", "follow", { id: 9825, name: "Arsenal", leagueName: "Premier League" });
  assert.deepEqual(r.body.teams.map((t) => t.name), ["Real Madrid", "Arsenal"]);
  assert.match(r.body.teams[0].crest, /images\.fotmob\.com.*8633/);

  r = await call("42", "follow", { id: 8650, name: "Liverpool" });
  assert.equal(r.status, 400);
  assert.match(r.body.error, /up to 2 teams/);

  r = await call("42", "order", { ids: [9825, 8633] });
  assert.deepEqual(r.body.teams.map((t) => t.name), ["Arsenal", "Real Madrid"]);
  assert.equal((await call("42", "order", { ids: [9825] })).status, 409);

  r = await call("42", "unfollow", { id: 9825 });
  assert.deepEqual(r.body.teams.map((t) => t.name), ["Real Madrid"]);
});

test("settings: time zone from the phone or a city, and the optional window", async () => {
  let r = await call("42", "tz", { tz: "Europe/London" });
  assert.equal(r.body.tz, "Europe/London");
  r = await call("42", "tz", { q: "Tokyo" });
  assert.equal(r.body.tz, "Asia/Tokyo");
  assert.equal((await call("42", "tz", { q: "Atlantis" })).status, 400);
  assert.deepEqual(r.body.window, { on: false, start: "01:00", end: "08:00" });
  assert.equal(r.body.windows.length, 4);

  r = await call("42", "window", { start: "02:00", end: "09:00" });
  assert.deepEqual(r.body.window, { on: true, start: "02:00", end: "09:00" });
  assert.equal((await call("42", "window", { start: "08:00", end: "08:30" })).status, 400);
  assert.equal((await call("42", "window", { start: "25:00", end: "26:00" })).status, 400);
  r = await call("42", "window", { off: true });
  assert.deepEqual(r.body.window, { on: false, start: "02:00", end: "09:00" });
});

test("done sends the summary to the chat", async () => {
  await call("42", "follow", { id: 8633, name: "Real Madrid" });
  await call("42", "done");
  assert.match(net.telegram("sendMessage").at(-1).text, /You're all set!/);
});

test("people who haven't joined can join from the app, by the same rules", async () => {
  let r = await call("77", "state");
  assert.equal(r.body.status, "none");
  assert.equal((await call("77", "follow", { id: 8633, name: "Real Madrid" })).status, 403);
  r = await call("77", "join"); // approval by default
  assert.equal(r.body.status, "pending");

  await setSignupMode(env, "open");
  r = await call("78", "join");
  assert.equal(r.body.status, "active");
  assert.ok(r.body.zones.length && r.body.popular.length);
});

test("first run: one call joins, follows the picks, takes the phone's zone and sends the summary", async () => {
  await setSignupMode(env, "open");
  let r = await call("79", "state");
  assert.equal(r.body.status, "none");
  assert.ok(r.body.popular.length, "the picker has teams before joining");
  assert.equal((await call("79", "search", { q: "x" })).status, 200, "search works before joining");

  r = await call("79", "setup", { teams: [{ id: 8633, name: "Real Madrid", leagueName: "LaLiga" }, { id: 9825, name: "Arsenal" }], tz: "Europe/London" });
  assert.equal(r.status, 200);
  assert.equal(r.body.status, "active");
  assert.deepEqual(r.body.teams.map((t) => t.name), ["Real Madrid", "Arsenal"]);
  assert.equal(r.body.tz, "Europe/London");
  assert.equal(r.body.window.on, false, "new people get every match");
  const mine = net.telegram("sendMessage").filter((m) => String(m.chat_id) === "79");
  assert.equal(mine.length, 1, "just the summary: no chat onboarding on top");
  assert.match(mine[0].text, /You're all set!/);

  assert.equal((await call("80", "setup", { teams: [] })).status, 400);
});

test("first run asks to join when sign-up needs approval, and saves nothing yet", async () => {
  const r = await call("81", "setup", { teams: [{ id: 8633, name: "Real Madrid" }], tz: "Europe/London" });
  assert.equal(r.body.status, "pending");
  assert.equal((await env.DB.prepare("SELECT COUNT(*) n FROM follows WHERE chat_id = '81'").first()).n, 0);
});

test("first run stops at the team limit and says so", async () => {
  const r = await call("42", "setup", { teams: [8633, 9825, 8650].map((id) => ({ id, name: "T" + id })) });
  assert.equal(r.body.teams.length, 2);
  assert.match(r.body.error, /up to 2 teams/);
  assert.equal(r.body.tz, "Asia/Singapore", "an existing user's zone is left alone");
});

test("banned people get nothing", async () => {
  await env.DB.prepare("UPDATE users SET status = 'banned' WHERE chat_id = '42'").run();
  assert.equal((await call("42", "state")).status, 403);
});

test("the owner's app opens the admin page signed in; nobody else's does", async () => {
  const open = (data) => worker.fetch(new Request("https://bot.example/admin/tg", {
    method: "POST", body: new URLSearchParams({ init_data: data }), redirect: "manual",
  }), env, makeCtx());
  const r = await open(initData(OWNER));
  assert.equal(r.status, 303);
  const cookie = r.headers.get("set-cookie").split(";")[0];
  const page = await worker.fetch(new Request("https://bot.example/admin", { headers: { cookie } }), env, makeCtx());
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Settings app/);

  assert.equal((await open(initData("42"))).status, 403);
  assert.equal((await open(initData(OWNER, { token: "999:other" }))).status, 403);
  assert.equal((await call(OWNER, "state")).body.owner, true);
  assert.equal((await call("42", "state")).body.owner, false);
});

test("the menu button opens the app, once the Worker knows its address", async () => {
  await env.DB.prepare("DELETE FROM state").run();
  await _test.updateCommands(env);
  assert.equal(net.telegram("setChatMenuButton").length, 0);
  await env.DB.prepare("INSERT INTO state (key, value, t) VALUES ('_origin', 'https://bot.example', 0)").run();
  await _test.updateCommands(env);
  assert.equal(net.telegram("setChatMenuButton")[0].menu_button.web_app.url, "https://bot.example/app");
});
