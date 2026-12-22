// Reliability in numbers, for the public status page (/status, /status.json): how long after
// full time reports arrive, how many messages get through, and what the match analysis costs.
// Totals only: nothing here can be traced to a person.

import { usageDays } from "./usage.ts";
import type { Env } from "./types.ts";
import { DAY } from "./util.ts";

export const WINDOW_DAYS = 30;

const n = (v: unknown) => (Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : 0);

// POST /api/analyses: what one match analysis took, from bot.py.
export async function saveAnalysis(env: Env, body: unknown, now = Date.now()): Promise<Response> {
  const a = (body ?? {}) as Record<string, unknown>;
  if (!/^\d{8}T\d{4}-\d+$/.test(String(a.match_key)) || typeof a.model !== "string") return new Response("bad analysis", { status: 400 });
  await env.DB.prepare("INSERT OR REPLACE INTO analyses (match_key, focus, model, seconds, input_tokens, cached_tokens, output_tokens, cost_usd, tool_calls, unsupported_first, revised, dropped, t) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .bind(String(a.match_key), String(a.focus ?? "").slice(0, 20), a.model.slice(0, 80), n(a.seconds), n(a.input_tokens), n(a.cached_tokens), n(a.output_tokens),
      a.cost_usd === null || a.cost_usd === undefined ? null : n(a.cost_usd), n(a.tool_calls), n(a.unsupported_first), a.revised ? 1 : 0, n(a.dropped), now).run();
  return Response.json({ ok: true });
}

// The value p of the way up (nearest rank), or null for none.
export function percentile(values: number[], p: number): number | null {
  if (!values.length) return null;
  const v = [...values].sort((a, b) => a - b);
  return v[Math.max(0, Math.ceil(p * v.length) - 1)]!;
}

export async function reliability(env: Env, now = Date.now()) {
  const since = now - WINDOW_DAYS * DAY;
  const [waits, counts, matches, analyses, usage] = await Promise.all([
    // Reports sent by the hourly check. Left out: matches that ended before the person joined, and
    // reports more than 12 hours after kickoff, which only /report sends.
    env.DB.prepare("SELECT d.first_sent - m.finished_at AS ms FROM deliveries d JOIN matches m ON m.match_id = substr(d.match_key, instr(d.match_key, '-') + 1) " +
      "LEFT JOIN users u ON u.chat_id = d.chat_id WHERE d.kind = 'report' AND d.kickoff >= ? AND d.first_sent IS NOT NULL AND m.finished_at IS NOT NULL " +
      "AND d.first_sent >= m.finished_at AND d.first_sent < d.kickoff + ? AND COALESCE(u.created, 0) < m.finished_at").bind(since, 12 * 3600e3).all<{ ms: number }>(),
    env.DB.prepare("SELECT status, COUNT(*) AS n FROM deliveries WHERE kickoff >= ? AND t < ? GROUP BY status").bind(since, now - 3600e3).all<{ status: string; n: number }>(),
    env.DB.prepare("SELECT COUNT(DISTINCT match_key) AS n FROM deliveries WHERE kickoff >= ? AND status = 'sent'").bind(since).first<number>("n"),
    env.DB.prepare("SELECT COUNT(*) AS n, COUNT(cost_usd) AS priced, SUM(cost_usd) AS cost, AVG(seconds) AS seconds, SUM(CASE WHEN unsupported_first > 0 THEN 1 ELSE 0 END) AS caught, SUM(dropped) AS dropped FROM analyses WHERE t >= ?")
      .bind(since).first<{ n: number; priced: number; cost: number | null; seconds: number | null; caught: number | null; dropped: number | null }>(),
    usageDays(env, WINDOW_DAYS, now),
  ]);
  const by = Object.fromEntries(counts.results.map((r) => [r.status, r.n]));
  const sent = by.sent ?? 0, tried = sent + (by.failed ?? 0) + (by.sending ?? 0) + (by.dismissed ?? 0) + (by.queued ?? 0);
  const minutes = waits.results.map((r) => r.ms / 60e3);
  const total = (key: string) => usage.filter((r) => r.key === key).reduce((sum, r) => sum + r.n, 0);
  const round = (v: number | null, d = 0) => (v === null ? null : Number(v.toFixed(d)));
  return {
    days: WINDOW_DAYS, updated: new Date(now).toISOString(),
    matches: matches ?? 0,
    minutes_after_full_time: { reports: minutes.length, median: round(percentile(minutes, 0.5)), p95: round(percentile(minutes, 0.95)) },
    messages: { sent, not_delivered: tried - sent, success_percent: tried ? Math.floor((1000 * sent) / tried) / 10 : null, repeats_stopped: total("repeats_stopped") },
    analysis: {
      written: analyses?.n ?? 0, average_cost_usd: analyses?.priced ? round((analyses.cost ?? 0) / analyses.priced, 4) : null, average_seconds: round(analyses?.seconds ?? null),
      sent_back_for_a_number: analyses?.caught ?? 0, points_dropped: analyses?.dropped ?? 0,
    },
    questions: { answered: total("asks"), failed: total("asks_failed") },
  };
}

export type Reliability = Awaited<ReturnType<typeof reliability>>;
