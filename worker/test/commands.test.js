// The commands people type: /last, /next, /table, /follow, /unfollow, /timezone and /window,
// answered by the Worker from the primary source (faked) and the database.
import assert from "node:assert/strict";
import { afterEach, beforeEach, mock, test } from "node:test";
import worker, { _test } from "../src/index.js";
import { OWNER, fakeFetch, fixture, legacySchema, makeCtx, makeEnv, telegramUpdate } from "./helpers.js";

const NOW = Date.parse("2026-12-08T00:00:00Z"); // 08:00 in Singapore, a Tuesday
let env, net, searches;

beforeEach(async () => {
  mock.method(Date, "now", () => NOW);
  env = makeEnv();
  await legacySchema(env, _test.SCHEMA);
  await _test.ensureSchema(env);
  net = fakeFetch({ teams: { 8633: fixture("primary_team_8633.json") } });
  // The // source's team search, on top of the shared fake
  searches = {
    liverpool: [{ type: "team", id: 9999, name: "Liverpool (W)" }, { type: "team", id: 8650, name: "Liverpool", leagueName: "Premier League" }],
    barcelona: [{ type: "team", id: 8634, name: "Barcelona", leagueName: "LaLiga" }],
  };
  const base = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const term = String(input).match(/search\/suggest\?term=([^&]+)/);
    if (term) return Response.json([{ suggestions: searches[decodeURIComponent(term[1]).toLowerCase()] || [] }]);
    return base(input, init);
  };
  await addUser(OWNER);
});

afterEach(() => mock.restoreAll());

const addUser = (chat, tz = "Asia/Singapore") =>
  env.DB.prepare("INSERT INTO users (chat_id, name, status, tz, created) VALUES (?, 'Sam', 'active', ?, 0)").bind(chat, tz).run();
const follow = (teamId, name, chat = OWNER) =>
  env.DB.prepare("INSERT INTO follows (chat_id, fotmob, name) VALUES (?, ?, ?)").bind(chat, teamId, name).run();
const follows = (chat = OWNER) =>
  env.DB.prepare("SELECT fotmob, name FROM follows WHERE chat_id = ? ORDER BY rowid").bind(chat).all().then((r) => r.results.map((x) => x.name));
const userRow = (chat = OWNER) => env.DB.prepare("SELECT * FROM users WHERE chat_id = ?").bind(chat).first();
const picture = (key) => env.DB.prepare("INSERT INTO images (key, id, title, pos, png, t, sig) VALUES (?, 'pic1', '', 0, x'00', 0, 'old')").bind(key).run();
const pictures = () => env.DB.prepare("SELECT key FROM images").all().then((r) => r.results.map((x) => x.key));

async function say(text, chat = OWNER) {
  const before = net.calls.length;
  const ctx = makeCtx();
  await worker.fetch(telegramUpdate(env, { message: { message_id: 50, chat: { id: Number(chat), type: "private" }, from: { first_name: "Sam" }, text } }), env, ctx);
  await ctx.done();
  return net.calls.slice(before).filter((c) => /\/(sendMessage|sendPhoto)$/.test(c.url)).map((c) => c.body);
}

// --- /last ------------------------------------------------------------------------------------------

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

// --- /next ------------------------------------------------------------------------------------------

test("/next names the next match and says it comes as soon as it's over", async () => {
  await follow(8633, "Real Madrid");
  const [answer] = await say("/next");
  // Girona v Real Madrid (7 Dec) is over; Real Madrid v Olympiacos is 9 Dec 20:00 UTC, 04:00 in Singapore
  assert.match(answer.text, /📅 <b>Real Madrid<\/b> v Olympiacos \(H\)/);
  assert.match(answer.text, /in 1d 20h · Champions League/);
  assert.match(answer.text, /📬 Card and highlights as soon as it's over/);
});

test("/next with a time window promises the report by its end, or says it's outside", async () => {
  await env.DB.prepare("UPDATE users SET window_on = 1 WHERE chat_id = ?").bind(OWNER).run();
  await follow(8633, "Real Madrid");
  assert.match((await say("/next"))[0].text, /🌅 Report and highlights by 08:00/);
  await env.DB.prepare("UPDATE users SET tz = 'Europe/London' WHERE chat_id = ?").bind(OWNER).run(); // 20:00 in London
  const [answer] = await say("/next");
  assert.match(answer.text, /💤 Outside your time window: not sent/);
  assert.doesNotMatch(answer.text, /🌅/);
});

test("/next without a picture answers in text and asks for one to be drawn", async () => {
  await follow(8633, "Real Madrid");
  const [answer] = await say("/next");
  assert.deepEqual(net.dispatches(), [{ ref: "main", inputs: { refresh: "true" } }]);
  assert.match(answer.text, /The picture is being updated/);
});

test("/next sends the stored picture when the primary source can't say whether it's current", async () => {
  await follow(4242, "Nobody FC"); // the primary source has no page for this team in the fake
  await picture(`next:${OWNER}`);
  const answers = await say("/next");
  assert.equal(answers.length, 1);
  assert.match(answers[0].photo, /\/img\/pic1\.png/);
  assert.equal(net.dispatches().length, 0);
});

test("/next for a team someone doesn't follow makes no promise", async () => {
  await follow(8634, "Barcelona");
  searches["real madrid"] = [{ type: "team", id: 8633, name: "Real Madrid" }];
  const [answer] = await say("/next Real Madrid");
  assert.match(answer.text, /Olympiacos/);
  assert.doesNotMatch(answer.text, /🌅/);
});

// --- /table -----------------------------------------------------------------------------------------

test("/table shows the league, and other competitions still being played, with the club marked", async () => {
  await follow(8633, "Real Madrid");
  const answers = await say("/table");
  const tables = answers.filter((a) => a.text.startsWith("🏆"));
  // the Copa del Rey tie was a month ago, so that table is left out
  assert.deepEqual(tables.map((t) => t.text.split("\n")[0]), ["🏆 <b>LaLiga</b>", "🏆 <b>Champions League · League phase</b>"]);
  assert.match(tables[0].text, /▶ 1 Real Madrid {3}15 \+22 {2}38/);
  assert.match(tables[0].text, / {2}2 Barcelona/); // not marked
});

test("/table with two teams asks which, without an 'all' button", async () => {
  await follow(8633, "Real Madrid");
  await follow(8634, "Barcelona");
  const [ask] = await say("/table");
  assert.match(ask.text, /Table for which team\?/);
  assert.deepEqual(ask.reply_markup.inline_keyboard, [[
    { text: "Real Madrid", callback_data: "pick:table:8633" }, { text: "Barcelona", callback_data: "pick:table:8634" },
  ]]);
});

// --- /follow and /unfollow --------------------------------------------------------------------------

test("/follow picks the men's senior team and drops the old pictures", async () => {
  await picture(`next:${OWNER}`);
  const [answer] = await say("/follow Liverpool");
  assert.match(answer.text, /✅ Now following <b>Liverpool<\/b> \(Premier League\)/);
  assert.deepEqual(await follows(), ["Liverpool"]);
  assert.deepEqual(await pictures(), []);
});

test("/follow twice keeps one row", async () => {
  await say("/follow Liverpool");
  const [answer] = await say("/follow Liverpool");
  assert.match(answer.text, /Already following/);
  assert.deepEqual(await follows(), ["Liverpool"]);
});

test("/follow an unknown team says so and changes nothing", async () => {
  const [answer] = await say("/follow Nowhere Rovers");
  assert.match(answer.text, /Couldn't find a team called "Nowhere Rovers"/);
  assert.deepEqual(await follows(), []);
});

test("/follow stops at the team limit for everyone but the owner", async () => {
  env.MAX_TEAMS = "1";
  await addUser("42");
  await follow(8633, "Real Madrid", "42");
  const [answer] = await say("/follow Liverpool", "42");
  assert.match(answer.text, /You can follow up to 1 teams/);
  assert.deepEqual(await follows("42"), ["Real Madrid"]);
  await follow(8633, "Real Madrid");
  await say("/follow Liverpool"); // the owner
  assert.deepEqual(await follows(), ["Real Madrid", "Liverpool"]);
});

test("/follow reuses a YouTube channel someone else set for the same club", async () => {
  await addUser("42");
  await env.DB.prepare("INSERT INTO follows (chat_id, fotmob, name, youtube) VALUES ('42', 8650, 'Liverpool', '[\"UCliv\"]')").run();
  await say("/follow Liverpool");
  const row = await env.DB.prepare("SELECT youtube FROM follows WHERE chat_id = ?").bind(OWNER).first();
  assert.equal(row.youtube, '["UCliv"]');
});

test("/unfollow drops the team by name, in any case, and leaves the others", async () => {
  await follow(8633, "Real Madrid");
  await follow(8634, "Barcelona");
  await picture(`table:${OWNER}:87`);
  const [answer] = await say("/unfollow barcelona");
  assert.match(answer.text, /Stopped following <b>Barcelona<\/b>/);
  assert.deepEqual(await follows(), ["Real Madrid"]);
  assert.deepEqual(await pictures(), []);
});

test("/unfollow a team someone doesn't follow changes nothing", async () => {
  await follow(8633, "Real Madrid");
  const [answer] = await say("/unfollow Arsenal");
  assert.match(answer.text, /You don't follow "Arsenal"/);
  assert.deepEqual(await follows(), ["Real Madrid"]);
});

// --- /timezone and /window --------------------------------------------------------------------------

test("/timezone finds the zone from a city and drops the old pictures", async () => {
  await picture(`next:${OWNER}`);
  const [answer] = await say("/timezone London");
  assert.match(answer.text, /Time zone set to <b>Europe\/London<\/b>/);
  assert.equal((await userRow()).tz, "Europe/London");
  assert.deepEqual(await pictures(), []);
});

test("/timezone with an unknown place keeps the old zone", async () => {
  const [answer] = await say("/timezone Atlantis");
  assert.match(answer.text, /I don't know "Atlantis"/);
  assert.equal((await userRow()).tz, "Asia/Singapore");
});

test("/window alone says every match is sent, and how to set a window", async () => {
  const [answer] = await say("/window");
  assert.match(answer.text, /You get every match of your teams/);
  assert.match(answer.text, /\/window 01:00-08:00/);
});

test("/window accepts the ways people write a time range, and turns the window on", async () => {
  for (const [typed, start, end] of [["2-9", null, null], ["2:00-9:00", "02:00", "09:00"], ["0530 to 1100", "05:30", "11:00"], ["06.00–07.00", "06:00", "07:00"]]) {
    await env.DB.prepare("UPDATE users SET window_start = '01:00', window_end = '08:00', window_on = 0 WHERE chat_id = ?").bind(OWNER).run();
    await say(`/window ${typed}`);
    const u = await userRow();
    assert.deepEqual([u.window_start, u.window_end, u.window_on], start ? [start, end, 1] : ["01:00", "08:00", 0], typed);
  }
});

test("/window refuses a range that's backwards, under an hour or not a time", async () => {
  for (const typed of ["08:00-07:00", "07:30-08:00", "24:00-25:00", "07:60-09:00"]) {
    const [answer] = await say(`/window ${typed}`);
    assert.match(answer.text, /at least an hour within one day/, typed);
  }
  const u = await userRow();
  assert.deepEqual([u.window_start, u.window_end, u.window_on], ["01:00", "08:00", 0]);
});

test("/window with one on shows it, and /window off goes back to every match", async () => {
  await say("/window 02:00-09:00");
  assert.match((await say("/window"))[0].text, /Your time window: kickoffs <b>02:00–09:00<\/b>/);
  assert.match((await say("/teams"))[0].text, /Time window<\/b>: kickoffs 02:00–09:00/);
  const [off] = await say("/window off");
  assert.match(off.text, /Time window off: you get every match/);
  const u = await userRow();
  assert.deepEqual([u.window_start, u.window_end, u.window_on], ["02:00", "09:00", 0]); // the hours are kept for next time
  assert.match((await say("/teams"))[0].text, /Every match: the card and highlights/);
});

test("/timezone mentions the window only when there is one", async () => {
  assert.match((await say("/timezone London"))[0].text, /Kickoff times are shown in it/);
  await say("/window 01:00-08:00");
  assert.match((await say("/timezone Tokyo"))[0].text, /Reports for kickoffs 01:00–08:00 your time arrive by 08:00/);
});

