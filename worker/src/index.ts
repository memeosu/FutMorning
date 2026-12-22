// Telegram commands for the football report bot, running on Cloudflare Workers.
//
// Friends send /start; the owner (TELEGRAM_CHAT_ID) gets Approve / Decline
// buttons, and at most MAX_USERS people can be in. Each user has their own
// teams and time zone, kept in a D1 database.
//
// Telegram pushes each message to /telegram (a webhook), so replies are instant.
// The heavy work (images, video) runs on GitHub Actions. The Worker starts it
// only when a followed team's match is over and something is still to send;
// the run reads users from /api/users, claims each send in /api/deliveries (so nothing
// goes out twice), keeps uploaded file ids in /api/state, and reports message ids to
// /api/messages so they can be cleared. Whatever is already uploaded it hands back on
// /api/deliveries/queue, and the Worker's queue consumer sends it, with retries.
//
// Secrets: TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID (owner), WEBHOOK_SECRET, GITHUB_TOKEN, BOT_API_KEY;
//          optional: GEMINI_API_KEY or DEEPSEEK_API_KEY (/ask), MCP_API_KEY (/mcp)
// Vars:    GITHUB_REPO, MAX_USERS, MAX_TEAMS, MAX_REPORTS, SIGNUP, MAX_SIGNUPS_DAY, MAX_PER_MINUTE
// Public:  /status (metrics.ts). With a key: /mcp (mcp.ts)
// Admin:   /admin (sign in with the /admin command; see admin.js)
// The GitHub token only needs Actions read/write: it starts the workflow.
// D1:      DB
// Queues:  DELIVERIES (and its dead-letter queue)

import type { AskJob, DeliveryJob, Env, QueueJob } from "./types.ts";
import { adminRequest } from "./admin.js";
import { appApi } from "./miniapp.js";
import { APP_CSP, APP_HTML, APP_JS, MOTION_JS } from "./miniapp-page.js";
import { alertOwner } from "./alerts.ts";
import { cmdLast, cmdNext, cmdReport, cmdTable, pickAction } from "./commands.js";
import { botApi } from "./api.ts";
import { answerJob } from "./ask.ts";
import { mcpRequest } from "./mcp.ts";
import { reliability } from "./metrics.ts";
import { statusPage } from "./status-page.ts";
import { MIGRATIONS, SCHEMA, ensureSchema } from "./db.ts";
import { consumeDeadLetters, consumeDeliveries, sendJob } from "./deliveries.ts";
import { backupTeamId, fillBackupIds } from "./backup.ts";
import { primaryMatch, primaryTeam, jsonAt, searchTeam } from "./primary.ts";
import { expectedPictures, leagueTables, nextSig, tableSig, teamTables } from "./pictures.ts";
import { matchKey, maybeRefreshImages, maybeStartRun } from "./runs.ts";
import { clearOld, saveOrigin, setup, updateCommands } from "./telegram.ts";
import { pruneIdle } from "./signup.js";
import { handleUpdate } from "./updates.js";
import { flushUsage } from "./usage.ts";
import { findTimezone, shortName, startOfDay } from "./util.ts";

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext) {
    await ensureSchema(env);
    try {
      return await route(request, env, ctx);
    } finally {
      ctx.waitUntil(flushUsage(env));
    }
  },

  // DELIVERIES: one job per chat from bot.py, sent here with retries; its dead-letter queue
  // gets the jobs that failed every try.
  async queue(batch: MessageBatch<QueueJob>, env: Env) {
    await ensureSchema(env);
    try {
      if (batch.queue.endsWith("-dlq")) return await consumeDeadLetters(batch as MessageBatch<DeliveryJob>, env);
      const isAsk = (m: Message<QueueJob>): m is Message<AskJob> => "ask" in m.body;
      for (const m of batch.messages.filter(isAsk)) {
        // answered once, or not at all: a retry could send the answer twice
        await answerJob(env, m.body).catch((e) => alertOwner(env, "answering a question", e));
        m.ack();
      }
      return await consumeDeliveries({ messages: batch.messages.filter((m): m is Message<DeliveryJob> => !isAsk(m)) }, env);
    } finally {
      await flushUsage(env);
    }
  },

  async scheduled(event: ScheduledController, env: Env, ctx: ExecutionContext) {
    await ensureSchema(env);
    const job = event.cron === "5 * * * *" ? maybeStartRun(env)
      : clearOld(env).then(() => fillBackupIds(env)).then(() => updateCommands(env)).then(() => pruneIdle(env));
    ctx.waitUntil(job.catch((e) => alertOwner(env, event.cron === "5 * * * *" ? "the hourly check for reports to send" : "the hourly clean-up", e))
      .finally(() => flushUsage(env)));
  },
};

async function route(request: Request, env: Env, ctx: ExecutionContext) {
  const url = new URL(request.url);
  env.PUBLIC_URL = url.origin; // where Telegram fetches the /next and /table pictures
  const img = url.pathname.match(/^\/img\/([0-9a-f-]{36})\.png$/);
  if (img && request.method === "GET") {
    const row = await env.DB.prepare("SELECT png FROM images WHERE id = ?").bind(img[1]).first<{ png: number[] }>();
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
  if (url.pathname === "/mcp") return mcpRequest(request, env);
  if (url.pathname === "/status" || url.pathname === "/status.json") return status(request, env, ctx, url);
  if (url.pathname.startsWith("/app/api/")) return appApi(request, env, url);
  if (url.pathname.startsWith("/api/")) {
    if (!env.BOT_API_KEY || request.headers.get("authorization") !== `Bearer ${env.BOT_API_KEY}`) {
      return new Response("forbidden", { status: 403 });
    }
    return botApi(request, env, url);
  }
  if (url.pathname === "/setup" && url.searchParams.get("key") === env.WEBHOOK_SECRET) {
    return Response.json(await setup(url.origin, env));
  }
  return new Response("football report bot", { status: 200 });
}

// Public, so its queries run at most every 10 minutes however often it's opened.
async function status(request: Request, env: Env, ctx: ExecutionContext, url: URL) {
  if (request.method !== "GET" && request.method !== "HEAD") return new Response("method not allowed", { status: 405 });
  const cache = typeof caches === "undefined" ? null : caches.default;
  const key = new Request(`${url.origin}/status.json`);
  let r = await cache?.match(key);
  if (!r) {
    r = Response.json(await reliability(env), { headers: { "cache-control": "public, max-age=600", "access-control-allow-origin": "*" } });
    if (cache) ctx.waitUntil(cache.put(key, r.clone()));
  }
  if (url.pathname === "/status.json") return r;
  return new Response(statusPage(await r.json()), {
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=600", "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'", "x-content-type-options": "nosniff" },
  });
}

// exported for the local test
export const _test = { teamTables, nextSig, tableSig, leagueTables, expectedPictures, primaryTeam, primaryMatch, jsonAt, cmdNext, cmdLast, cmdTable, cmdReport, pickAction, clearOld, maybeStartRun, maybeRefreshImages, backupTeamId, searchTeam, fillBackupIds, matchKey, findTimezone, shortName, startOfDay, SCHEMA, MIGRATIONS, ensureSchema, alertOwner, sendJob, updateCommands };
