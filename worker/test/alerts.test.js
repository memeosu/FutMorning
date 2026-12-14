import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import worker, { _test } from "../src/index.js";
import { OWNER, fakeFetch, fixture, makeCtx, makeEnv } from "./helpers.js";

let env;
beforeEach(async () => {
  env = makeEnv();
  await _test.ensureSchema(env);
  await env.DB.prepare("INSERT INTO users (chat_id, name, status, created) VALUES (?, 'owner', 'active', 0)").bind(OWNER).run();
  await env.DB.prepare("INSERT INTO follows (chat_id, fotmob, name) VALUES (?, 8633, 'Real Madrid')").bind(OWNER).run();
});

async function cron(when) {
  const ctx = makeCtx();
  await worker.scheduled({ cron: "5 * * * *", scheduledTime: when }, env, ctx);
  await ctx.done();
}

test("the owner hears when the hourly run can't start, once every 6 hours", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-03T00:30:00Z") }); // a report is due
  const net = fakeFetch({ teams: { 8633: fixture("primary_team_8633.json") }, github: 401 });
  await cron();
  const alerts = net.telegram("sendMessage").filter((m) => String(m.chat_id) === OWNER);
  assert.equal(alerts.length, 1);
  assert.match(alerts[0].text, /hourly check for reports to send failed/);
  assert.match(alerts[0].text, /GitHub POST .*dispatches returned 401/);

  t.mock.timers.tick(3600e3);
  await cron();
  assert.equal(net.telegram("sendMessage").length, 1, "not repeated within 6 hours");
  t.mock.timers.tick(6 * 3600e3);
  await _test.alertOwner(env, "the hourly check for reports to send", new Error("again"));
  assert.equal(net.telegram("sendMessage").length, 2);
});

test("an alert that can't be sent doesn't throw", async () => {
  globalThis.fetch = async () => { throw new Error("network down"); };
  assert.equal(await _test.alertOwner(env, "x", new Error("y")), false);
});
