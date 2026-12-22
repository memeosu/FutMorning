// Match history: every finished match a run builds is kept (POST /api/matches), and the tools
// that read it, which the MCP server (mcp.ts) offers. GET /api/matches/teams gives bot.py the
// teams' seasons for the line under each report.
//
// The tools only read, and only match data: nothing about the bot's users is reachable from
// them. Names of columns come from STATS, never from the caller, and every value is bound.

import { STATS, type Stat } from "./db.ts";
import type { Env } from "./types.ts";
import { DAY, norm } from "./util.ts";

// ------------------------------------------------------------------ saving ----

interface Side { id: number; name: string; score: number; stats?: Partial<Record<Stat, number>> }

export interface MatchRecord {
  match_id: string;
  kickoff: number;
  finished_at: number | null;
  league_id: number | null;
  league: string;
  round: string;
  status: string;
  pens: [number, number] | null;
  motm: string | null;
  home: Side;
  away: Side;
  goals: { minute: string; side: "home" | "away"; player: string; kind: "goal" | "pen" | "og" }[];
}

const isSide = (s: Side | undefined) => !!s && Number.isInteger(s.id) && typeof s.name === "string" && !!s.name && Number.isInteger(s.score);
const valid = (m: MatchRecord) => /^\d+$/.test(String(m?.match_id)) && Number.isInteger(m.kickoff) && isSide(m.home) && isSide(m.away);

export async function matchesApi(request: Request, env: Env, url: URL): Promise<Response> {
  if (url.pathname === "/api/matches/ids" && request.method === "GET") {
    const { results } = await env.DB.prepare("SELECT match_id FROM matches").all<{ match_id: string }>();
    return Response.json({ ids: results.map((r) => r.match_id) });
  }
  if (url.pathname === "/api/matches/teams" && request.method === "GET") {
    const ids = (url.searchParams.get("ids") || "").split(",").map(Number), since = Number(url.searchParams.get("since")) || 0;
    if (ids.length > 20 || !ids.every((id) => Number.isInteger(id) && id > 0)) return new Response("bad ids", { status: 400 });
    const { results } = await env.DB.prepare(
      "SELECT tm.team_id, tm.match_id, tm.home, tm.goals_for, tm.goals_against, tm.xg, o.xg AS opponent_xg, m.status FROM team_matches tm JOIN matches m ON m.match_id = tm.match_id " +
      `LEFT JOIN team_matches o ON o.match_id = tm.match_id AND o.team_id = tm.opponent_id WHERE tm.team_id IN (${ids.map(() => "?").join(", ")}) AND tm.kickoff >= ? ORDER BY tm.kickoff DESC`,
    ).bind(...ids, since).all();
    return Response.json({ matches: results });
  }
  if (url.pathname !== "/api/matches" || request.method !== "POST") return new Response("not found", { status: 404 });
  const { matches = [] } = await request.json<{ matches?: MatchRecord[] }>();
  if (!Array.isArray(matches) || matches.length > 20 || !matches.every(valid)) return new Response("bad matches", { status: 400 });
  await saveMatches(env, matches);
  return Response.json({ stored: matches.length });
}

export async function saveMatches(env: Env, matches: MatchRecord[], now = Date.now()) {
  if (!matches.length) return;
  const row = (m: MatchRecord, us: Side, them: Side, home: number) => env.DB.prepare(
    `INSERT OR REPLACE INTO team_matches (team_id, match_id, kickoff, team, opponent_id, opponent, home, goals_for, goals_against, ${STATS.join(", ")}) ` +
    `VALUES (${Array(9 + STATS.length).fill("?").join(", ")})`,
  ).bind(us.id, String(m.match_id), m.kickoff, us.name, them.id, them.name, home, us.score, them.score,
    ...STATS.map((s) => (Number.isFinite(us.stats?.[s]) ? us.stats![s]! : null)));
  await env.DB.batch(matches.flatMap((m) => [
    env.DB.prepare("INSERT OR REPLACE INTO matches (match_id, kickoff, finished_at, league_id, league, round, status, home_id, home, away_id, away, home_score, away_score, home_pens, away_pens, motm, goals, t) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .bind(String(m.match_id), m.kickoff, m.finished_at ?? null, m.league_id ?? null, m.league || "", m.round || "", m.status || "FT", m.home.id, m.home.name,
        m.away.id, m.away.name, m.home.score, m.away.score, m.pens?.[0] ?? null, m.pens?.[1] ?? null, m.motm ?? null, JSON.stringify(m.goals || []), now),
    row(m, m.home, m.away, 1),
    row(m, m.away, m.home, 0),
  ]));
}

// ------------------------------------------------------------------ the tools ----

export interface Tool {
  name: string;
  description: string;
  parameters: { type: "object"; properties: Record<string, unknown>; required?: string[] };
  run: (env: Env, args: Record<string, unknown>) => Promise<string>;
}

// A mistake in the arguments, told to the model so it can try again.
export class ToolError extends Error {}

const PERCENT: Stat[] = ["possession", "pass_accuracy"];
const DECIMAL: Stat[] = ["xg", "xg_open_play", "xg_set_play", "xg_non_penalty"];

const date = (ms: number) => new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", day: "numeric", month: "short", year: "numeric" }).format(new Date(ms));

function show(stat: Stat, v: number | null | undefined, average = false) {
  if (v === null || v === undefined) return "no data";
  if (PERCENT.includes(stat)) return `${average ? v.toFixed(1).replace(/\.0$/, "") : v}%`;
  return DECIMAL.includes(stat) ? v.toFixed(2) : average ? v.toFixed(1) : String(v);
}

function text(args: Record<string, unknown>, key: string): string {
  const v = args[key];
  if (v === undefined || v === null || v === "") return "";
  if (typeof v !== "string" || v.length > 80) throw new ToolError(`${key} must be a short text`);
  return v.trim();
}

function statArg(args: Record<string, unknown>, key: string): Stat | null {
  const v = text(args, key);
  if (!v) return null;
  if (!(STATS as readonly string[]).includes(v)) throw new ToolError(`no stat ${v}. Stats: goals, ${STATS.join(", ")}`);
  return v as Stat;
}

function dayArg(args: Record<string, unknown>, key: string): number | null {
  const v = text(args, key);
  if (!v) return null;
  const ms = /^\d{4}-\d{2}-\d{2}$/.test(v) ? Date.parse(`${v}T00:00:00Z`) : NaN;
  if (Number.isNaN(ms)) throw new ToolError(`${key} must be a date like 2026-10-01`);
  return ms;
}

const teamsOf = async (env: Env) => (await env.DB.prepare(
  "SELECT team_id AS id, MAX(team) AS name, COUNT(*) AS n, MIN(kickoff) AS first, MAX(kickoff) AS last FROM team_matches GROUP BY team_id ORDER BY n DESC",
).all<{ id: number; name: string; n: number; first: number; last: number }>()).results;

// The stored team a name means: its exact name first, then one containing it (most matches first).
async function team(env: Env, args: Record<string, unknown>, key = "team") {
  const name = text(args, key);
  if (!name) throw new ToolError(`${key} is needed`);
  const all = await teamsOf(env), want = norm(name);
  const hit = all.find((t) => norm(t.name) === want) || (want.length >= 3 ? all.find((t) => norm(t.name).includes(want) || (norm(t.name).length >= 4 && want.includes(norm(t.name)))) : undefined);
  if (!hit) throw new ToolError(`no stored matches for "${name}". Use find_teams to see which teams there are`);
  return hit;
}

// WHERE parts shared by the tools: dates and competition. m = matches, tm = team_matches
function filters(args: Record<string, unknown>) {
  const sql: string[] = [], bind: (string | number)[] = [];
  const since = dayArg(args, "since"), until = dayArg(args, "until"), comp = text(args, "competition");
  if (since !== null) { sql.push("tm.kickoff >= ?"); bind.push(since); }
  if (until !== null) { sql.push("tm.kickoff < ?"); bind.push(until + DAY); }
  if (comp) { sql.push("instr(lower(m.league), lower(?)) > 0"); bind.push(comp); }
  return { sql: sql.map((s) => ` AND ${s}`).join(""), bind };
}

const FILTERS = {
  since: { type: "string", description: "Only matches on or after this date, YYYY-MM-DD" },
  until: { type: "string", description: "Only matches on or before this date, YYYY-MM-DD" },
  competition: { type: "string", description: "Only this competition, e.g. LaLiga or Champions League" },
};
const TEAM = { type: "string", description: "Team name, e.g. Real Madrid" };

const record = (rows: { goals_for: number; goals_against: number }[]) => {
  const w = rows.filter((r) => r.goals_for > r.goals_against).length, l = rows.filter((r) => r.goals_for < r.goals_against).length;
  return `${w} won, ${rows.length - w - l} drawn, ${l} lost`;
};

const ORDERS: Record<string, string> = {
  biggest_win: "tm.goals_for - tm.goals_against DESC, tm.goals_for DESC, tm.kickoff DESC",
  biggest_loss: "tm.goals_for - tm.goals_against, tm.goals_against DESC, tm.kickoff DESC",
  goals: "tm.goals_for DESC, tm.kickoff DESC",
};

export const TOOLS: Tool[] = [
  {
    name: "find_teams",
    description: "Teams with stored matches, how many, and the dates they cover. Call it when unsure whether a team or period is there.",
    parameters: { type: "object", properties: { query: { type: "string", description: "Part of a name; leave out for the teams with most matches" } } },
    async run(env, args) {
      const q = norm(text(args, "query"));
      const all = (await teamsOf(env)).filter((t) => !q || norm(t.name).includes(q));
      if (!all.length) return q ? "No stored team by that name." : "No matches stored yet.";
      return [`${all.length} team${all.length === 1 ? "" : "s"}${all.length > 20 ? ", the first 20" : ""}:`,
        ...all.slice(0, 20).map((t) => `${t.name}: ${t.n} matches, ${date(t.first)} to ${date(t.last)}`)].join("\n");
    },
  },
  {
    name: "team_results",
    description: "A team's results, newest first, with its won/drawn/lost record over all matching matches. Name an opponent for the meetings between two teams. " +
      "order_by puts others first: biggest_win, biggest_loss, goals (most scored), or the highest value of a stat (e.g. their best xG).",
    parameters: {
      type: "object", required: ["team"],
      properties: { team: TEAM, opponent: { type: "string", description: "Only matches against this team" }, ...FILTERS, order_by: { type: "string", enum: [...Object.keys(ORDERS), ...STATS], description: "What to list first, if not the newest" },
        limit: { type: "integer", minimum: 1, maximum: 20, description: "How many to list (default 5)" } },
    },
    async run(env, args) {
      const t = await team(env, args), f = filters(args), order = text(args, "order_by");
      const by = Object.hasOwn(ORDERS, order) ? null : statArg(args, "order_by"), sort = (Object.hasOwn(ORDERS, order) && ORDERS[order]) || (by ? `tm.${by} DESC NULLS LAST, tm.kickoff DESC` : "tm.kickoff DESC");
      const opp = text(args, "opponent") ? await team(env, args, "opponent") : null;
      const { results } = await env.DB.prepare(
        `SELECT tm.*, m.league, m.round, m.status, o.xg AS opponent_xg${by ? `, tm.${by} AS stat` : ""} FROM team_matches tm JOIN matches m ON m.match_id = tm.match_id ` +
        "LEFT JOIN team_matches o ON o.match_id = tm.match_id AND o.team_id = tm.opponent_id " +
        `WHERE tm.team_id = ?${opp ? " AND tm.opponent_id = ?" : ""}${f.sql} ORDER BY ${sort}`,
      ).bind(t.id, ...(opp ? [opp.id] : []), ...f.bind).all<TeamMatch & { stat?: number | null }>();
      if (!results.length) return "No stored matches like that.";
      const n = Math.max(1, Math.min(20, Math.trunc(Number(args.limit)) || 5));
      return [`${t.name}: ${results.length} match${results.length === 1 ? "" : "es"}, ${record(results)}, goals ${sum(results, "goals_for")}-${sum(results, "goals_against")}.`,
        ...results.slice(0, n).map((r) => `${date(r.kickoff)} ${r.home ? "home" : "away"} v ${r.opponent}: ${r.goals_for}-${r.goals_against}${r.status === "FT" ? "" : ` (${r.status})`}, ${r.league}` +
          `${r.xg === null ? "" : `, xG ${show("xg", r.xg)} v ${show("xg", r.opponent_xg)}`}${by && by !== "xg" ? `, ${by} ${show(by, r.stat)}` : ""} [match ${r.match_id}]`)].join("\n");
    },
  },
  {
    name: "stat_trend",
    description: "How one stat of a team changed: the average by month, or match by match, for the team and against it (its opponents' value). Use it for 'has our xG improved'.",
    parameters: {
      type: "object", required: ["team", "stat"],
      properties: { team: TEAM, stat: { type: "string", enum: ["goals", ...STATS], description: "The stat; goals for goals scored and conceded" }, by: { type: "string", enum: ["month", "match"], description: "default month" }, ...FILTERS },
    },
    async run(env, args) {
      const t = await team(env, args), f = filters(args);
      const goals = text(args, "stat") === "goals", stat = goals ? null : statArg(args, "stat");
      if (!goals && !stat) throw new ToolError("stat is needed");
      const mine = goals ? "tm.goals_for" : `tm.${stat}`, theirs = goals ? "tm.goals_against" : `o.${stat}`;
      const { results } = await env.DB.prepare(
        `SELECT tm.kickoff, tm.opponent, tm.home, ${mine} AS mine, ${theirs} AS theirs FROM team_matches tm JOIN matches m ON m.match_id = tm.match_id ` +
        `LEFT JOIN team_matches o ON o.match_id = tm.match_id AND o.team_id = tm.opponent_id WHERE tm.team_id = ? AND ${mine} IS NOT NULL${f.sql} ORDER BY tm.kickoff`,
      ).bind(t.id, ...f.bind).all<{ kickoff: number; opponent: string; home: number; mine: number; theirs: number | null }>();
      if (!results.length) return "No stored matches with that stat.";
      const name = goals ? "goals" : stat!, say = (v: number | null, avg: boolean) => (goals ? (v === null ? "no data" : avg ? v.toFixed(2) : String(v)) : show(stat!, v, avg));
      const line = (rows: typeof results) => `for ${say(mean(rows.map((r) => r.mine)), true)}, against ${say(mean(rows.map((r) => r.theirs)), true)} (${rows.length} match${rows.length === 1 ? "" : "es"})`;
      const lines = [`${t.name}, ${name} per match. All: ${line(results)}`];
      if (text(args, "by") === "match") {
        lines.push(...results.slice(-20).map((r) => `${date(r.kickoff)} ${r.home ? "home" : "away"} v ${r.opponent}: for ${say(r.mine, false)}, against ${say(r.theirs, false)}`));
      } else {
        const months = new Map<string, typeof results>();
        for (const r of results) {
          const key = new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", month: "short", year: "numeric" }).format(new Date(r.kickoff));
          months.set(key, [...(months.get(key) ?? []), r]);
        }
        lines.push(...[...months].map(([k, rows]) => `${k}: ${line(rows)}`));
      }
      return lines.join("\n");
    },
  },
  {
    name: "match_details",
    description: "One match in full: score, goals, player of the match and every team stat. Take the match id from team_results.",
    parameters: { type: "object", required: ["match_id"], properties: { match_id: { type: "string", description: "e.g. 5868174" } } },
    async run(env, args) {
      const id = String(args.match_id ?? "");
      if (!/^\d{1,12}$/.test(id)) throw new ToolError("match_id must be the number team_results gives");
      const m = await env.DB.prepare("SELECT * FROM matches WHERE match_id = ?").bind(id).first<MatchRow>();
      if (!m) return "No stored match with that id.";
      const { results } = await env.DB.prepare("SELECT * FROM team_matches WHERE match_id = ? ORDER BY home DESC").bind(id).all<TeamMatch>();
      const [h, a] = results;
      const goals = (JSON.parse(m.goals) as MatchRecord["goals"]).map((g) => `${g.minute} ${g.player} (${g.side === "home" ? m.home : m.away}${g.kind === "pen" ? ", penalty" : g.kind === "og" ? ", own goal" : ""})`);
      return [`${m.home} ${m.home_score}-${m.away_score} ${m.away}${m.home_pens === null ? "" : `, ${m.home_pens}-${m.away_pens} on penalties`}${m.status === "AET" ? " after extra time" : ""}`,
        [m.league, m.round, date(m.kickoff)].filter(Boolean).join(", "),
        goals.length ? `Goals: ${goals.join("; ")}` : "No goals.", ...(m.motm ? [`Player of the match: ${m.motm}`] : []),
        `Stats (${m.home} | ${m.away}):`, ...STATS.filter((s) => h?.[s] != null || a?.[s] != null).map((s) => `${s}: ${show(s, h?.[s])} | ${show(s, a?.[s])}`)].join("\n");
    },
  },
  {
    name: "compare_teams",
    description: "Two teams side by side over the same period: record, and their averages per match for goals and the main stats.",
    parameters: { type: "object", required: ["team", "other"], properties: { team: TEAM, other: { type: "string", description: "The team to compare with" }, ...FILTERS } },
    async run(env, args) {
      const sides = [await team(env, args), await team(env, args, "other")], f = filters(args);
      const main: Stat[] = ["xg", "possession", "shots", "shots_on_target", "big_chances", "touches_box", "pass_accuracy", "duels_won"];
      const { results } = await env.DB.prepare(
        "SELECT tm.*, o.xg AS opponent_xg FROM team_matches tm JOIN matches m ON m.match_id = tm.match_id LEFT JOIN team_matches o ON o.match_id = tm.match_id AND o.team_id = tm.opponent_id " +
        `WHERE tm.team_id IN (?, ?)${f.sql}`,
      ).bind(sides[0]!.id, sides[1]!.id, ...f.bind).all<TeamMatch>();
      return sides.map((t) => {
        const rows = results.filter((r) => r.team_id === t.id);
        if (!rows.length) return `${t.name}: no stored matches in that period.`;
        const avg = (k: "goals_for" | "goals_against") => mean(rows.map((r) => r[k]))!.toFixed(2);
        return `${t.name}: ${rows.length} matches, ${record(rows)}. Per match: goals ${avg("goals_for")} scored, ${avg("goals_against")} conceded, xG against ${show("xg", mean(rows.map((r) => r.opponent_xg ?? null)))}, ` +
          main.map((s) => `${s} ${show(s, mean(rows.map((r) => r[s])), true)}`).join(", ");
      }).join("\n");
    },
  },
];

type TeamMatch = { team_id: number; match_id: string; kickoff: number; team: string; opponent_id: number; opponent: string; home: number; goals_for: number; goals_against: number;
  league: string; round: string; status: string; opponent_xg?: number | null } & Record<Stat, number | null>;

interface MatchRow {
  match_id: string; kickoff: number; league: string; round: string; status: string; home: string; away: string;
  home_score: number; away_score: number; home_pens: number | null; away_pens: number | null; motm: string | null; goals: string;
}

const sum = (rows: TeamMatch[], k: "goals_for" | "goals_against") => rows.reduce((n, r) => n + r[k], 0);

function mean(values: (number | null)[]): number | null {
  const v = values.filter((x): x is number => x !== null);
  return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
}

// Runs a tool by name. A bad call comes back as text the model can act on, never as a throw.
export async function runTool(env: Env, name: string, args: unknown): Promise<{ text: string; error: boolean }> {
  const tool = TOOLS.find((t) => t.name === name);
  if (!tool) return { text: `no tool called ${name}`, error: true };
  if (args !== undefined && (typeof args !== "object" || args === null || Array.isArray(args))) return { text: "the arguments must be an object", error: true };
  try {
    return { text: await tool.run(env, (args ?? {}) as Record<string, unknown>), error: false };
  } catch (e) {
    if (e instanceof ToolError) return { text: e.message, error: true };
    console.log(`tool ${name} failed:`, e instanceof Error ? e.stack : e);
    return { text: "that lookup failed", error: true };
  }
}
