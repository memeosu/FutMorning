// The Telegram Mini App: settings and onboarding in one screen (/app), and the owner's way
// into the admin page.
//
// Telegram opens /app inside the chat and hands the page `initData`, signed with the bot
// token. Every API call sends it back (X-Init-Data); checkInitData() verifies the signature
// and its age, so the chat id it names is the person using the app. No login.

import type { Env, TgUser, User } from "./types.ts";
import { clearWindow, followTeam, setTimezone, setWindow } from "./commands.ts";
import { getFollows, getUser, isOwner, limits } from "./db.ts";
import { searchTeams } from "./primary.ts";
import { POPULAR, ZONES, doneStep } from "./onboarding.ts";
import { dropImages } from "./pictures.ts";
import { WINDOWS } from "./settings.ts";
import { join, signupMode } from "./signup.ts";
import { send } from "./telegram.ts";
import { findTimezone, fmtTime, toMin, validTz } from "./util.ts";

export const INIT_MAX_AGE = 24 * 3600e3; // Telegram's own advice: don't trust old initData

// What the page may send. It comes from outside, so every field is checked before use.
interface AppBody {
  id?: unknown;
  name?: unknown;
  leagueName?: unknown;
  q?: unknown;
  tz?: unknown;
  ids?: unknown;
  teams?: unknown;
  off?: unknown;
  start?: unknown;
  end?: unknown;
}

const enc = new TextEncoder();
const hmac = async (key: Uint8Array<ArrayBuffer>, data: string) => new Uint8Array(await crypto.subtle.sign("HMAC",
  await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]), enc.encode(data)));
const hex = (bytes: Uint8Array) => [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");

// The Telegram user who opened the app, or null if initData isn't genuine and recent.
// https://core.telegram.org/bots/webapps#validating-data-received-via-the-mini-app
export async function checkInitData(env: Env, raw: string | null, now = Date.now()): Promise<TgUser | null> {
  if (!raw || raw.length > 4096 || !env.TELEGRAM_BOT_TOKEN) return null;
  const params = new URLSearchParams(raw);
  const hash = params.get("hash") || "";
  params.delete("hash");
  const check = [...params].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, v]) => `${k}=${v}`).join("\n");
  const secret = await hmac(enc.encode("WebAppData"), env.TELEGRAM_BOT_TOKEN);
  const want = hex(await hmac(secret, check));
  if (hash.length !== want.length) return null;
  let diff = 0;
  for (let i = 0; i < want.length; i++) diff |= want.charCodeAt(i) ^ hash.charCodeAt(i);
  if (diff) return null;
  const age = now - Number(params.get("auth_date")) * 1000;
  if (!(age >= -60e3 && age < INIT_MAX_AGE)) return null;
  try {
    const user = JSON.parse(params.get("user") || "null");
    return user?.id ? user : null;
  } catch {
    return null;
  }
}

// The app's own rate limit: generous (searching sends a request as you type), separate
// from the chat's, and silent.
async function appOverLimit(env: Env, chat: string, now: number) {
  if (isOwner(env, chat)) return false;
  const minute = Math.floor(now / 60e3);
  const n = await env.DB.prepare(
    "INSERT INTO rate (chat_id, minute, n) VALUES (?, ?, 1) ON CONFLICT (chat_id) DO UPDATE SET " +
    "n = CASE WHEN rate.minute = excluded.minute THEN rate.n + 1 ELSE 1 END, minute = excluded.minute RETURNING n",
  ).bind(`app:${chat}`, minute).first<number>("n") ?? 0;
  return n > 3 * limits(env).perMinute;
}

const crest = (id: string | number) => `https://images.fotmob.com/image_resources/logo/teamlogo/${Number(id)}_small.png`;

// Everything the app shows, for this person.
export async function appState(env: Env, chat: string, now = Date.now()) {
  const user = await getUser(env, chat);
  const owner = isOwner(env, chat);
  const lim = limits(env);
  const base = {
    owner, mode: await signupMode(env), status: user?.status || "none",
    popular: POPULAR.map(([label, id, name, leagueName]) => ({ id, label, name, leagueName, crest: crest(id) })),
    maxTeams: owner ? null : lim.teams, tz: user?.tz || "Asia/Singapore",
    window: { on: Boolean(user?.window_on), start: user?.window_start || "01:00", end: user?.window_end || "08:00" },
  };
  if (user?.status !== "active") return base;
  const teams = (await getFollows(env, chat)).map((t) => ({ id: t.teamId, name: t.name, crest: crest(t.teamId) }));
  return {
    ...base,
    name: user.name,
    localTime: fmtTime(new Date(now), user.tz),
    teams,
    zones: ZONES.map(([city, tz]) => ({ city, tz, localTime: fmtTime(new Date(now), tz) })),
    windows: WINDOWS.map((w) => ({ start: w.slice(0, 5), end: w.slice(6) })),
  };
}

const fail = (error: string, status = 400) => Response.json({ error }, { status });

export async function appApi(request: Request, env: Env, url: URL, now = Date.now()) {
  if (request.method !== "POST") return fail("not found", 404);
  const from = await checkInitData(env, request.headers.get("x-init-data"), now);
  if (!from) return fail("Open this from the bot in Telegram.", 401);
  const chat = String(from.id);
  const me = await getUser(env, chat);
  if (me?.status === "banned") return fail("Not available.", 403);
  if (await appOverLimit(env, chat, now)) return fail("Slow down a little.", 429);
  const body = await request.json<AppBody>().catch((): AppBody => ({}));
  const action = url.pathname.slice("/app/api/".length);

  if (action === "state") return Response.json(await appState(env, chat, now));
  if (action === "join") { // the same rules as /start in the chat
    await join(env, chat, from, now);
    return Response.json(await appState(env, chat, now));
  }
  if (action === "search") {
    const q = String(body.q || "").trim().slice(0, 60);
    if (q.length < 2) return Response.json({ teams: [] });
    const found = await searchTeams(q, 6).catch(() => []);
    return Response.json({ teams: found.map((t) => ({ id: Number(t.id), name: t.name, leagueName: t.leagueName || "", crest: crest(t.id) })) });
  }
  if (action === "setup") return setup(env, chat, from, me, body, now);
  if (me?.status !== "active") return fail("Join first.", 403);
  const user = me;

  if (action === "follow") {
    const id = Number(body.id), name = String(body.name || "").slice(0, 80);
    if (!Number.isInteger(id) || id <= 0 || !name) return fail("Pick a team from the list.");
    const r = await followTeam(env, user, { id, name, leagueName: String(body.leagueName || "").slice(0, 80) });
    if (r.state !== "ok") return fail(r.text.replace(/<[^>]+>/g, ""));
  } else if (action === "unfollow") {
    await env.DB.prepare("DELETE FROM follows WHERE chat_id = ? AND fotmob = ?").bind(chat, Number(body.id)).run();
    await dropImages(env, chat);
  } else if (action === "order") {
    const teams = await getFollows(env, chat);
    const ids = (Array.isArray(body.ids) ? body.ids : []).map(Number);
    if (ids.length !== teams.length || !teams.every((t) => ids.includes(t.teamId))) return fail("Your teams changed: reopen the app.", 409);
    await env.DB.batch(ids.map((id, i) => env.DB.prepare("UPDATE follows SET pos = ? WHERE chat_id = ? AND fotmob = ?").bind(i, chat, id)));
    await dropImages(env, chat);
  } else if (action === "tz") {
    const tz = validTz(String(body.tz || "")) && String(body.tz).includes("/") ? String(body.tz) : findTimezone(String(body.q || body.tz || "").slice(0, 60));
    if (!tz) return fail("Unknown place: try a big city near you.");
    await setTimezone(env, user, new Intl.DateTimeFormat("en", { timeZone: tz }).resolvedOptions().timeZone);
  } else if (action === "window") { // {off: true}: every match; {start, end}: only kickoffs in that window
    if (body.off) await clearWindow(env, user);
    else {
      const ok = (s: unknown): s is string => /^([01]\d|2[0-3]):[0-5]\d$/.test(String(s));
      const { start, end } = body;
      if (!ok(start) || !ok(end) || toMin(end) - toMin(start) < 60) return fail("The window must be at least an hour within one day.");
      await setWindow(env, user, start, end);
    }
  } else if (action === "done") { // closing the set-up: a summary in the chat
    await send(env, chat, (await doneStep(env, user)).text);
    return Response.json({ ok: true });
  } else {
    return fail("not found", 404);
  }
  return Response.json(await appState(env, chat, now));
}


// First run in one call: join (by the same rules as /start), follow the teams picked, take the
// phone's time zone, and send the summary to the chat.
async function setup(env: Env, chat: string, from: TgUser, me: User | null, body: AppBody, now: number) {
  const picks = (Array.isArray(body.teams) ? body.teams : []).slice(0, 10)
    .map((t) => ({ id: Number(t?.id), name: String(t?.name || "").slice(0, 80), leagueName: String(t?.leagueName || "").slice(0, 80) }))
    .filter((t) => Number.isInteger(t.id) && t.id > 0 && t.name);
  if (!picks.length) return fail("Pick a team first.");
  let user = me;
  if (user?.status !== "active") {
    await join(env, chat, from, now, { quiet: true });
    user = await getUser(env, chat);
    if (user?.status !== "active") return Response.json(await appState(env, chat, now)); // waiting for approval, full or closed
    const tz = String(body.tz || "");
    if (tz.includes("/") && validTz(tz)) await setTimezone(env, user, new Intl.DateTimeFormat("en", { timeZone: tz }).resolvedOptions().timeZone);
  }
  let error: string | null = null;
  for (const t of picks) {
    const r = await followTeam(env, user, t);
    if (r.state !== "ok" && r.state !== "dup") { error = r.text.replace(/<[^>]+>/g, ""); break; }
  }
  user = (await getUser(env, chat))!;
  await send(env, chat, (await doneStep(env, user)).text);
  return Response.json({ ...(await appState(env, chat, now)), error });
}
