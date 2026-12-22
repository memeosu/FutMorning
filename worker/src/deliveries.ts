// The deliveries ledger and queue: what each chat has been sent, one row per
// (match, chat, kind, item), and the queue that sends what needs no upload.
//
// bot.py claims a row before it sends and marks it sent or failed after, so a retry or a
// second run never sends twice. Something claimed and never marked (a run that died
// mid-send) stays "sending" and isn't tried again: a missing message beats a double.
//
// Sends that need no upload (an album or video that already has Telegram file ids, or text)
// go on the DELIVERIES queue as one job per chat, with the steps in order. The consumer
// sends them a step at a time, retrying with backoff (and Telegram's retry_after on 429).
// A job that keeps failing lands on the dead-letter queue, which marks it failed (so the
// next run tries again) and tells the owner.

import type { DeliveryJob, Delivery, Env, TelegramCall } from "./types.ts";
import { alertOwner } from "./alerts.ts";
import { type MessageRef, rememberMany } from "./telegram.ts";
import { tally } from "./usage.ts";
import { errorText } from "./util.ts";

export const KINDS = ["report", "analysis", "link", "video"];
const DONE = ["sent", "sending", "queued", "dismissed"]; // dismissed: the owner gave up on it

// "20261129T2000-4002" -> the kickoff in ms (bot.py's match key)
export function keyKickoff(key: string) {
  const m = String(key).match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})-\d+$/);
  return m ? Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5])) : 0;
}

function row(body: Record<string, unknown>): Delivery | null {
  const match = String(body.match || ""), chat = String(body.chat || ""), kind = String(body.kind || "");
  const item = String(body.item || "");
  if (!keyKickoff(match) || !/^-?\d+$/.test(chat) || !KINDS.includes(kind) || item.length > 1000) return null;
  return { match, chat, kind, item };
}

export async function listDeliveries(env: Env, since: number): Promise<(Delivery & { status: string })[]> {
  const { results } = await env.DB.prepare("SELECT match_key, chat_id, kind, item, status FROM deliveries WHERE kickoff >= ?").bind(since).all<{ match_key: string; chat_id: string; kind: string; item: string; status: string }>();
  return results.map((r) => ({ match: r.match_key, chat: r.chat_id, kind: r.kind, item: r.item, status: r.status }));
}

// Mark a row "sending" if it may be sent now: it's new, or in one of the given states.
// force (/report: send it again) takes it whatever its state.
export async function claim(env: Env, r: Delivery, from = ["failed"], force = false, now = Date.now()) {
  const where = force ? "" : ` WHERE deliveries.status IN (${from.map(() => "?").join(", ")})`;
  const res = await env.DB.prepare(
    "INSERT INTO deliveries (match_key, chat_id, kind, item, status, attempts, kickoff, t) VALUES (?, ?, ?, ?, 'sending', 1, ?, ?) " +
    `ON CONFLICT (match_key, chat_id, kind, item) DO UPDATE SET status = 'sending', attempts = deliveries.attempts + 1, error = NULL, t = excluded.t${where}`,
  ).bind(r.match, r.chat, r.kind, r.item, keyKickoff(r.match), now, ...(force ? [] : from)).run();
  if (!res.meta.changes) tally("repeats_stopped"); // sent or being sent already: the ledger said no
  return res.meta.changes > 0;
}

export async function finish(env: Env, r: Delivery, ok: boolean, error = "", now = Date.now()) {
  await env.DB.prepare("UPDATE deliveries SET status = ?, error = ?, t = ?, first_sent = COALESCE(first_sent, ?) WHERE match_key = ? AND chat_id = ? AND kind = ? AND item = ?")
    .bind(ok ? "sent" : "failed", ok ? null : String(error).slice(0, 300), now, ok ? now : null, r.match, r.chat, r.kind, r.item).run();
}

export const statusOf = (env: Env, r: Delivery) => env.DB.prepare("SELECT status FROM deliveries WHERE match_key = ? AND chat_id = ? AND kind = ? AND item = ?")
  .bind(r.match, r.chat, r.kind, r.item).first<string>("status");

// POST /api/deliveries/claim, /done and /queue, GET /api/deliveries?since=
export async function deliveriesApi(request: Request, env: Env, url: URL) {
  if (url.pathname === "/api/deliveries" && request.method === "GET") {
    return Response.json({ deliveries: await listDeliveries(env, Number(url.searchParams.get("since")) || 0) });
  }
  if (request.method !== "POST") return new Response("not found", { status: 404 });
  const body = await request.json<Record<string, unknown> & { force?: boolean; jobs?: { chat?: unknown; steps?: Record<string, unknown>[] }[] }>();
  if (url.pathname === "/api/deliveries/claim") {
    const r = row(body);
    if (!r) return new Response("bad delivery", { status: 400 });
    const claimed = await claim(env, r, ["failed"], !!body.force);
    return Response.json(claimed ? { claimed } : { claimed, status: await statusOf(env, r) });
  }
  if (url.pathname === "/api/deliveries/done") {
    const r = row(body);
    if (!r) return new Response("bad delivery", { status: 400 });
    await finish(env, r, !!body.ok, String(body.error || ""));
    return Response.json({ ok: true });
  }
  if (url.pathname === "/api/deliveries/queue") {
    if (!env.DELIVERIES) return new Response("no delivery queue", { status: 501 });
    const jobs: { chat: string; steps: (Delivery & { calls: TelegramCall[] })[] }[] = [];
    for (const j of body.jobs || []) {
      const chat = String(j.chat || "");
      const steps = (j.steps || []).flatMap((s) => {
        const r = row({ ...s, chat });
        return r && validCalls(s.calls, chat) ? [{ ...r, calls: s.calls }] : [];
      });
      if (steps.length) jobs.push({ chat, steps });
    }
    if (!jobs.length) return Response.json({ queued: 0 });
    const now = Date.now();
    // queued rows count as done for bot.py and the hourly check; the consumer takes them from here
    const cond = body.force ? "" : " WHERE deliveries.status = 'failed'";
    await env.DB.batch(jobs.flatMap((j) => j.steps.map((s) => env.DB.prepare(
      "INSERT INTO deliveries (match_key, chat_id, kind, item, status, attempts, kickoff, t) VALUES (?, ?, ?, ?, 'queued', 0, ?, ?) " +
      `ON CONFLICT (match_key, chat_id, kind, item) DO UPDATE SET status = 'queued', error = NULL, t = excluded.t${cond}`,
    ).bind(s.match, s.chat, s.kind, s.item, keyKickoff(s.match), now))));
    await env.DELIVERIES.sendBatch(jobs.map((j) => ({ body: j, contentType: "json" })));
    tally("queue_ops", jobs.length); // each message written
    return Response.json({ queued: jobs.length });
  }
  return new Response("not found", { status: 404 });
}

// Only sends to the job's own chat, by file id or text: nothing the queue could be misused for.
const METHODS = ["sendMessage", "sendPhoto", "sendMediaGroup", "sendVideo"];
function validCalls(calls: unknown, chat: string): calls is TelegramCall[] {
  return Array.isArray(calls) && calls.length > 0 && calls.length <= 10 &&
    calls.every((c) => METHODS.includes(c?.method) && c.body && String(c.body.chat_id) === chat);
}

interface TelegramAnswer {
  ok: boolean;
  description?: string;
  error_code?: number;
  parameters?: { retry_after?: number };
  result?: { message_id?: number } | { message_id?: number }[];
}

export class TelegramError extends Error {
  status: number;
  retryAfter: number;
  constructor(method: string, status: number, j: TelegramAnswer | null) {
    super(`Telegram ${method}: ${j?.description || `HTTP ${status}`}`);
    this.status = j?.error_code || status;
    this.retryAfter = j?.parameters?.retry_after || 0;
  }
  // blocked, chat gone, bad file id: trying again won't help
  get permanent() {
    return this.status === 400 || this.status === 403 || this.status === 404;
  }
}

async function tgCall(env: Env, method: string, body: Record<string, unknown>) {
  const r = await fetch(`${env.TELEGRAM_API || "https://api.telegram.org"}/bot${env.TELEGRAM_BOT_TOKEN}/${method}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  const j = await r.json<TelegramAnswer>().catch(() => null);
  if (!j?.ok) throw new TelegramError(method, r.status, j);
  return j.result;
}

// Waits between tries: 30 s, 1, 2, 4, 8 minutes, then the dead-letter queue.
export const backoff = (attempts: number) => Math.min(30 * 2 ** Math.max(0, attempts - 1), 15 * 60);

// One job: this chat's steps in order. Steps already sent (by an earlier try, or another run)
// are skipped, so a retried job carries on where it stopped.
export async function sendJob(env: Env, job: DeliveryJob, now = Date.now()): Promise<{ ok: true } | { ok: false; error: unknown; step: Delivery }> {
  for (const s of job.steps) {
    const r = { match: s.match, chat: job.chat, kind: s.kind, item: s.item || "" };
    if (!(await claim(env, r, ["queued", "failed"], false, now))) continue;
    try {
      const sent: MessageRef[] = [];
      for (const call of s.calls) {
        const result = await tgCall(env, call.method, call.body);
        tally("telegram");
        for (const m of Array.isArray(result) ? result : [result]) {
          if (m?.message_id) sent.push({ chat_id: job.chat, message_id: m.message_id, t: now });
        }
      }
      await rememberMany(env, sent); // cleared the morning after, like every message
      await finish(env, r, true, "", now);
      console.log(`${r.match} -> ${r.chat}: ${r.kind} sent from the queue`);
    } catch (e) {
      await finish(env, r, false, errorText(e), now);
      return { ok: false, error: e, step: r };
    }
  }
  return { ok: true };
}

export async function consumeDeliveries(batch: Pick<MessageBatch<DeliveryJob>, "messages">, env: Env) {
  tally("queue_ops", 2 * batch.messages.length); // each message read, then deleted or retried
  for (const msg of batch.messages) {
    let res;
    try {
      res = await sendJob(env, msg.body);
    } catch (e) { // the database, most likely: try the job again later
      console.log("delivery job failed:", e instanceof Error ? e.stack : e);
      msg.retry({ delaySeconds: backoff(msg.attempts) });
      continue;
    }
    if (res.ok) { msg.ack(); continue; }
    const { error, step } = res;
    if (error instanceof TelegramError && error.permanent) {
      // e.g. they blocked the bot: marked failed, and the next run tries again from bot.py
      console.log(`${step.match} -> ${step.chat}: ${step.kind} failed for good: ${error.message}`);
      if (error.status === 400) await alertOwner(env, "a queued Telegram message", error);
      msg.ack();
      continue;
    }
    msg.retry({ delaySeconds: (error instanceof TelegramError && error.retryAfter) || backoff(msg.attempts) });
  }
}

// Jobs that failed every try: leave them for the next run, and tell the owner.
export async function consumeDeadLetters(batch: MessageBatch<DeliveryJob>, env: Env) {
  tally("queue_ops", 3 * batch.messages.length);
  for (const msg of batch.messages) {
    const job = msg.body;
    for (const s of job.steps || []) {
      await env.DB.prepare("UPDATE deliveries SET status = 'failed', t = ? WHERE match_key = ? AND chat_id = ? AND kind = ? AND item = ? AND status = 'queued'")
        .bind(Date.now(), s.match, String(job.chat), s.kind, s.item || "").run();
    }
    await alertOwner(env, "sending queued messages", new Error(`gave up on ${(job.steps || []).length} message(s) for chat ${job.chat} after ${msg.attempts} tries`));
    msg.ack();
  }
}

// What each chat has had, per match, for the hourly check: {match: {chat: {report, link, videos}}}
export type Sent = Record<string, Record<string, { report: boolean; link: boolean; videos: string[]; [kind: string]: boolean | string[] }>>;

export async function delivered(env: Env, since: number): Promise<Sent> {
  const out: Sent = {};
  for (const d of await listDeliveries(env, since)) {
    if (!DONE.includes(d.status)) continue;
    const c = ((out[d.match] ||= {})[d.chat] ||= { report: false, link: false, videos: [] });
    if (d.kind === "video") c.videos.push(d.item);
    else c[d.kind] = true;
  }
  return out;
}
