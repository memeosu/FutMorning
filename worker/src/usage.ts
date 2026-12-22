// Counting what the bot uses each day (UTC), for the admin page's quota table.
// Calls are tallied in memory as they happen and written once per request, cron or
// queue batch, so counting costs one small database write rather than one per call.

import type { Env } from "./types.ts";

const pending = new Map<string, number>();

export function tally(key: string, n = 1) {
  pending.set(key, (pending.get(key) || 0) + n);
}

export const today = (now = Date.now()) => new Date(now).toISOString().slice(0, 10);

export async function flushUsage(env: Env, now = Date.now()) {
  if (!pending.size) return;
  const items = [...pending];
  pending.clear();
  const day = today(now);
  try {
    await env.DB.batch(items.map(([key, n]) => env.DB.prepare(
      "INSERT INTO usage (day, key, n) VALUES (?, ?, ?) ON CONFLICT (day, key) DO UPDATE SET n = usage.n + excluded.n",
    ).bind(day, key, n)));
  } catch (e) { // never let counting break the bot
    console.log("usage not saved:", e instanceof Error ? e.message : e);
  }
}

// What each counter is, and the free limit it counts against (per day unless noted).
export const QUOTAS = [
  { key: "youtube_units", name: "YouTube Data API units", limit: 10000, note: "Google's free daily quota; a search costs 100" },
  { key: "queue_ops", name: "Cloudflare Queues operations", limit: 10000, note: "free plan; about 3 per message (write, read, delete)" },
  { key: "primary", name: "Data source requests (Worker)", limit: null, note: "no published limit; keep it low" },
  { key: "telegram", name: "Telegram messages sent by the queue", limit: null, note: "Telegram allows about 30 a second" },
  { key: "github_runs", name: "GitHub runs started", limit: null, note: "free: the repo is public" },
  { key: "asks", name: "/ask questions answered", limit: null, note: "each costs a fraction of a cent" },
  { key: "ask_tokens_in", name: "/ask tokens read", limit: null, note: "by the language model" },
  { key: "ask_tokens_out", name: "/ask tokens written", limit: null, note: "by the language model" },
  { key: "mcp_calls", name: "MCP tool calls", limit: null },
  { key: "signups", name: "New sign-ups", limit: "MAX_SIGNUPS_DAY" },
];

export async function usageDays(env: Env, days = 7, now = Date.now()) {
  const from = today(now - (days - 1) * 86400e3);
  const { results } = await env.DB.prepare("SELECT day, key, n FROM usage WHERE day >= ? ORDER BY day").bind(from).all<{ day: string; key: string; n: number }>();
  return results;
}

export async function usedToday(env: Env, key: string, now = Date.now()) {
  return (await env.DB.prepare("SELECT n FROM usage WHERE day = ? AND key = ?").bind(today(now), key).first<number>("n")) || 0;
}
