// The reliability numbers and the public status page.
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { claim, finish } from "../src/deliveries.ts";
import { saveMatches } from "../src/history.ts";
import worker, { _test } from "../src/index.ts";
import { percentile, reliability } from "../src/metrics.ts";
import { MATCHES, makeCtx, makeEnv } from "./helpers.js";

const NOW = Date.parse("2026-11-26T12:00:00Z"), KEY = "20261124T2000-103", END = MATCHES[2].finished_at;
let env;
beforeEach(async () => {
  env = makeEnv();
  await _test.ensureSchema(env);
  await saveMatches(env, MATCHES);
  for (const id of ["1", "2", "3", "4"]) await env.DB.prepare("INSERT INTO users (chat_id, name, status, created) VALUES (?, 'x', 'active', 0)").bind(id).run();
});
async function deliver(chat, minutes, kind = "report") {
  const r = { match: KEY, chat, kind, item: "" };
  await claim(env, r, ["failed"], true, END + minutes * 60e3);
  await finish(env, r, true, "", END + minutes * 60e3);
}

test("percentile takes the nearest rank", () => {
  assert.equal(percentile([], 0.5), null);
  assert.equal(percentile([5], 0.95), 5);
  assert.equal(percentile([4, 1, 3, 2], 0.5), 2);
  assert.equal(percentile([...Array(100)].map((_, i) => i + 1), 0.95), 95);
});

test("the wait runs from full time to the first time a report arrived", async () => {
  await deliver("1", 10);
  await deliver("2", 20);
  await deliver("2", 300); // sent again with /report: the first time counts
  await deliver("3", 60);
  assert.deepEqual((await reliability(env, NOW)).minutes_after_full_time, { reports: 3, median: 20, p95: 60 });
});

test("reports asked for later, or matches from before someone joined, aren't waits", async () => {
  await deliver("1", 10);
  await deliver("2", 12 * 60);
  await env.DB.prepare("UPDATE users SET created = ? WHERE chat_id = '3'").bind(END + 60e3).run();
  await deliver("3", 90);
  assert.equal((await reliability(env, NOW)).minutes_after_full_time.reports, 1);
});

test("failed, stuck and dismissed messages all count against delivery", async () => {
  await deliver("1", 10);
  await deliver("2", 10);
  await claim(env, { match: KEY, chat: "3", kind: "report", item: "" }, ["failed"], false, END); // never marked
  const r4 = { match: KEY, chat: "4", kind: "report", item: "" };
  await claim(env, r4, ["failed"], false, END);
  await finish(env, r4, false, "blocked", END);
  const { messages, matches } = await reliability(env, NOW);
  assert.deepEqual([messages.sent, messages.not_delivered, messages.success_percent, matches], [2, 2, 50, 1]);
});

test("analysis costs come from bot.py, and a model without a known price isn't free", async () => {
  const post = (body) => worker.fetch(new Request("https://bot.example/api/analyses", { method: "POST", headers: { authorization: "Bearer api-key" }, body: JSON.stringify(body) }), env, makeCtx());
  const a = { match_key: KEY, focus: "8633", model: "m", seconds: 40, input_tokens: 1, cached_tokens: 0, output_tokens: 1, cost_usd: 0.004, tool_calls: 5, revised: true, unsupported_first: 2, dropped: 1 };
  assert.equal((await post(a)).status, 200);
  await post({ ...a, focus: "9885", cost_usd: null, unsupported_first: 0, dropped: 0, revised: false });
  assert.equal((await post({ ...a, match_key: "nope" })).status, 400);
  const got = (await reliability(env)).analysis;
  assert.deepEqual(got, { written: 2, average_cost_usd: 0.004, average_seconds: 40, sent_back_for_a_number: 1, points_dropped: 1 });
});

test("the page is public, names nobody, and says so when there's no data", async () => {
  await deliver("162853999", 10);
  const get = (path, init) => worker.fetch(new Request(`https://bot.example${path}`, init), env, makeCtx());
  const page = await get("/status"), html = await page.text(), json = await (await get("/status.json")).text();
  assert.equal(page.status, 200);
  assert.match(html, /no data yet/);
  assert.doesNotMatch(html + json, /162853999/);
  assert.equal((await get("/status", { method: "POST" })).status, 405);
});
