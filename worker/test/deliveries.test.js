// The deliveries ledger (nothing sent twice) and the queue that sends what's already uploaded.
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import worker, { _test } from "../src/index.js";
import { OWNER, fakeFetch, fixture, makeCtx, makeEnv } from "./helpers.js";

const KEY = "20261202T2000-4003"; // Juventus v Real Madrid in the team fixture
let env, net, queued;

beforeEach(async () => {
  queued = [];
  env = makeEnv({ DELIVERIES: { sendBatch: async (msgs) => { queued.push(...msgs.map((m) => m.body)); } } });
  await _test.ensureSchema(env);
  await env.DB.prepare("INSERT INTO users (chat_id, name, status, created) VALUES (?, 'owner', 'active', 0)").bind(OWNER).run();
  net = fakeFetch({ teams: { 8633: fixture("primary_team_8633.json") } });
});

const post = async (path, body) => (await worker.fetch(new Request(`https://bot.example${path}`, {
  method: "POST", headers: { authorization: `Bearer ${env.BOT_API_KEY}`, "content-type": "application/json" }, body: JSON.stringify(body),
}), env, makeCtx())).json();
const status = (chat, kind = "report", item = "") => env.DB.prepare("SELECT status FROM deliveries WHERE match_key = ? AND chat_id = ? AND kind = ? AND item = ?")
  .bind(KEY, chat, kind, item).first("status");
const step = (kind, calls, item = "") => ({ match: KEY, kind, item, calls });
const text = (chat, t) => [{ method: "sendMessage", body: { chat_id: chat, text: t } }];

// a queue batch as Cloudflare hands it to the Worker, recording what happened to each message
function batch(queue, bodies, attempts = 1) {
  const messages = bodies.map((body) => ({ body, attempts, ack() { this.acked = true; }, retry(o) { this.retried = o; } }));
  return { queue, messages };
}

test("a send is claimed once: a second claim is refused until it's marked failed", async () => {
  const d = { match: KEY, chat: "42", kind: "report" };
  assert.deepEqual(await post("/api/deliveries/claim", d), { claimed: true });
  assert.deepEqual(await post("/api/deliveries/claim", d), { claimed: false, status: "sending" });
  await post("/api/deliveries/done", { ...d, ok: false, error: "HTTP 502" });
  assert.deepEqual(await post("/api/deliveries/claim", d), { claimed: true });
  await post("/api/deliveries/done", { ...d, ok: true });
  assert.deepEqual(await post("/api/deliveries/claim", d), { claimed: false, status: "sent" });
  assert.deepEqual(await post("/api/deliveries/claim", { ...d, force: true }), { claimed: true }); // /report
});

test("the tactical breakdown is a kind of its own", async () => {
  const d = { match: KEY, chat: "42", kind: "analysis" };
  assert.deepEqual(await post("/api/deliveries/claim", d), { claimed: true });
  await post("/api/deliveries/done", { ...d, ok: true });
  assert.equal(await status("42", "analysis"), "sent");
  assert.equal(await status("42"), null); // the report is still to send
});

test("bad rows are refused", async () => {
  for (const d of [{ match: "nope", chat: "1", kind: "report" }, { match: KEY, chat: "x", kind: "report" }, { match: KEY, chat: "1", kind: "spam" }]) {
    const r = await worker.fetch(new Request("https://bot.example/api/deliveries/claim", {
      method: "POST", headers: { authorization: `Bearer ${env.BOT_API_KEY}` }, body: JSON.stringify(d),
    }), env, makeCtx());
    assert.equal(r.status, 400);
  }
});

test("queued jobs are recorded, sent in order by the consumer, and never twice", async () => {
  const job = { chat: "42", steps: [step("report", text("42", "card")), step("link", text("42", "link"))] };
  assert.deepEqual(await post("/api/deliveries/queue", { jobs: [job] }), { queued: 1 });
  assert.equal(await status("42"), "queued");
  const list = await (await worker.fetch(new Request(`https://bot.example/api/deliveries?since=0`, {
    headers: { authorization: `Bearer ${env.BOT_API_KEY}` } }), env, makeCtx())).json();
  assert.equal(list.deliveries.length, 2);

  const b = batch("football-report-deliveries", queued);
  await worker.queue(b, env);
  assert.ok(b.messages[0].acked);
  assert.deepEqual(net.telegram("sendMessage").map((m) => m.text), ["card", "link"]);
  assert.equal(await status("42"), "sent");
  const kept = await env.DB.prepare("SELECT COUNT(*) AS n FROM messages WHERE chat_id = '42'").first("n");
  assert.equal(kept, 2, "queued messages are cleared the next morning too");

  await worker.queue(batch("football-report-deliveries", queued), env); // delivered twice by the queue
  assert.equal(net.telegram("sendMessage").length, 2);
});

test("the queue only sends to the job's own chat, with the allowed methods", async () => {
  const bad = [{ chat: "42", steps: [step("report", text("43", "elsewhere"))] },
    { chat: "42", steps: [step("report", [{ method: "banChatMember", body: { chat_id: "42" } }])] }];
  assert.deepEqual(await post("/api/deliveries/queue", { jobs: bad }), { queued: 0 });
  assert.equal(queued.length, 0);
});

test("without a queue bot.py is told to send itself", async () => {
  delete env.DELIVERIES;
  const r = await worker.fetch(new Request("https://bot.example/api/deliveries/queue", {
    method: "POST", headers: { authorization: `Bearer ${env.BOT_API_KEY}` }, body: JSON.stringify({ jobs: [] }),
  }), env, makeCtx());
  assert.equal(r.status, 501);
});

test("rate limited: retried after Telegram's wait, carrying on from the step that failed", async () => {
  await post("/api/deliveries/queue", { jobs: [{ chat: "42", steps: [step("report", text("42", "card")), step("link", text("42", "link"))] }] });
  const real = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async (url, init) => (++calls === 2
    ? Response.json({ ok: false, error_code: 429, description: "Too Many Requests", parameters: { retry_after: 7 } }, { status: 429 })
    : real(url, init));
  const b = batch("football-report-deliveries", queued);
  await worker.queue(b, env);
  assert.deepEqual(b.messages[0].retried, { delaySeconds: 7 });
  assert.equal(await status("42"), "sent");
  assert.equal(await status("42", "link"), "failed");

  globalThis.fetch = real;
  await worker.queue(batch("football-report-deliveries", queued, 2), env);
  assert.deepEqual(net.telegram("sendMessage").map((m) => m.text), ["card", "link"]);
  assert.equal(await status("42", "link"), "sent");
});

test("a chat that blocked the bot is marked failed, not retried", async () => {
  await post("/api/deliveries/queue", { jobs: [{ chat: "42", steps: [step("report", text("42", "card"))] }] });
  globalThis.fetch = async () => Response.json({ ok: false, error_code: 403, description: "Forbidden: bot was blocked by the user" }, { status: 403 });
  const b = batch("football-report-deliveries", queued);
  await worker.queue(b, env);
  assert.ok(b.messages[0].acked && !b.messages[0].retried);
  assert.equal(await status("42"), "failed");
});

test("other failures back off, and the dead-letter queue gives up and tells the owner", async () => {
  await post("/api/deliveries/queue", { jobs: [{ chat: "42", steps: [step("report", text("42", "card")), step("link", text("42", "link"))] }] });
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init) => (String(url).includes("/bot") && JSON.parse(init.body).chat_id === "42"
    ? new Response("bad gateway", { status: 502 }) : real(url, init));
  const b = batch("football-report-deliveries", queued, 3);
  await worker.queue(b, env);
  assert.deepEqual(b.messages[0].retried, { delaySeconds: 120 });

  const dlq = batch("football-report-deliveries-dlq", queued, 6);
  await worker.queue(dlq, env);
  assert.ok(dlq.messages[0].acked);
  assert.equal(await status("42"), "failed");
  assert.equal(await status("42", "link"), "failed", "tried again by the next run");
  assert.match(net.telegram("sendMessage").at(-1).text, /sending queued messages failed/);
});

test("the hourly check counts queued and sent deliveries as done", async () => {
  await env.DB.prepare("INSERT INTO follows (chat_id, fotmob, name) VALUES (?, 8633, 'Real Madrid')").bind(OWNER).run();
  const now = Date.parse("2026-12-03T00:30:00Z");
  assert.equal((await _test.maybeStartRun(env, now, false)).started, true);
  await post("/api/deliveries/queue", { jobs: [{ chat: OWNER, steps: [step("report", text(OWNER, "card")), step("link", text(OWNER, "link"))] }] });
  assert.equal((await _test.maybeStartRun(env, now, false)).started, false);
});

test("each team is fetched once an hour, however many follow it", async () => {
  for (const chat of ["42", "43"]) {
    await env.DB.prepare("INSERT INTO users (chat_id, name, status, created) VALUES (?, 'x', 'active', 0)").bind(chat).run();
  }
  for (const chat of [OWNER, "42", "43"]) {
    await env.DB.prepare("INSERT INTO follows (chat_id, fotmob, name) VALUES (?, 8633, 'Real Madrid')").bind(chat).run();
  }
  await _test.maybeStartRun(env, Date.parse("2026-12-03T00:30:00Z"), false);
  assert.equal(net.calls.filter((c) => c.url.includes("/teams?id=8633")).length, 1);
});
