// The API bot.py uses (/api/...): users, match state, channels, pictures, the deliveries ledger,
// match history and usage. index.ts has checked the key.

import { apiUsers } from "./db.ts";
import { deliveriesApi } from "./deliveries.ts";
import { matchesApi } from "./history.ts";
import { saveAnalysis } from "./metrics.ts";
import { type MessageRef, rememberMany } from "./telegram.ts";
import type { Env } from "./types.ts";
import { tally } from "./usage.ts";

export async function botApi(request: Request, env: Env, url: URL): Promise<Response> {
  if (url.pathname === "/api/users") return Response.json({ users: await apiUsers(env) });
  if (url.pathname === "/api/state" && request.method === "GET") {
    const since = Number(url.searchParams.get("since")) || 0;
    const { results } = await env.DB.prepare("SELECT key, value FROM state WHERE t >= ? AND key NOT LIKE '\\_%' ESCAPE '\\'").bind(since).all<{ key: string; value: string }>();
    return Response.json({ entries: Object.fromEntries(results.map((r) => [r.key, JSON.parse(r.value)])) });
  }
  if (url.pathname === "/api/state" && request.method === "POST") {
    const { entries = {} } = await request.json<{ entries?: Record<string, { kickoff?: string }> }>();
    const rows = Object.entries(entries);
    if (rows.length) {
      await env.DB.batch(rows.map(([key, v]) => env.DB.prepare("INSERT OR REPLACE INTO state (key, value, t) VALUES (?, ?, ?)")
        .bind(key, JSON.stringify(v), Date.parse(v.kickoff ?? "") || Date.now())));
    }
    return Response.json({ ok: true, stored: rows.length });
  }
  if (url.pathname === "/api/channels" && request.method === "GET") {
    const { results } = await env.DB.prepare("SELECT key, ids, t FROM channels").all<{ key: string; ids: string; t: number }>();
    return Response.json({ channels: Object.fromEntries(results.map((r) => [r.key, { ids: JSON.parse(r.ids), t: r.t }])) });
  }
  if (url.pathname === "/api/channels" && request.method === "POST") {
    const { channels = {} } = await request.json<{ channels?: Record<string, string[]> }>();
    const rows = Object.entries(channels).filter(([key, ids]) => /^(team|league):\d+$/.test(key) &&
      Array.isArray(ids) && ids.length <= 5 && ids.every((id) => /^UC[\w-]{22}$/.test(id)));
    if (rows.length) {
      await env.DB.batch(rows.map(([key, ids]) => env.DB.prepare("INSERT OR REPLACE INTO channels (key, ids, t) VALUES (?, ?, ?)")
        .bind(key, JSON.stringify(ids), Date.now())));
    }
    return Response.json({ ok: true, stored: rows.length });
  }
  if (url.pathname === "/api/images" && request.method === "GET") {
    const { results } = await env.DB.prepare("SELECT key, t, sig, pos FROM images").all<{ key: string; t: number; sig: string | null; pos: number }>();
    return Response.json({ images: Object.fromEntries(results.map((r) => [r.key, { t: r.t, sig: r.sig, pos: r.pos }])) });
  }
  if (url.pathname === "/api/images" && request.method === "POST") {
    const { key = "", title = "", pos = 0, png, sig = null } = await request.json<{ key?: string; title?: string; pos?: number; png?: unknown; sig?: string | null }>();
    if (!/^(next:-?\d+|table:-?\d+:[\w-]+)$/.test(key) || typeof png !== "string") {
      return new Response("bad image", { status: 400 });
    }
    const bytes = Uint8Array.from(atob(png), (ch) => ch.charCodeAt(0));
    if (bytes.length > 1.8e6) return new Response("image too big", { status: 413 });
    await env.DB.prepare("INSERT OR REPLACE INTO images (key, id, title, pos, png, t, sig) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .bind(key, crypto.randomUUID(), String(title).slice(0, 80), Number(pos) || 0, bytes, Date.now(), sig ? String(sig).slice(0, 20000) : null).run();
    return Response.json({ ok: true });
  }
  if (url.pathname === "/api/deliveries" || url.pathname.startsWith("/api/deliveries/")) return deliveriesApi(request, env, url);
  if (url.pathname === "/api/matches" || url.pathname.startsWith("/api/matches/")) return matchesApi(request, env, url);
  if (url.pathname === "/api/analyses" && request.method === "POST") return saveAnalysis(env, await request.json());
  if (url.pathname === "/api/usage" && request.method === "POST") { // bot.py's YouTube quota use
    const n = Number((await request.json<{ youtube_units?: number }>()).youtube_units);
    if (Number.isInteger(n) && n > 0 && n <= 100000) tally("youtube_units", n);
    return Response.json({ ok: true });
  }
  if (url.pathname === "/api/messages" && request.method === "POST") {
    const { messages = [] } = await request.json<{ messages?: MessageRef[] }>();
    await rememberMany(env, messages);
    return Response.json({ ok: true, stored: messages.length });
  }
  return new Response("not found", { status: 404 });
}
