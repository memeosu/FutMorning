// Backup-source team ids, used by bot.py for fixtures and a backup report.

import { fetchJson, searchTeam } from "./primary.js";
import { norm } from "./util.js";

// Follows saved without a backup-source id (an older lookup failed): try a few each hour.
export async function fillBackupIds(env, max = 5) {
  const { results } = await env.DB.prepare("SELECT DISTINCT fotmob, name FROM follows WHERE espn IS NULL LIMIT ?").bind(max).all();
  for (const f of results) {
    try {
      const team = await searchTeam(f.name);
      const backupId = await backupTeamId(f.name, Number(team?.id) === f.fotmob ? team.leagueName : null);
      if (backupId != null) await env.DB.prepare("UPDATE follows SET espn = ? WHERE fotmob = ? AND espn IS NULL").bind(backupId, f.fotmob).run();
    } catch (e) {
      console.log("the backup source id for", f.name, "failed:", e.message);
    }
  }
}

// The backup source's team search, ranked so the club in the same league wins (the primary source "LaLiga"
// is the backup source "LALIGA", "Bundesliga" is "German Bundesliga"). No league match and no
// exact name: no backup source id, rather than another club's (Inter Miami for Inter).
export const BACKUP_SEARCH = ["https://site.api.espn.com/apis/search/v2", "https://site.web.api.espn.com/apis/search/v2"];

export async function backupSearch(query) {
  let last;
  for (const base of BACKUP_SEARCH) {
    try {
      const j = await fetchJson(`${base}?query=${encodeURIComponent(query)}&limit=10&type=team`);
      return (j.results || []).flatMap((r) => r.contents || []).filter((c) => c.type === "team" && c.sport === "soccer");
    } catch (e) {
      last = e;
    }
  }
  throw last;
}

export function words(s) {
  return String(s).normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 4);
}

export function backupScore(c, name, leagueName) {
  const a = norm(c.displayName), b = norm(name);
  const exact = a === b;
  const named = exact || a.includes(b) || b.includes(a) ||
    words(c.displayName).some((x) => words(name).some((y) => x.startsWith(y) || y.startsWith(x)));
  const la = norm(c.subtitle || ""), lb = norm(leagueName || "");
  const league = lb && la === lb ? 2 : lb && la && (la.endsWith(lb) || lb.endsWith(la)) ? 1 : 0;
  if (!named || (!league && !exact)) return 0;
  return league * 4 + (exact ? 2 : 1);
}

export async function backupTeamId(name, leagueName) {
  const queries = [name, words(name)[0]].filter((q, i, all) => q && all.indexOf(q) === i);
  for (const q of queries) { // "Bayern München" finds only the reserves; "bayern" finds the club
    const teams = await backupSearch(q);
    let best = null, top = 0;
    for (const c of teams) {
      const score = backupScore(c, name, leagueName);
      if (score > top) [best, top] = [c, score];
    }
    const id = best?.uid?.match(/~t:(\d+)/)?.[1];
    if (id) return Number(id);
  }
  return null;
}
