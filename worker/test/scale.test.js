// The free plan's limits with every place taken: 50 requests and 50 database queries a run
// (a batch counts as one). Queries are counted as D1 does.
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import worker, { _test } from "../src/index.ts";
import { TEAMS_PER_CHECK } from "../src/runs.ts";
import { fakeFetch, makeCtx, makeEnv } from "./helpers.js";

const PEOPLE = 30, KO = Date.parse("2026-12-05T20:00:00Z"), H = 3600e3;
let env, queries, finished;

const page = (id) => ({ fixtures: { allFixtures: { fixtures: [{
  id: 5000 + id, home: { id, name: `Team ${id}`, score: 1 }, away: { id: 1, name: "Other", score: 0 }, opponent: { id: 1, name: "Other" },
  status: { utcTime: new Date(KO).toISOString(), finished: finished.has(id) },
}] } }, table: [] });

beforeEach(async () => {
  finished = new Set();
  env = makeEnv({ MAX_USERS: String(PEOPLE) });
  await _test.ensureSchema(env);
  for (let i = 1; i <= PEOPLE; i++) {
    await env.DB.prepare("INSERT INTO users (chat_id, name, status, created) VALUES (?, 'x', 'active', 0)").bind(String(i)).run();
    await env.DB.prepare("INSERT INTO follows (chat_id, fotmob, name) VALUES (?, ?, 'T')").bind(String(i), 100 + i).run(); // 30 different teams
  }
  queries = 0;
  const db = env.DB, counted = (s) => ({ ...s, bind: (...a) => counted(s.bind(...a)), ...Object.fromEntries(["first", "all", "run"].map((k) => [k, function (...a) { queries++; return s[k].apply(this, a); }])), raw: s });
  env.DB = { prepare: (sql) => counted(db.prepare(sql)), batch: (list) => { queries++; return db.batch(list.map((s) => ({ run: () => s.raw.run.call(s) }))); } };
});

function network() {
  const net = fakeFetch({ teams: Object.fromEntries([...Array(PEOPLE)].map((_, i) => [101 + i, page(101 + i)])) });
  return net;
}

test("the hourly check stays inside the limits, and still finds every match", async () => {
  // quiet hours before kickoff: every team gets looked at, a few an hour
  for (let h = 5; h >= 1; h--) {
    queries = 0;
    const net = network(), r = await _test.maybeStartRun(env, KO - h * H, false);
    assert.equal(r.pending.length, 0);
    assert.ok(net.calls.length <= TEAMS_PER_CHECK, `${net.calls.length} requests`);
    assert.ok(queries <= 15, `${queries} queries`);
  }
  // all 30 end in the same hour: the ones loaded are checked, the rest left for the run to check
  for (let id = 101; id <= 130; id++) finished.add(id);
  queries = 0;
  const net = network(), r = await _test.maybeStartRun(env, KO + 2 * H, false);
  assert.equal(r.started, true);
  assert.equal(r.pending.length, PEOPLE);
  assert.ok(net.calls.length <= TEAMS_PER_CHECK && queries <= 15);
});

test("a match still being played starts no run", async () => {
  for (let h = 5; h >= 1; h--) { network(); await _test.maybeStartRun(env, KO - h * H, false); }
  await env.DB.prepare("DELETE FROM users WHERE chat_id <> '1'").run();
  network();
  assert.equal((await _test.maybeStartRun(env, KO + 2 * H, false)).started, false);
  finished.add(101);
  network();
  assert.equal((await _test.maybeStartRun(env, KO + 3 * H, false)).started, true);
});

test("clearing everyone's chat in the same hour stays inside the limits", async () => {
  const now = Date.parse("2026-12-05T22:55:00Z"); // 06:55 in Singapore
  for (let i = 1; i <= PEOPLE; i++) await env.DB.prepare("INSERT INTO messages (chat_id, message_id, t) VALUES (?, ?, ?), (?, ?, ?)").bind(String(i), i, now - 20 * H, String(i), 100 + i, now - H).run();
  queries = 0;
  const net = network();
  await _test.clearOld(env, now);
  assert.equal(net.telegram("deleteMessages").length, PEOPLE);
  assert.deepEqual(net.telegram("deleteMessages")[0].message_ids, [1]); // today's stays
  assert.ok(queries <= 10, `${queries} queries`);
  assert.equal(await env.DB.prepare("SELECT COUNT(*) AS n FROM messages").first("n"), PEOPLE);
});

test("everything the hourly jobs do fits in one run", async () => {
  for (const cron of ["5 * * * *", "55 * * * *"]) {
    queries = 0;
    const net = network(), ctx = makeCtx();
    await worker.scheduled({ cron }, env, ctx);
    await ctx.done();
    assert.ok(queries <= 45, `${cron}: ${queries} queries`);
    assert.ok(net.calls.length <= 45, `${cron}: ${net.calls.length} requests`);
  }
});
