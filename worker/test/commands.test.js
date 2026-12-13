// The /last command, answered by the Worker from FotMob's team page.
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import worker, { _test } from "../src/index.js";
import { OWNER, fakeFetch, fixture, legacySchema, makeCtx, makeEnv, telegramUpdate } from "./helpers.js";

let env, net;
beforeEach(async () => {
  env = makeEnv();
  await legacySchema(env, _test.SCHEMA);
  await _test.ensureSchema(env);
  net = fakeFetch({ teams: { 8633: fixture("fotmob_team_8633.json") } });
  await env.DB.prepare("INSERT INTO users (chat_id, name, status, created) VALUES (?, 'owner', 'active', 0)").bind(OWNER).run();
});

async function say(text) {
  const ctx = makeCtx();
  await worker.fetch(telegramUpdate(env, { message: { message_id: 50, chat: { id: Number(OWNER), type: "private" }, from: { first_name: "Sam" }, text } }), env, ctx);
  await ctx.done();
  return net.telegram("sendMessage").filter((m) => String(m.chat_id) === OWNER);
}

const follow = (fotmob, name) => env.DB.prepare("INSERT INTO follows (chat_id, fotmob, name) VALUES (?, ?, ?)").bind(OWNER, fotmob, name).run();

test("/last gives the latest finished result, from the followed club's side, with a button for the full card", async () => {
  await follow(8633, "Real Madrid");
  const [answer] = await say("/last");
  // Juventus 1-0 Real Madrid: a loss for Real Madrid, though the home side won
  assert.match(answer.text, /^❌ <b>Juventus 1–0 Real Madrid<\/b>/);
  assert.match(answer.text, /Champions League/);
  assert.deepEqual(answer.reply_markup.inline_keyboard, [[{ text: "📊 Full card + highlights", callback_data: "report:4003" }]]);
});

test("/last still answers when the match details can't be fetched, just without the scorers", async () => {
  await follow(8633, "Real Madrid");
  const [answer] = await say("/last");
  assert.ok(net.calls.some((c) => c.url.includes("/matchDetails?matchId=4003")), "the details were asked for");
  assert.doesNotMatch(answer.text, /\n\n/);
});

test("/last without a followed team says how to follow one", async () => {
  const [answer] = await say("/last");
  assert.match(answer.text, /you don't follow a team yet/);
  assert.equal(net.dispatches().length, 0);
});
