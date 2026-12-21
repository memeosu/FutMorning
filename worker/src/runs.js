// Starting GitHub Actions runs: the match reports, /report, and redrawing pictures.

import { isOwner, limits } from "./db.js";
import { delivered } from "./deliveries.js";
import { UA, fixtures, primaryTeam } from "./primary.js";
import { expectedPictures, storedImages, tablesMatch } from "./pictures.js";
import { tally } from "./usage.js";
import { DAY, startOfDay, toMin } from "./util.js";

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
export function wanted(u, now) {
  if (!u.window_on) return (ko) => ko + FINISH_AFTER <= now && now < ko + DELIVER_FOR;
  const open = [0, 1].map((back) => { // today and, for late windows, yesterday
    const day = startOfDay(now, u.tz) - back * DAY;
    return [day + toMin(u.window_start) * 60e3, day + toMin(u.window_end) * 60e3];
  }).filter(([start, end]) => start + FINISH_AFTER <= now && now < end + WINDOW_GRACE);
  return open.length ? (ko) => open.some(([start, end]) => start <= ko && ko < end) : null;
}

export async function maybeStartRun(env, now = Date.now(), dispatch = true) {
  const { results: users } = await env.DB.prepare("SELECT * FROM users WHERE status = 'active'").all();
  const { results: follows } = await env.DB.prepare("SELECT chat_id, fotmob FROM follows").all();
  const { results: rows } = await env.DB.prepare("SELECT key, value FROM state WHERE t >= ? AND key NOT LIKE '\\_%' ESCAPE '\\'").bind(now - 3 * DAY).all();
  const state = Object.fromEntries(rows.map((r) => [r.key, JSON.parse(r.value)]));
  const sent = await delivered(env, now - 3 * DAY); // the ledger; state.chats is from before it
  const teamPages = new Map(); // each team fetched once, however many people follow it
  const teamPage = (id) => {
    if (!teamPages.has(id)) teamPages.set(id, primaryTeam(id).catch(() => null));
    return teamPages.get(id);
  };
  const pending = [];
  for (const u of users) {
    const teams = follows.filter((f) => f.chat_id === u.chat_id).map((f) => f.fotmob);
    const due = wanted(u, now);
    if (!due) continue;
    for (const id of teams) {
      const d = await teamPage(id);
      if (!d) { pending.push(`${u.chat_id}: the primary source unreachable for ${id}`); continue; }
      for (const f of fixtures(d)) {
        const ko = Date.parse(f.status?.utcTime);
        if (f.status?.cancelled || !due(ko)) continue;
        if (!f.status?.finished && now - ko < 4 * 3600e3) continue; // still playing: nothing to send yet
        const key = matchKey(ko, f.id), st = state[key] || {};
        const old = st.chats?.[u.chat_id] || {}, ledger = sent[key]?.[u.chat_id] || {};
        const got = { report: old.report || ledger.report, link: old.link || ledger.link, videos: [...(old.videos || []), ...(ledger.videos || [])] };
        // a video may still come after the report and link: keep checking until it's sent
        const waitVideo = st.expect_video && now - ko < VIDEO_WAIT;
        if (!(got.report && ((got.videos || []).length || (got.link && !waitVideo)))) pending.push(`${u.chat_id}: ${f.home.name} v ${f.away.name}`);
      }
    }
  }
  if (!pending.length) return { started: false, pending, refreshed: await maybeRefreshImages(env, users, follows, now, dispatch) };
  console.log("starting run for", pending.join("; "));
  if (dispatch) {
    await dispatchRun(env);
  }
  return { started: true, pending }; // that run redraws the pictures too
}

// Someone's /next or /table picture is missing or a day old: a short drawing run,
// at most every 3 hours (about a minute of GitHub Actions each).
export async function maybeRefreshImages(env, users, follows, now, dispatch) {
  // hourly: redraw as soon as anyone's pictures no longer match the live data
  for (const u of users) {
    if (!follows.some((f) => f.chat_id === u.chat_id)) continue;
    const want = await expectedPictures(env, u, true).catch(() => null);
    if (!want) continue;
    const next = (await storedImages(env, `next:${u.chat_id}`))[0];
    const tables = await storedImages(env, `table:${u.chat_id}:%`);
    if (next?.sig === want.next && tablesMatch(u, tables, want)) continue;
    console.log("pictures out of date for", u.chat_id);
    return dispatch ? requestRedraw(env, now) : true;
  }
  return false;
}

// same key bot.py uses: kickoff (UTC) + the primary source match id
export function matchKey(ms, id) {
  const iso = new Date(ms).toISOString(); // 2026-11-28T20:00:00.000Z
  return `${iso.slice(0, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}T${iso.slice(11, 13)}${iso.slice(14, 16)}-${id}`;
}

// Start a drawing run for changed pictures (at most one every 5 minutes).
export async function requestRedraw(env, now = Date.now()) {
  const last = await env.DB.prepare("SELECT t FROM state WHERE key = '_pictures'").first();
  if (last && now - last.t < 5 * 60e3) return false;
  await env.DB.prepare("INSERT OR REPLACE INTO state (key, value, t) VALUES ('_pictures', '{}', ?)").bind(now).run();
  await dispatchRun(env, { refresh: "true" });
  return true;
}

export async function startReport(env, user, matchId) {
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
export function dispatchRun(env, inputs = {}) {
  const target = env.DEPLOY_ENV === "staging" ? { target: "staging" } : {};
  tally("github_runs");
  return gh(env, "/actions/workflows/football-report.yml/dispatches", {
    method: "POST", body: JSON.stringify({ ref: env.GITHUB_REF || "main", inputs: { ...inputs, ...target } }),
  });
}

export async function gh(env, path, init = {}) {
  const r = await fetch(`https://api.github.com/repos/${env.GITHUB_REPO}${path}`, {
    ...init,
    headers: {
      authorization: `Bearer ${env.GITHUB_TOKEN}`,
      accept: "application/vnd.github+json",
      "user-agent": UA,
      "x-github-api-version": "2022-11-28",
      ...(init.headers || {}),
    },
  });
  if (!r.ok) throw new Error(`GitHub ${init.method || "GET"} ${path.split("?")[0]} returned ${r.status}`);
  return r.status === 204 ? null : r.json();
}
