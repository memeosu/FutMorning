// Telegram commands for the football report bot, running on Cloudflare Workers.
//
// Friends send /start; the owner (TELEGRAM_CHAT_ID) gets Approve / Decline
// buttons, and at most MAX_USERS people can be in. Each user has their own
// teams, time zone and morning window, kept in a D1 database.
//
// Telegram pushes each message to /telegram (a webhook), so replies are instant.
// The heavy work (images, video) runs on GitHub Actions. The Worker starts it
// only when someone's morning delivery is due and something is still to send;
// the run reads users from /api/users, claims each send in /api/deliveries (so nothing
// goes out twice), keeps uploaded file ids in /api/state, and reports message ids to
// /api/messages so they can be cleared. Whatever is already uploaded it hands back on
// /api/deliveries/queue, and the Worker's queue consumer sends it, with retries.
//
// Secrets: TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID (owner), WEBHOOK_SECRET, GITHUB_TOKEN, BOT_API_KEY
// Vars:    GITHUB_REPO, MAX_USERS, MAX_TEAMS, MAX_REPORTS, SIGNUP, MAX_SIGNUPS_DAY, MAX_PER_MINUTE
// Admin:   /admin (sign in with the /admin command; see admin.js)
// The GitHub token only needs Actions read/write: it starts the workflow.
// D1:      DB
// Queues:  DELIVERIES (and its dead-letter queue)

import { adminRequest } from "./admin.js";
import { appApi } from "./miniapp.js";
import { APP_CSP, APP_HTML, APP_JS, MOTION_JS } from "./miniapp-page.js";
import { alertOwner } from "./alerts.js";
import { cmdLast, cmdNext, cmdReport, cmdTable, pickAction } from "./commands.js";
import { MIGRATIONS, SCHEMA, apiUsers, ensureSchema } from "./db.js";
import { consumeDeadLetters, consumeDeliveries, deliveriesApi, sendJob } from "./deliveries.js";
import { backupTeamId, fillBackupIds } from "./backup.js";
import { primaryMatch, primaryTeam, jsonAt, searchTeam } from "./primary.js";
import { expectedPictures, leagueTables, nextSig, tableSig, teamTables } from "./pictures.js";
import { matchKey, maybeRefreshImages, maybeStartRun } from "./runs.js";
import { clearOld, rememberMany, saveOrigin, setup, updateCommands } from "./telegram.js";
import { pruneIdle } from "./signup.js";
import { handleUpdate } from "./updates.js";
import { flushUsage, tally } from "./usage.js";
import { findTimezone, shortName, startOfDay } from "./util.js";

export default {
  async fetch(request, env, ctx) {
    await ensureSchema(env);
    try {
      return await route(request, env, ctx);
    } finally {
      ctx.waitUntil(flushUsage(env));
    }
  },

  // DELIVERIES: one job per chat from bot.py, sent here with retries; its dead-letter queue
  // gets the jobs that failed every try.
  async queue(batch, env) {
    await ensureSchema(env);
    try {
      if (batch.queue.endsWith("-dlq")) return await consumeDeadLetters(batch, env);
      return await consumeDeliveries(batch, env);
    } finally {
      await flushUsage(env);
    }
  },

  async scheduled(event, env, ctx) {
    await ensureSchema(env);
    const job = event.cron === "5 * * * *" ? maybeStartRun(env)
      : clearOld(env).then(() => fillBackupIds(env)).then(() => updateCommands(env)).then(() => pruneIdle(env));
    ctx.waitUntil(job.catch((e) => alertOwner(env, event.cron === "5 * * * *" ? "the hourly check for reports to send" : "the hourly clean-up", e))
      .finally(() => flushUsage(env)));
  },
};

async function route(request, env, ctx) {
  const url = new URL(request.url);
  env.PUBLIC_URL = url.origin; // where Telegram fetches the /next and /table pictures
  const img = url.pathname.match(/^\/img\/([0-9a-f-]{36})\.png$/);
  if (img && request.method === "GET") {
    const row = await env.DB.prepare("SELECT png FROM images WHERE id = ?").bind(img[1]).first();
    if (!row) return new Response("not found", { status: 404 });
    return new Response(new Uint8Array(row.png), { headers: { "content-type": "image/png", "cache-control": "public, max-age=86400" } });
  }
  if (url.pathname === "/telegram" && request.method === "POST") {
    if (request.headers.get("X-Telegram-Bot-Api-Secret-Token") !== env.WEBHOOK_SECRET) {
      return new Response("forbidden", { status: 403 });
    }
    const update = await request.json();
    ctx.waitUntil(saveOrigin(env, url.origin).catch(() => {}));
    ctx.waitUntil(handleUpdate(update, env).catch((e) => alertOwner(env, "a Telegram update", e)));
    return new Response("ok");
  }
  if (url.pathname === "/admin" || url.pathname.startsWith("/admin/")) return adminRequest(request, env, url);
  if (url.pathname === "/app" || url.pathname === "/app/") {
    return new Response(APP_HTML, { headers: { "content-type": "text/html; charset=utf-8", "content-security-policy": APP_CSP, "cache-control": "no-cache", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" } });
  }
  if (url.pathname === "/app/app.js") {
    return new Response(APP_JS, { headers: { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-cache", "x-content-type-options": "nosniff" } });
  }
  if (url.pathname === "/app/motion.js") {
    return new Response(MOTION_JS, { headers: { "content-type": "text/javascript; charset=utf-8", "cache-control": "public, max-age=86400", "x-content-type-options": "nosniff" } });
  }
  if (url.pathname.startsWith("/app/api/")) return appApi(request, env, url);
  if (url.pathname.startsWith("/api/")) {
    if (!env.BOT_API_KEY || request.headers.get("authorization") !== `Bearer ${env.BOT_API_KEY}`) {
      return new Response("forbidden", { status: 403 });
    }
    if (url.pathname === "/api/users") return Response.json({ users: await apiUsers(env) });
    if (url.pathname === "/api/state" && request.method === "GET") {
      const since = Number(url.searchParams.get("since")) || 0;
      const { results } = await env.DB.prepare("SELECT key, value FROM state WHERE t >= ? AND key NOT LIKE '\\_%' ESCAPE '\\'").bind(since).all();
      return Response.json({ entries: Object.fromEntries(results.map((r) => [r.key, JSON.parse(r.value)])) });
    }
    if (url.pathname === "/api/state" && request.method === "POST") {
      const { entries = {} } = await request.json();
      const rows = Object.entries(entries);
      if (rows.length) {
        await env.DB.batch(rows.map(([key, v]) => env.DB.prepare("INSERT OR REPLACE INTO state (key, value, t) VALUES (?, ?, ?)")
          .bind(key, JSON.stringify(v), Date.parse(v.kickoff) || Date.now())));
      }
      return Response.json({ ok: true, stored: rows.length });
    }
    if (url.pathname === "/api/channels" && request.method === "GET") {
      const { results } = await env.DB.prepare("SELECT key, ids, t FROM channels").all();
      return Response.json({ channels: Object.fromEntries(results.map((r) => [r.key, { ids: JSON.parse(r.ids), t: r.t }])) });
    }
    if (url.pathname === "/api/channels" && request.method === "POST") {
      const { channels = {} } = await request.json();
      const rows = Object.entries(channels).filter(([key, ids]) => /^(team|league):\d+$/.test(key) &&
        Array.isArray(ids) && ids.length <= 5 && ids.every((id) => /^UC[\w-]{22}$/.test(id)));
      if (rows.length) {
        await env.DB.batch(rows.map(([key, ids]) => env.DB.prepare("INSERT OR REPLACE INTO channels (key, ids, t) VALUES (?, ?, ?)")
          .bind(key, JSON.stringify(ids), Date.now())));
      }
      return Response.json({ ok: true, stored: rows.length });
    }
    if (url.pathname === "/api/images" && request.method === "GET") {
      const { results } = await env.DB.prepare("SELECT key, t, sig, pos FROM images").all();
      return Response.json({ images: Object.fromEntries(results.map((r) => [r.key, { t: r.t, sig: r.sig, pos: r.pos }])) });
    }
    if (url.pathname === "/api/images" && request.method === "POST") {
      const { key, title = "", pos = 0, png, sig = null } = await request.json();
      if (!/^(next:-?\d+|table:-?\d+:[\w-]+)$/.test(key || "") || typeof png !== "string") {
        return new Response("bad image", { status: 400 });
      }
      const bytes = Uint8Array.from(atob(png), (ch) => ch.charCodeAt(0));
      if (bytes.length > 1.8e6) return new Response("image too big", { status: 413 });
      await env.DB.prepare("INSERT OR REPLACE INTO images (key, id, title, pos, png, t, sig) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .bind(key, crypto.randomUUID(), String(title).slice(0, 80), Number(pos) || 0, bytes, Date.now(), sig ? String(sig).slice(0, 20000) : null).run();
      return Response.json({ ok: true });
    }
    if (url.pathname === "/api/deliveries" || url.pathname.startsWith("/api/deliveries/")) return deliveriesApi(request, env, url);
    if (url.pathname === "/api/usage" && request.method === "POST") { // bot.py's YouTube quota use
      const n = Number((await request.json()).youtube_units);
      if (Number.isInteger(n) && n > 0 && n <= 100000) tally("youtube_units", n);
      return Response.json({ ok: true });
    }
    if (url.pathname === "/api/messages" && request.method === "POST") {
      const { messages = [] } = await request.json();
      await rememberMany(env, messages);
      return Response.json({ ok: true, stored: messages.length });
    }
    return new Response("not found", { status: 404 });
  }
  if (url.pathname === "/setup" && url.searchParams.get("key") === env.WEBHOOK_SECRET) {
    return Response.json(await setup(url.origin, env));
  }
  return new Response("football report bot", { status: 200 });
}

// exported for the local test
export const _test = { teamTables, nextSig, tableSig, leagueTables, expectedPictures, primaryTeam, primaryMatch, jsonAt, cmdNext, cmdLast, cmdTable, cmdReport, pickAction, clearOld, maybeStartRun, maybeRefreshImages, backupTeamId, searchTeam, fillBackupIds, matchKey, findTimezone, shortName, startOfDay, SCHEMA, MIGRATIONS, ensureSchema, alertOwner, sendJob, updateCommands };
