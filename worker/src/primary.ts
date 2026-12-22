// Primary source: team pages, matches and team search.
//
// Primary source's data endpoints started refusing requests (HTTP 401) in December 2026; its
// pages carry the same data in their __NEXT_DATA__ script.

import type { ChatId, Fixture, FoundTeam, MatchPage, TeamPage } from "./types.ts";
import { tally } from "./usage.ts";
import { errorText, esc } from "./util.ts";

export const PRIMARY_API = "https://www.fotmob.com/api/data";

export const UA = "football-report/2.0";

// Primary source's data endpoints started refusing requests (HTTP 401) in December 2026; its
// pages carry the same data in their __NEXT_DATA__ script.
export const BROWSER_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36";

export async function primaryPage(path: string) {
  tally("primary");
  const r = await fetch(`https://www.fotmob.com${path}`, { headers: { "user-agent": BROWSER_UA, accept: "text/html" } });
  if (!r.ok) throw new Error(`www.fotmob.com${path} returned ${r.status}`);
  return r.text();
}

// The JSON object or array after "key": (the first one at or after `from`), decoded on its own.
export function jsonAt(text: string, key: string, from = 0): any {
  const i = text.indexOf(`"${key}":`, from);
  if (i < 0) return undefined;
  const start = i + key.length + 3;
  if (text[start] !== "{" && text[start] !== "[") return undefined;
  const re = /[{}[\]"]/g; // jump between brackets and quotes instead of reading every character
  re.lastIndex = start;
  let depth = 0;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const ch = m[0];
    if (ch === '"') { // to the closing quote, skipping escaped ones
      let end = m.index;
      for (;;) {
        end = text.indexOf('"', end + 1);
        if (end < 0) return undefined;
        let slashes = 0;
        while (text[end - 1 - slashes] === "\\") slashes++;
        if (slashes % 2 === 0) break;
      }
      re.lastIndex = end + 1;
    } else if (ch === "{" || ch === "[") depth++;
    else if (--depth === 0) return JSON.parse(text.slice(start, m.index + 1));
  }
  return undefined;
}

// Match data: the API, or the header (teams, scores, goals, cards) cut out of the match page.
export async function primaryMatch(id: ChatId): Promise<MatchPage> {
  return fetchJson<MatchPage>(`${PRIMARY_API}/matchDetails?matchId=${encodeURIComponent(id)}`).catch(async (e) => {
    if (!/ 40[13]$/.test(errorText(e))) throw e;
    const page = await primaryPage(`/match/${encodeURIComponent(id)}`);
    return { header: jsonAt(page, "header", page.indexOf('"pageProps":')) };
  });
}

export async function fetchJson<T>(url: string, init: RequestInit = {}): Promise<T> {
  if (url.includes("fotmob.com")) tally("primary");
  const r = await fetch(url, { ...init, headers: { "user-agent": UA, accept: "application/json", ...((init.headers as Record<string, string>) || {}) } });
  if (!r.ok) throw new Error(`${new URL(url).hostname} returned ${r.status}`);
  return r.json<T>();
}

// The data endpoints refused lately: go straight to the page, one request instead of two
// (the free plan allows 50 a run).
let refusedAt = 0;

// Cached for a few minutes, so many people asking costs the primary source one request.
export async function primaryTeam(id: ChatId, withTable = false): Promise<TeamPage> {
  const url = `${PRIMARY_API}/teams?id=${id}`;
  const cache = typeof caches === "undefined" ? null : caches.default; // Node, in the tests, has none;
  const key = new Request(url + (withTable ? "&with=table" : ""));
  const hit = cache && (await cache.match(key));
  if (hit) return hit.json<TeamPage>();
  const api = Date.now() - refusedAt < 3600e3 ? Promise.reject(new Error("refused 403")) : fetchJson<TeamPage>(url);
  const data = await api.catch(async (e) => {
    if (!/ 40[13]$/.test(errorText(e))) throw e;
    if (Date.now() - refusedAt >= 3600e3) refusedAt = Date.now();
    // the team page: only its fixtures (and tables for /table) are cut out and decoded,
    // since a Worker gets ~10 ms of CPU and the tables alone are ~270 KB
    const page = await primaryPage(`/teams/${id}`);
    const start = page.indexOf(`"team-${id}":`);
    if (start < 0) throw new Error("the primary source team page without data");
    return { fixtures: { allFixtures: jsonAt(page, "allFixtures", start) || {} },
      table: withTable ? jsonAt(page, "table", start) || [] : [] };
  });
  if (cache) {
    await cache.put(key, new Response(JSON.stringify(data), { headers: { "content-type": "application/json", "cache-control": "max-age=300" } }));
  }
  return data;
}

export async function searchTeam(term: string) {
  const groups = await fetchJson<{ suggestions?: FoundTeam[] }[]>(`${PRIMARY_API}/search/suggest?term=${encodeURIComponent(term)}`);
  const teams = groups.flatMap((g) => g.suggestions || []).filter((s) => s.type === "team");
  // the best match the primary source gives, preferring men's senior teams
  const plain = teams.filter((s) => !/\((W)\)|U\d\d|\bII\b|\bB$/.test(s.name));
  return plain[0] || teams[0] || null;
}

// Up to n different teams for a typed name, men's senior teams first.
export async function searchTeams(term: string, n = 3) {
  const groups = await fetchJson<{ suggestions?: FoundTeam[] }[]>(`${PRIMARY_API}/search/suggest?term=${encodeURIComponent(term)}`);
  const teams = groups.flatMap((g) => g.suggestions || []).filter((s) => s.type === "team")
    .filter((s, i, all) => all.findIndex((x) => x.id === s.id) === i);
  const plain = teams.filter((s) => !/\((W)\)|U\d\d|\bII\b|\bB$/.test(s.name));
  return [...plain, ...teams.filter((s) => !plain.includes(s))].slice(0, n);
}

export function fixtures(d: TeamPage | null): Fixture[] {
  return d?.fixtures?.allFixtures?.fixtures || [];
}

export function nextFixture(d: TeamPage | null) {
  const now = Date.now();
  return fixtures(d).find((f) => !f.status.finished && !f.status.cancelled && Date.parse(f.status.utcTime) > now - 3 * 3600e3) || null;
}

export function lastFixture(d: TeamPage | null) {
  const done = fixtures(d).filter((f) => f.status.finished);
  return done[done.length - 1] || null;
}

export function goalLines(details: MatchPage | null) {
  const ev = details?.header?.events || {};
  const lines: { t: number; s: string }[] = [];
  for (const key of ["homeTeamGoals", "awayTeamGoals"]) {
    for (const goals of Object.values(ev[key] || {})) {
      for (const g of goals) {
        if (g.isPenaltyShootoutEvent) continue;
        const min = g.overloadTime ? `${g.time}+${g.overloadTime}'` : `${g.time}'`;
        const tag = g.ownGoal ? " (OG)" : g.suffix ? ` (${g.suffix})` : "";
        lines.push({ t: g.time * 100 + (g.overloadTime || 0), s: `⚽ ${min} ${esc(g.fullName || g.nameStr)}${esc(tag)}` });
      }
    }
  }
  const reds = [...Object.values(ev.homeTeamRedCards || {}), ...Object.values(ev.awayTeamRedCards || {})].flat();
  for (const r of reds) lines.push({ t: r.time * 100, s: `🟥 ${r.time}' ${esc(r.fullName || r.nameStr)}` });
  return lines.sort((a, b) => a.t - b.t).map((l) => l.s);
}

export function leagueTable(d: TeamPage | null, teamId: number) {
  for (const entry of d?.table || []) {
    const data = entry.data;
    if (!data) continue;
    const tables = data.table ? [{ name: data.leagueName, table: data.table }] : (data.tables || []).map((x) => ({ name: `${data.leagueName} · ${x.leagueName}`, table: x.table }));
    for (const t of tables) {
      const rows = t.table?.all || [];
      if (rows.some((r) => r.id === teamId)) return { league: t.name || data.leagueName, rows };
    }
  }
  return null;
}
