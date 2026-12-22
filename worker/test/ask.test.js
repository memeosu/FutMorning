// /ask with a scripted model: what it's shown, the number check, the limits, and failures.
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { saveMatches } from "../src/history.ts";
import worker, { _test } from "../src/index.ts";
import { MATCHES, OWNER, fakeFetch, makeCtx, makeEnv, telegramUpdate } from "./helpers.js";

let env, net, replies, seen, queued;
const says = (content) => ({ role: "assistant", content });
const looks = (name, args) => ({ role: "assistant", content: null, reasoning_content: "hm", tool_calls: [{ id: `c${replies.length}`, type: "function", function: { name, arguments: typeof args === "string" ? args : JSON.stringify(args) } }] });
const TREND = () => looks("stat_trend", { team: "Real Madrid", stat: "xg" });

beforeEach(async () => {
  queued = [];
  env = makeEnv({ DEEPSEEK_API_KEY: "k", RETRY_SCALE: "0", MAX_ASKS: "2", DELIVERIES: { send: async (body) => queued.push(body) } });
  await _test.ensureSchema(env);
  await saveMatches(env, MATCHES);
  for (const id of [OWNER, "7"]) await env.DB.prepare("INSERT INTO users (chat_id, name, status, created) VALUES (?, 'Sam', 'active', 0)").bind(id).run();
  await env.DB.prepare("INSERT INTO follows (chat_id, fotmob, name) VALUES ('7', 8633, 'Real Madrid')").run();
  net = fakeFetch();
  replies = []; seen = [];
  const telegram = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (!/^https:\/\/(api\.deepseek|generativelanguage\.googleapis)\.com\//.test(url)) return telegram(url, init);
    seen.push({ ...JSON.parse(init.body), url, key: init.headers.authorization });
    const next = replies.shift();
    return typeof next === "number" ? new Response("busy", { status: next }) : Response.json({ choices: [{ message: next }], usage: { prompt_tokens: 100, completion_tokens: 10 } });
  };
});

async function say(chat, text) {
  const ctx = makeCtx();
  await worker.fetch(telegramUpdate(env, { message: { message_id: 5, chat: { id: Number(chat), type: "private" }, from: { first_name: "Sam" }, text } }), env, ctx);
  await ctx.done();
}
async function consume() { // the queue hands the Worker what /ask put on it
  const acked = [];
  for (const body of queued.splice(0)) await worker.queue({ queue: "football-report-deliveries", messages: [{ body, attempts: 1, ack: () => acked.push(body), retry: () => assert.fail("retried") }] }, env);
  return acked.length;
}
const sent = () => net.telegram("sendMessage").map((m) => m.text);

test("a question is looked up and answered in the chat", async () => {
  await say("7", "/ask how has our xG changed?");
  assert.deepEqual(sent(), []); // the webhook only queues it
  replies = [TREND(), says("Up: 1.50 a match in Oct 2026, 3.00 in Nov 2026 <1 match>.")];
  assert.equal(await consume(), 1);
  assert.deepEqual(sent(), ["Up: 1.50 a match in Oct 2026, 3.00 in Nov 2026 &lt;1 match&gt;."]);
  assert.match(seen[0].messages[0].content, /follows: Real Madrid\./);
  assert.match(seen[1].messages.at(-1).content, /Oct 2026: for 1\.50/);
  assert.equal(seen[1].messages.at(-2).reasoning_content, "hm"); // the model's own message goes back as it came
  assert.doesNotMatch(JSON.stringify(seen), /Sam|"7"/); // nothing about the person but their teams
  assert.equal(await env.DB.prepare("SELECT n FROM usage WHERE key = 'ask_tokens_in'").first("n"), 200);
});

test("a number the tools never gave is sent back once, then pointed out", async () => {
  await say("7", "/ask our xG?");
  replies = [TREND(), says("It was 2.75."), says("It was 2.00.")];
  await consume();
  assert.match(seen[2].messages.at(-1).content, /aren't in what the tools returned: 2\.75/);
  assert.deepEqual(sent(), ["It was 2.00."]);

  await say("7", "/ask our xG?");
  replies = [TREND(), says("It was 2.75."), says("Still 2.75.")];
  await consume();
  assert.match(sent().at(-1), /^Still 2\.75\.\n\n<i>⚠️ Not found in the match data: 2\.75<\/i>$/);
});

test("a wrong tool call is explained to the model, and lookups stop after six rounds", async () => {
  await say("7", "/ask our xG?");
  replies = [looks("stat_trend", "{bad json"), ...Array(5).fill(0).map(TREND), says("2.00.")];
  await consume();
  assert.match(seen[1].messages.at(-1).content, /arguments must be an object/);
  assert.deepEqual(seen.map((s) => s.tool_choice), [...Array(6).fill("auto"), "none"]);
  assert.deepEqual(sent(), ["2.00."]);
});

test("the model failing gives an apology, not silence or a retry", async () => {
  await say("7", "/ask our xG?");
  replies = [503, 503, 429, 503]; // the first try and three more
  assert.equal(await consume(), 1);
  assert.match(sent()[0], /couldn't work that one out/);
});

test("a busy model is tried again", async () => {
  await say("7", "/ask our xG?");
  replies = [503, 429, TREND(), says("2.00.")];
  await consume();
  assert.deepEqual(sent(), ["2.00."]);
});

test("with a Gemini key Google's model answers, its signatures go back, and people are told once", async () => {
  env.GEMINI_API_KEY = "g";
  const signed = TREND();
  signed.tool_calls[0].extra_content = { google: { thought_signature: "sig" } };
  await say("7", "/ask our xG?");
  replies = [signed, says("2.00.")];
  await consume();
  assert.match(seen[0].url, /^https:\/\/generativelanguage\.googleapis\.com\/v1beta\/openai\/chat\/completions$/);
  assert.deepEqual([seen[0].key, seen[0].model], ["Bearer g", "gemini-3.5-flash-lite"]);
  assert.equal(seen[1].messages[2].tool_calls[0].extra_content.google.thought_signature, "sig");
  assert.match(sent()[0], /Google may use them/);
  await say("7", "/ask our xG?");
  assert.equal(sent().filter((t) => /Google may use them/.test(t)).length, 1);
});

test("each person has a number of questions a day; the owner doesn't", async () => {
  for (let i = 0; i < 3; i++) await say("7", "/ask our xG?");
  assert.equal(queued.length, 2);
  assert.match(sent().at(-1), /today's 2 questions/);
  await env.DB.prepare("UPDATE users SET asks_day = '2020-01-01' WHERE chat_id = '7'").run();
  await say("7", "/ask our xG?"); // another day
  for (let i = 0; i < 3; i++) await say(OWNER, "/ask our xG?");
  assert.equal(queued.length, 6);
});

test("a message ending in a question mark is a question; other text and strangers aren't", async () => {
  await say("7", "who won the clasico?");
  assert.equal(queued.length, 1);
  await say("7", "thanks");
  await say("99", "who won the clasico?");
  await say("7", `/ask ${"x".repeat(301)}`);
  await say("7", "/ask");
  assert.equal(queued.length, 1);
  assert.equal(await env.DB.prepare("SELECT asks_count FROM users WHERE chat_id = '7'").first("asks_count"), 1);
  delete env.DEEPSEEK_API_KEY;
  await say("7", "/ask our xG?");
  assert.match(sent().at(-1), /aren't switched on/);
});
