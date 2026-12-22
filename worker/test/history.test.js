// The stored matches: saving them, the tools that read them, and the same tools over MCP.
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { TOOLS, runTool } from "../src/history.ts";
import worker, { _test } from "../src/index.ts";
import { MATCHES, makeCtx, makeEnv } from "./helpers.js";

let env;
const fetchWorker = (path, init = {}) => worker.fetch(new Request(`https://bot.example${path}`, init), env, makeCtx());
const api = (path, body) => fetchWorker(path, { method: body ? "POST" : "GET", headers: { authorization: "Bearer api-key" }, body: body && JSON.stringify(body) });
const run = async (name, args) => (await runTool(env, name, args)).text;

beforeEach(async () => {
  env = makeEnv({ MCP_API_KEY: "mcp-key" });
  await _test.ensureSchema(env);
  assert.deepEqual(await (await api("/api/matches", { matches: MATCHES })).json(), { stored: 3 });
});

test("matches are kept once, and bot.py can ask which there are", async () => {
  await api("/api/matches", { matches: MATCHES.slice(0, 1) }); // again: replaced, not doubled
  assert.deepEqual((await (await api("/api/matches/ids")).json()).ids.sort(), ["101", "102", "103"]);
  assert.equal(await env.DB.prepare("SELECT COUNT(*) AS n FROM team_matches").first("n"), 6);
});

test("a malformed match, or too many at once, is refused whole", async () => {
  assert.equal((await api("/api/matches", { matches: [MATCHES[0], { ...MATCHES[1], match_id: "x'; DROP" }] })).status, 400);
  assert.equal((await api("/api/matches", { matches: Array(21).fill(MATCHES[0]) })).status, 400);
  assert.equal((await api("/api/matches", { matches: [{ ...MATCHES[0], home: { name: "No id" } }] })).status, 400);
});

test("team_results: the record covers every match, the list only the newest", async () => {
  const out = await run("team_results", { team: "real madrid", limit: 1 });
  assert.match(out, /^Real Madrid: 3 matches, 1 won, 1 drawn, 1 lost, goals 7-4\./);
  assert.match(out, /24 Nov 2026 home v Juventus: 4-0, Champions League, xG 3\.00 v 0\.30 \[match 103\]/);
  assert.equal(out.split("\n").length, 2);
});

test("team_results: by opponent, dates, competition and highest stat", async () => {
  assert.match(await run("team_results", { team: "Real Madrid", opponent: "Barcelona" }), /1 match, 0 won, 0 drawn, 1 lost/);
  assert.match(await run("team_results", { team: "Real Madrid", since: "2026-10-04", until: "2026-10-25" }), /^Real Madrid: 1 match,/); // the last day counts
  assert.match(await run("team_results", { team: "Real Madrid", competition: "champions" }), /^Real Madrid: 1 match,/);
  assert.match((await run("team_results", { team: "Real Madrid", order_by: "shots" })).split("\n")[1], /Juventus.*shots 20/);
  assert.match((await run("team_results", { team: "Real Madrid", order_by: "biggest_loss" })).split("\n")[1], /Barcelona: 2-3/);
  assert.match((await run("team_results", { team: "Barcelona", order_by: "biggest_win" })).split("\n")[1], /Real Madrid: 3-2/);
  assert.equal(await run("team_results", { team: "Real Madrid", since: "2027-01-01" }), "No stored matches like that.");
});

test("stat_trend: averages by month, for and against", async () => {
  assert.equal(await run("stat_trend", { team: "Real Madrid", stat: "xg" }), [
    "Real Madrid, xg per match. All: for 2.00, against 1.17 (3 matches)",
    "Oct 2026: for 1.50, against 1.60 (2 matches)",
    "Nov 2026: for 3.00, against 0.30 (1 match)"].join("\n"));
  assert.match(await run("stat_trend", { team: "Real Madrid", stat: "possession", by: "match" }), /25 Oct 2026 away v Barcelona: for 42%, against 58%/);
  assert.match(await run("stat_trend", { team: "Real Madrid", stat: "goals" }), /All: for 2\.33, against 1\.33/);
  assert.equal(await run("stat_trend", { team: "Real Madrid", stat: "corners" }), "No stored matches with that stat."); // not recorded: no made-up zeros
});

test("match_details and compare_teams", async () => {
  const d = await run("match_details", { match_id: "102" });
  assert.match(d, /^Barcelona 3-2 Real Madrid\nLaLiga, Round 10, 25 Oct 2026\nGoals: 12' Vinícius Júnior \(Real Madrid\); 45\+2' Raphinha \(Barcelona, penalty\)\nPlayer of the match: Pedri/);
  assert.match(d, /possession: 58% \| 42%/);
  const c = await run("compare_teams", { team: "Real Madrid", other: "Barcelona", since: "2026-10-20" });
  assert.match(c, /^Real Madrid: 2 matches, 1 won, 0 drawn, 1 lost\. Per match: goals 3\.00 scored, 1\.50 conceded, xG against 1\.35, xg 2\.50/m);
  assert.match(c, /^Barcelona: 1 matches/m);
});

test("find_teams, and names that aren't exact", async () => {
  assert.match(await run("find_teams", { query: "madrid" }), /^2 teams:\nReal Madrid: 3 matches, 3 Oct 2026 to 24 Nov 2026/);
  assert.match(await run("team_results", { team: "Juve" }), /^Juventus: 1 match/);
  assert.match(await run("team_results", { team: "Madrid" }), /^Real Madrid/); // two fit: the one with more matches
});

test("bad arguments come back as something the model can act on", async () => {
  for (const [name, args, want] of [
    ["team_results", {}, /team is needed/],
    ["team_results", { team: "Arsenal" }, /no stored matches for "Arsenal"/],
    ["team_results", { team: "Real Madrid", since: "last month" }, /since must be a date/],
    ["team_results", { team: "Real Madrid", order_by: "xg; DROP TABLE users" }, /no stat/],
    ["team_results", { team: "Real Madrid", order_by: "constructor" }, /no stat constructor/],
    ["stat_trend", { team: "Real Madrid", stat: "vibes" }, /no stat vibes/],
    ["match_details", { match_id: "1 OR 1=1" }, /match_id must be/],
    ["team_results", ["Real Madrid"], /must be an object/],
    ["nope", {}, /no tool called nope/],
  ]) {
    const r = await runTool(env, name, args);
    assert.equal(r.error, true, name);
    assert.match(r.text, want);
  }
});

test("MCP: the official client lists the tools and calls them", async () => {
  const transport = new StreamableHTTPClientTransport(new URL("https://bot.example/mcp"), {
    requestInit: { headers: { authorization: "Bearer mcp-key" } },
    fetch: (url, init) => worker.fetch(new Request(url, init), env, makeCtx()),
  });
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(transport);
  assert.equal(client.getServerVersion().name, "futmorning");
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((t) => t.name), TOOLS.map((t) => t.name));
  assert.ok(tools.every((t) => t.annotations.readOnlyHint));
  const ok = await client.callTool({ name: "stat_trend", arguments: { team: "Real Madrid", stat: "xg" } });
  assert.match(ok.content[0].text, /Nov 2026: for 3\.00/);
  assert.equal((await client.callTool({ name: "team_results", arguments: { team: "Nobody" } })).isError, true);
  await assert.rejects(client.callTool({ name: "nope", arguments: {} }), /no tool called nope/);
  await client.close();
});

test("MCP: needs its key, is off without one, and refuses what isn't the protocol", async () => {
  const post = (body, headers = {}) => fetchWorker("/mcp", { method: "POST", headers: { authorization: "Bearer mcp-key", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) });
  const ping = { jsonrpc: "2.0", id: 1, method: "ping" };
  assert.deepEqual(await (await post(ping)).json(), { jsonrpc: "2.0", id: 1, result: {} });
  assert.equal((await post(ping, { authorization: "Bearer nope" })).status, 401);
  assert.equal((await post(ping, { authorization: "" })).status, 401);
  assert.equal((await post(ping, { origin: "https://evil.example" })).status, 403);
  assert.equal((await post(ping, { "mcp-protocol-version": "1999-01-01" })).status, 400);
  assert.equal((await post("{")).status, 400);
  assert.equal((await post([ping])).status, 400);
  assert.equal((await post({ ...ping, method: "resources/list" })).status, 200);
  assert.equal((await fetchWorker("/mcp", { headers: { authorization: "Bearer mcp-key" } })).status, 405);
  delete env.MCP_API_KEY;
  assert.equal((await post(ping, { authorization: "Bearer undefined" })).status, 404);
});

test("bot.py gets the teams' matches with both sides' xG, and only with good ids", async () => {
  const get = (q) => api(`/api/matches/teams?${q}`);
  const { matches } = await (await get(`ids=8633&since=${Date.parse("2026-10-20")}`)).json();
  assert.deepEqual(matches.map((m) => [m.match_id, m.home, m.goals_for, m.goals_against, m.xg, m.opponent_xg, m.status]), [["103", 1, 4, 0, 3, 0.3, "FT"], ["102", 0, 2, 3, 2, 2.4, "FT"]]);
  assert.equal((await (await get("ids=8633,8634")).json()).matches.length, 4);
  for (const q of ["", "ids=1;DROP", `ids=${Array(21).fill(1).join(",")}`]) assert.equal((await get(q)).status, 400);
  assert.equal((await fetchWorker("/api/matches/teams?ids=8633")).status, 403);
});
