// Starting GitHub Actions runs: the match reports, /report, and redrawing pictures.

import type { ChatId, Env, StoredImage, TeamPage, User } from "./types.ts";
import { isOwner, limits } from "./db.ts";
import { delivered } from "./deliveries.ts";
import { UA, fixtures, primaryTeam } from "./primary.ts";
import { picturesFrom, tablesMatch } from "./pictures.ts";
import { tally } from "./usage.ts";
import { DAY, startOfDay, toMin } from "./util.ts";

// Hourly at :05. A run is started only if some user follows a team whose match is over
// (from 1h45 after kickoff, until 12 hours after it) and they haven't fully had it yet
// (report, plus the video or YouTube link). Someone who turned on a time window gets only
// kickoffs inside it, from 1h45 after it opens until 5 hours after it closes.
// Most hours nothing is started.
export const FINISH_AFTER = 105 * 60e3; // a match can't be over sooner after kickoff

export const DELIVER_FOR = 12 * 3600e3; // as in bot.py: how long after kickoff a match is still sent

export const VIDEO_WAIT = 8 * 3600e3; // as in bot.py: how long after kickoff a video may still be on its way

export const WINDOW_GRACE = 5 * 3600e3; // as in bot.py: with a time window, how long after it closes

// Which kickoffs u may have due now: a test for a kickoff time, or null for none.
export function wanted(u: Pick<User, "tz" | "window_on" | "window_start" | "window_end">, now: number): ((ko: number) => boolean) | null {
  if (!u.window_on) return (ko) => ko + FINISH_AFTER <= now && now < ko + DELIVER_FOR;
  const open = [0, 1].map((back) => { // today and, for late windows, yesterday
    const day = startOfDay(now, u.tz) - back * DAY;
    return { start: day + toMin(u.window_start) * 60e3, end: day + toMin(u.window_end) * 60e3 };
  }).filter(({ start, end }) => start + FINISH_AFTER <= now && now < end + WINDOW_GRACE);
  return open.length ? (ko) => open.some(({ start, end }) => start <= ko && ko < end) : null;
}

// The free plan allows 50 requests and 10 ms of CPU a run, and a team page is 2 MB, so the
// check can't load every followed team every hour. Each team's fixtures around now are kept
// in team_fixtures; a run loads only the teams with a match that may just have ended, then
// the ones not looked at for longest, up to this many.
export const TEAMS_PER_CHECK = 8;

const FIXTURES_FRESH = 12 * 3600e3; // kick-offs move, so look again this often

interface Kept { id: string; ko: number; finished: boolean; home: string; away: string }

const keep = (d: TeamPage, now: number): Kept[] => fixtures(d)
  .filter((f) => !f.status?.cancelled && Math.abs(Date.parse(f.status?.utcTime) - now) < 21 * DAY)
  .map((f) => ({ id: String(f.id), ko: Date.parse(f.status.utcTime), finished: !!f.status.finished, home: f.home.name, away: f.away.name }));

interface State { chats?: Record<string, { report?: boolean; link?: boolean; videos?: string[] }>; expect_video?: boolean }

export async function maybeStartRun(env: Env, now = Date.now(), dispatch = true) {
  const { results: users } = await env.DB.prepare("SELECT * FROM users WHERE status = 'active'").all<User>();
  const { results: follows } = await env.DB.prepare("SELECT chat_id, fotmob FROM follows ORDER BY COALESCE(pos, rowid), rowid").all<{ chat_id: string; fotmob: number }>();
  const { results: rows } = await env.DB.prepare("SELECT key, value FROM state WHERE t >= ? AND key NOT LIKE '\\_%' ESCAPE '\\'").bind(now - 3 * DAY).all<{ key: string; value: string }>();
  const { results: kept } = await env.DB.prepare("SELECT team_id, fixtures, t FROM team_fixtures").all<{ team_id: number; fixtures: string; t: number }>();
  const state: Record<string, State> = Object.fromEntries(rows.map((r) => [r.key, JSON.parse(r.value)]));
  const sent = await delivered(env, now - 3 * DAY); // the ledger; state.chats is from before it
  const known = new Map(kept.map((r) => [r.team_id, { t: r.t, list: JSON.parse(r.fixtures) as Kept[] }]));

  // a match this person should have by now and hasn't fully had
  const missing = (u: User, due: (ko: number) => boolean, f: Kept) => {
    if (!due(f.ko)) return false;
    const key = matchKey(f.ko, f.id), st = state[key] || {};
    const old = st.chats?.[u.chat_id] || {}, ledger = sent[key]?.[u.chat_id];
    const videos = (old.videos?.length || 0) + (ledger?.videos.length || 0);
    // a video may still come after the report and link: keep checking until it's sent
    const waitVideo = st.expect_video && now - f.ko < VIDEO_WAIT;
    return !((old.report || ledger?.report) && (videos || ((old.link || ledger?.link) && !waitVideo)));
  };

  const wants = users.flatMap((u) => {
    const due = wanted(u, now);
    return due ? follows.filter((f) => f.chat_id === u.chat_id).map((f) => ({ u, due, id: f.fotmob })) : [];
  });
  const hot = new Set(wants.filter(({ u, due, id }) => known.get(id)?.list.some((f) => !f.finished && missing(u, due, f))).map((w) => w.id));
  const stale = [...new Set(wants.map((w) => w.id))].filter((id) => !hot.has(id) && now - (known.get(id)?.t ?? 0) >= FIXTURES_FRESH)
    .sort((a, b) => (known.get(a)?.t ?? 0) - (known.get(b)?.t ?? 0));
  const load = [...hot, ...stale].slice(0, TEAMS_PER_CHECK);
  const failed = new Set<number>();
  const fresh = new Map<number, Kept[]>();
  await Promise.all(load.map(async (id) => {
    try {
      fresh.set(id, keep(await primaryTeam(id), now));
    } catch {
      failed.add(id);
    }
  }));
  if (fresh.size) {
    await env.DB.batch([...fresh].map(([id, list]) => env.DB.prepare("INSERT OR REPLACE INTO team_fixtures (team_id, fixtures, t) VALUES (?, ?, ?)")
      .bind(id, JSON.stringify(list), now)));
  }

  const pending: string[] = [];
  for (const { u, due, id } of wants) {
    if (failed.has(id)) { pending.push(`${u.chat_id}: the primary source unreachable for ${id}`); continue; }
    for (const f of fresh.get(id) ?? known.get(id)?.list ?? []) {
      // still playing: nothing to send yet. A team there was no room to load counts as over: the run checks
      if (!f.finished && now - f.ko < 4 * 3600e3 && fresh.has(id)) continue;
      if (missing(u, due, f)) pending.push(`${u.chat_id}: ${f.home} v ${f.away}`);
    }
  }
  if (!pending.length) {
    return { started: false, pending, refreshed: await maybeRefreshImages(env, users, follows, now, dispatch, TEAMS_PER_CHECK - load.length) };
  }
  console.log("starting run for", pending.join("; "));
  if (dispatch) {
    await dispatchRun(env);
  }
  return { started: true, pending }; // that run redraws the pictures too
}

// Someone's /next or /table picture is missing or no longer matches the live data: a short
// drawing run, which redraws everyone's. Looks at as many people as `room` team pages allow,
// starting further along each hour. (/next and /table check their own picture when asked.)
export async function maybeRefreshImages(env: Env, users: User[], follows: { chat_id: string; fotmob?: number }[], now: number, dispatch: boolean, room = TEAMS_PER_CHECK) {
  const people = users.map((u) => ({ u, ids: follows.filter((f) => f.chat_id === u.chat_id).map((f) => f.fotmob!) })).filter((p) => p.ids.length);
  if (!people.length) return false;
  const { results: pics } = await env.DB.prepare("SELECT key, id, title, pos, t, sig FROM images ORDER BY pos").all<StoredImage>();
  const pages = new Map<number, Promise<TeamPage>>();
  const from = Math.floor(now / 3600e3) % people.length;
  for (const { u, ids } of [...people.slice(from), ...people.slice(0, from)]) {
    const more = ids.filter((id) => !pages.has(id));
    // next time; but someone following more teams than fit is still looked at, in an hour with nothing else to load
    if (pages.size + more.length > room && (pages.size || room < TEAMS_PER_CHECK)) continue;
    for (const id of more) pages.set(id, primaryTeam(id, true));
    const datas = await Promise.all(ids.map((id) => pages.get(id)!)).catch(() => null);
    const want = datas && picturesFrom(u, ids, datas, true, now);
    if (!want) continue;
    const next = pics.find((p) => p.key === `next:${u.chat_id}`);
    const tables = pics.filter((p) => p.key.startsWith(`table:${u.chat_id}:`));
    if (next?.sig === want.next && tablesMatch(u, tables, want)) continue;
    console.log("pictures out of date for", u.chat_id);
    return dispatch ? requestRedraw(env, now) : true;
  }
  return false;
}

// same key bot.py uses: kickoff (UTC) + the primary source match id
export function matchKey(ms: number, id: ChatId) {
  const iso = new Date(ms).toISOString(); // 2026-11-28T20:00:00.000Z
  return `${iso.slice(0, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}T${iso.slice(11, 13)}${iso.slice(14, 16)}-${id}`;
}

// Start a drawing run for changed pictures (at most one every 5 minutes).
export async function requestRedraw(env: Env, now = Date.now()) {
  const last = await env.DB.prepare("SELECT t FROM state WHERE key = '_pictures'").first<{ t: number }>();
  if (last && now - last.t < 5 * 60e3) return false;
  await env.DB.prepare("INSERT OR REPLACE INTO state (key, value, t) VALUES ('_pictures', '{}', ?)").bind(now).run();
  await dispatchRun(env, { refresh: "true" });
  return true;
}

export async function startReport(env: Env, user: User, matchId: string) {
  if (!/^\d+$/.test(matchId || "")) throw new Error("bad match id");
  const lim = limits(env);
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: user.tz }).format(new Date());
  const used = user.reports_day === today ? user.reports_count : 0;
  if (!isOwner(env, user.chat_id) && used >= lim.reports) {
    return { ok: false, note: `You've used today's ${lim.reports} report request${lim.reports === 1 ? "" : "s"}. Try again tomorrow.` };
  }
  await dispatchRun(env, { match: String(matchId), chat: String(user.chat_id) });
  await env.DB.prepare("UPDATE users SET reports_day = ?, reports_count = ? WHERE chat_id = ?").bind(today, used + 1, user.chat_id).run();
  user.reports_day = today;
  user.reports_count = used + 1;
  return { ok: true, note: "Sending the card + highlights (about 2 min)" };
}

// Starts the report workflow. A staging Worker (DEPLOY_ENV = "staging") asks for the run to use
// the staging GitHub environment (its own bot, Worker and chat), and from GITHUB_REF, so a
// branch can be tried on the staging bot before it's merged. Production sends what it always has.
export function dispatchRun(env: Env, inputs: Record<string, string> = {}) {
  const target = env.DEPLOY_ENV === "staging" ? { target: "staging" } : {};
  tally("github_runs");
  return gh(env, "/actions/workflows/football-report.yml/dispatches", {
    method: "POST", body: JSON.stringify({ ref: env.GITHUB_REF || "main", inputs: { ...inputs, ...target } }),
  });
}

export async function gh(env: Env, path: string, init: RequestInit = {}): Promise<any> {
  const r = await fetch(`https://api.github.com/repos/${env.GITHUB_REPO}${path}`, {
    ...init,
    headers: {
      authorization: `Bearer ${env.GITHUB_TOKEN}`,
      accept: "application/vnd.github+json",
      "user-agent": UA,
      "x-github-api-version": "2022-11-28",
      ...((init.headers as Record<string, string>) || {}),
    },
  });
  if (!r.ok) throw new Error(`GitHub ${init.method || "GET"} ${path.split("?")[0]} returned ${r.status}`);
  return r.status === 204 ? null : r.json();
}
