// The admin page, /admin: users, failed deliveries, the queue and quotas, for the owner.
//
// No password: the owner sends /admin to the bot and gets a link that works once, for
// 10 minutes. Opening it signs that browser in for 7 days (an HttpOnly cookie). Changes are
// form posts, accepted only from this page (same-origin check plus a SameSite=Strict cookie).

import type { Env, FollowRow, User } from "./types.ts";
import { isOwner, limits } from "./db.ts";
import { UA } from "./primary.ts";
import { dispatchRun, gh } from "./runs.ts";
import { MODES, applyDecision, setSignupMode, signupMode } from "./signup.ts";
import { send } from "./telegram.ts";
import { QUOTAS, today, usageDays } from "./usage.ts";
import { errorText, esc } from "./util.ts";
import { checkInitData } from "./miniapp.ts";

interface DeliveryRow {
  match_key: string;
  chat_id: string;
  kind: string;
  item: string;
  status: string;
  attempts: number;
  error: string | null;
  t: number;
}

interface RateLimit {
  limit: number;
  remaining: number;
  reset: number;
}

interface WorkflowRun {
  created_at: string;
  event: string;
  status: string;
  conclusion: string | null;
  html_url: string;
}

const COOKIE = "fm_admin";
export const LOGIN_TTL = 10 * 60e3;
export const SESSION_TTL = 7 * 86400e3;

function randomId() {
  return [...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// /admin in the owner's chat: a one-time sign-in link (a button, so Telegram never previews it)
export async function adminLink(env: Env, now = Date.now()) {
  const token = randomId();
  await env.DB.prepare("INSERT INTO admin_sessions (id, kind, expires) VALUES (?, 'login', ?)").bind(token, now + LOGIN_TTL).run();
  await send(env, env.TELEGRAM_CHAT_ID, "🔐 <b>Admin page</b>\nThe button works once, for 10 minutes. That browser then stays signed in for 7 days.", {
    reply_markup: { inline_keyboard: [[{ text: "Open the admin page", url: `${env.PUBLIC_URL}/admin/login?t=${token}` }]] },
  });
  return token;
}

async function signedIn(request: Request, env: Env, now: number) {
  const id = (request.headers.get("cookie") || "").match(new RegExp(`(?:^|;\\s*)${COOKIE}=([0-9a-f]{64})`))?.[1];
  if (!id) return null;
  const ok = await env.DB.prepare("SELECT id FROM admin_sessions WHERE id = ? AND kind = 'session' AND expires > ?").bind(id, now).first<string>("id");
  return ok ? id : null;
}

// The page sends no referrer, so browsers put "Origin: null" on its own form posts: for that
// (and no Origin at all) the browser's Sec-Fetch-Site says whether the post came from this site.
const sameOrigin = (request: Request, url: URL) => {
  const origin = request.headers.get("origin");
  return origin && origin !== "null" ? origin === url.origin : request.headers.get("sec-fetch-site") === "same-origin";
};

const HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store",
  "x-robots-tag": "noindex",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; img-src data:; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
};
const html = (body: string, status = 200, extra: Record<string, string> = {}) => new Response(body, { status, headers: { ...HEADERS, ...extra } });
const redirect = (to: string, extra: Record<string, string> = {}) => new Response(null, { status: 303, headers: { location: to, "cache-control": "no-store", ...extra } });

export async function adminRequest(request: Request, env: Env, url: URL, now = Date.now()) {
  if (url.pathname === "/admin/login" && request.method === "GET") {
    const t = url.searchParams.get("t") || "";
    const ok = /^[0-9a-f]{64}$/.test(t) && (await env.DB.prepare("DELETE FROM admin_sessions WHERE id = ? AND kind = 'login' AND expires > ? RETURNING id").bind(t, now).first<string>("id"));
    if (!ok) return html(page("Link expired", `<p class="empty">This link has been used or has expired. Send <b>/admin</b> to the bot for a new one.</p>`), 403);
    return startSession(env, now);
  }
  if (url.pathname === "/admin/tg" && request.method === "POST") {
    // from the Mini App: Telegram's signed initData says it's the owner, so sign this webview in
    const form = await request.formData().catch(() => null);
    const from = await checkInitData(env, String(form?.get("init_data") || ""), now);
    if (!from || !isOwner(env, from.id)) return html(page("Not allowed", `<p class="empty">Only the bot's owner can open this.</p>`), 403);
    return startSession(env, now);
  }
  const session = await signedIn(request, env, now);
  if (!session) {
    return html(page("Sign in", `<p class="empty">Send <b>/admin</b> to the bot from your own chat. It answers with a button that signs this browser in.</p>`), 401);
  }
  if (request.method === "POST") {
    if (!sameOrigin(request, url)) return new Response("forbidden", { status: 403 });
    if (url.pathname === "/admin/logout") {
      await env.DB.prepare("DELETE FROM admin_sessions WHERE id = ?").bind(session).run();
      return redirect("/admin", { "set-cookie": `${COOKIE}=; Path=/admin; Max-Age=0; HttpOnly; Secure; SameSite=Strict` });
    }
    let note: string;
    try {
      note = await adminAction(env, await request.formData(), now);
    } catch (e) {
      note = `⚠️ ${esc(errorText(e))}`;
    }
    return redirect(`/admin?note=${encodeURIComponent(note.replace(/<[^>]+>/g, ""))}`);
  }
  if (url.pathname !== "/admin") return new Response("not found", { status: 404 });
  return html(page("FutMorning admin", render(await adminData(env, now), env, url.searchParams.get("note"))));
}

async function startSession(env: Env, now: number) {
  const id = randomId();
  await env.DB.prepare("INSERT INTO admin_sessions (id, kind, expires) VALUES (?, 'session', ?)").bind(id, now + SESSION_TTL).run();
  return redirect("/admin", { "set-cookie": `${COOKIE}=${id}; Path=/admin; Max-Age=${SESSION_TTL / 1000}; HttpOnly; Secure; SameSite=Strict` });
}

const DELIVERY_ACTIONS: Record<string, [to: string, from: string[]]> = {
  dismiss: ["dismissed", ["failed", "sending"]], // stop trying: counts as done
  retry: ["failed", ["sending", "dismissed"]],   // stuck or dismissed: the next run sends it
};

export async function adminAction(env: Env, form: FormData, now = Date.now()) {
  const action = String(form.get("action") || "");
  if (["approve", "decline", "remove", "ban", "unban"].includes(action)) {
    return applyDecision(env, action, String(form.get("chat") || ""));
  }
  if (action === "signup") {
    await setSignupMode(env, String(form.get("mode")));
    return `Sign-up is now ${form.get("mode")}`;
  }
  const change = DELIVERY_ACTIONS[action];
  if (change) {
    const [to, from] = change;
    const r = await env.DB.prepare(`UPDATE deliveries SET status = ?, t = ? WHERE match_key = ? AND chat_id = ? AND kind = ? AND item = ? AND status IN (${from.map(() => "?").join(", ")})`)
      .bind(to, now, String(form.get("match")), String(form.get("chat")), String(form.get("kind")), String(form.get("item") || ""), ...from).run();
    return r.meta.changes ? (action === "dismiss" ? "Dismissed: it won't be tried again" : "It'll be sent by the next run") : "Nothing to change";
  }
  if (action === "run") {
    await dispatchRun(env);
    return "Run started: it sends whatever is due";
  }
  throw new Error(`unknown action ${action}`);
}

export const STUCK = 30 * 60e3; // "sending" this long: the run died mid-send

export async function adminData(env: Env, now = Date.now()) {
  const since = now - 3 * 86400e3;
  const [users, follows, counts, problems, queued, usage, mode, github, runs] = await Promise.all([
    env.DB.prepare("SELECT * FROM users ORDER BY CASE status WHEN 'pending' THEN 0 WHEN 'active' THEN 1 ELSE 2 END, created").all<User>().then((r) => r.results),
    env.DB.prepare("SELECT chat_id, name FROM follows ORDER BY COALESCE(pos, rowid), rowid").all<Pick<FollowRow, "chat_id" | "name">>().then((r) => r.results),
    env.DB.prepare("SELECT status, COUNT(*) AS n FROM deliveries WHERE kickoff >= ? GROUP BY status").bind(since).all<{ status: string; n: number }>().then((r) => Object.fromEntries(r.results.map((x) => [x.status, x.n])) as Record<string, number>),
    env.DB.prepare("SELECT * FROM deliveries WHERE kickoff >= ? AND (status = 'failed' OR (status = 'sending' AND t < ?)) ORDER BY t DESC LIMIT 50").bind(since, now - STUCK).all<DeliveryRow>().then((r) => r.results),
    env.DB.prepare("SELECT COUNT(*) AS n, MIN(t) AS oldest FROM deliveries WHERE status = 'queued'").first<{ n: number; oldest: number | null }>(),
    usageDays(env, 7, now),
    signupMode(env),
    githubLimit(env),
    gh(env, "/actions/workflows/football-report.yml/runs?per_page=5").then((r): WorkflowRun[] => r.workflow_runs ?? []).catch((e) => ({ error: errorText(e) })),
  ]);
  return { now, users, follows, counts, problems, queued, usage, mode, github, runs, limits: limits(env) };
}

async function githubLimit(env: Env): Promise<RateLimit | { error: string }> {
  try {
    const r = await fetch("https://api.github.com/rate_limit", {
      headers: { authorization: `Bearer ${env.GITHUB_TOKEN}`, accept: "application/vnd.github+json", "user-agent": UA },
    });
    if (!r.ok) return { error: `GitHub returned ${r.status}` };
    return (await r.json<{ resources?: { core?: RateLimit } }>()).resources?.core ?? { error: "no rate limit in the answer" };
  } catch (e) {
    return { error: errorText(e) };
  }
}

// ---------------------------------------------------------------- the page ----

const BALL = `<svg viewBox="0 0 40 40" width="26" height="26" aria-hidden="true"><circle cx="20" cy="20" r="18" fill="#fff" stroke="#11170e" stroke-width="3.4"/><polygon points="20,13.5 26.2,18 23.8,25.3 16.2,25.3 13.8,18" fill="#11170e"/><g stroke="#11170e" stroke-width="2.4"><line x1="20" y1="13.5" x2="20" y2="3.5"/><line x1="26.2" y1="18" x2="35.6" y2="15"/><line x1="23.8" y1="25.3" x2="29.7" y2="33.4"/><line x1="16.2" y1="25.3" x2="10.3" y2="33.4"/><line x1="13.8" y1="18" x2="4.4" y2="15"/></g></svg>`;

const CSS = `
:root{--cream:#f3f0e8;--ink:#11170e;--muted:#5d6458;--green:#1f8948;--green2:#30a25c;--sun:#f7c625;--line:#dcd6c8;--card:#fffdf8;--red:#b8321f}
*{box-sizing:border-box}body{margin:0;background:var(--cream);color:var(--ink);font:15px/1.45 Inter,ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif}
header{background:repeating-linear-gradient(90deg,var(--green) 0 60px,var(--green2) 60px 120px);color:#fff;padding:18px 24px;display:flex;align-items:center;gap:12px}
header h1{font-size:22px;letter-spacing:-.02em;margin:0;font-weight:800}header .sub{opacity:.85;font-size:13px}header .back{margin-left:auto;color:#fff;font-size:14px;margin-right:6px}
main{max-width:1100px;margin:0 auto;padding:20px 16px 60px}
.note{background:#fff7d6;border:1px solid var(--sun);border-radius:10px;padding:10px 14px;margin-bottom:16px}
.stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px;margin-bottom:22px}
.stat{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:12px 14px}.stat b{display:block;font-size:26px;letter-spacing:-.02em}.stat span{color:var(--muted);font-size:13px}
.stat.bad b{color:var(--red)}
section{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:16px 18px;margin-bottom:18px}
h2{font-size:17px;margin:0 0 4px;letter-spacing:-.01em}p.hint{color:var(--muted);margin:0 0 12px;font-size:13px}
.scroll{overflow-x:auto}table{border-collapse:collapse;width:100%;font-size:14px}th,td{text-align:left;padding:8px 10px;border-top:1px solid var(--line);vertical-align:top;white-space:nowrap}
th{font-weight:600;color:var(--muted);font-size:12px;text-transform:uppercase;letter-spacing:.04em;border-top:0}td.wrap{white-space:normal;min-width:140px}td.item{white-space:normal;word-break:break-all;min-width:120px}
.pill{display:inline-block;border-radius:99px;padding:1px 9px;font-size:12px;font-weight:600;background:#e7e2d5}
.pill.active,.pill.sent,.pill.success{background:#d6efdf;color:#145c30}.pill.pending,.pill.queued,.pill.in_progress{background:#fff1c2;color:#6b5200}
.pill.failed,.pill.banned,.pill.declined,.pill.failure{background:#f7dad4;color:var(--red)}.pill.sending{background:#e8e0ff;color:#3d2a8a}
form.inline{display:inline}td.act{white-space:normal}td.act div{display:flex;flex-wrap:wrap;gap:6px}button{font:inherit;font-size:13px;border:1px solid var(--line);background:#fff;border-radius:8px;padding:4px 10px;cursor:pointer;color:var(--ink)}
button:hover{border-color:var(--ink)}button.primary{background:var(--green);border-color:var(--green);color:#fff}button.danger{color:var(--red)}button[disabled]{opacity:.5;cursor:default}
.modes{display:flex;gap:8px;flex-wrap:wrap}.modes button{padding:8px 14px}.modes button.on{background:var(--ink);color:#fff;border-color:var(--ink)}
.bar{height:8px;background:#ece7da;border-radius:99px;min-width:120px;overflow:hidden}.bar i{display:block;height:100%;background:var(--green)}.bar i.hot{background:var(--red)}
.spark{display:flex;align-items:flex-end;gap:2px;height:22px}.spark i{width:7px;background:var(--green2);border-radius:2px 2px 0 0;min-height:1px}
.muted{color:var(--muted)}.empty{color:var(--muted);padding:6px 0}a{color:var(--green)}
`;

function page(title: string, body: string) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title><style>${CSS}</style></head><body>${body}</body></html>`;
}

const attr = (s: unknown) => esc(s).replace(/"/g, "&quot;");
const fmt = (ms: number, tz: string) => (ms ? new Intl.DateTimeFormat("en-GB", { timeZone: tz, day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }).format(new Date(ms)) : "never");
const ago = (ms: number | null, now: number) => {
  if (!ms) return "never";
  const m = Math.round((now - ms) / 60e3);
  return m < 1 ? "just now" : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} d ago`;
};
const pill = (s: string) => `<span class="pill ${attr(s)}">${esc(s)}</span>`;
const btn = (fields: Record<string, string>, label: string, cls = "", confirm = "") => `<form class="inline" method="post" action="/admin">${Object.entries(fields)
  .map(([k, v]) => `<input type="hidden" name="${attr(k)}" value="${attr(v)}">`).join("")}<button class="${cls}"${confirm ? ` title="${attr(confirm)}"` : ""}>${label}</button></form>`;
const matchLabel = (key: string) => key.replace(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})-(\d+)$/, "$3/$2 $4:$5 · #$6");

export function render(d: Awaited<ReturnType<typeof adminData>>, env: Env, note: string | null) {
  const { now, users, follows, counts, problems, queued, usage, mode, github, runs, limits: lim } = d;
  const ownerTz = users.find((u) => isOwner(env, u.chat_id))?.tz || "UTC";
  const name = Object.fromEntries(users.map((u) => [u.chat_id, isOwner(env, u.chat_id) ? "you" : u.name]));
  const places = users.filter((u) => u.status === "active" || u.status === "pending").length;
  const waiting = users.filter((u) => u.status === "pending").length;
  const day = today(now);
  const todayOf = (key: string) => usage.find((r) => r.day === day && r.key === key)?.n || 0;
  const reportsToday = (u: User) => (u.reports_day === new Intl.DateTimeFormat("en-CA", { timeZone: u.tz }).format(new Date(now)) ? u.reports_count : 0);
  const stuck = problems.filter((p) => p.status === "sending").length, failed = problems.length - stuck;

  const stats = ([
    [`${places}/${lim.users}`, "places used"],
    [waiting, "waiting for you", waiting > 0],
    [`${todayOf("signups")}/${lim.signupsPerDay}`, "open sign-ups today"],
    [queued?.n || 0, queued?.n ? `in the queue, oldest ${ago(queued.oldest, now)}` : "in the queue"],
    [counts.sent || 0, "sent, last 3 days"],
    [failed + stuck, "failed or stuck", failed + stuck > 0],
  ] as [number | string, string, boolean?][]).map(([v, l, bad]) => `<div class="stat${bad ? " bad" : ""}"><b>${esc(v)}</b><span>${esc(l)}</span></div>`).join("");

  const modeHint: Record<string, string> = { open: `Anyone can join with /start, up to ${lim.signupsPerDay} a day; after that they wait for you.`, approval: "Everyone who sends /start waits for your ✅.", closed: "Nobody new can join." };
  const signup = `<section><h2>Sign-up</h2><p class="hint">${esc(modeHint[mode])} Always: at most ${lim.users} people, ${lim.perMinute} messages a minute each, and anyone who hasn't picked a team after 3 days is removed.</p>
    <div class="modes">${MODES.map((m) => btn({ action: "signup", mode: m }, m.charAt(0).toUpperCase() + m.slice(1), m === mode ? "on" : "")).join("")}</div></section>`;

  const userRows = users.map((u) => {
    const teams = follows.filter((f) => f.chat_id === u.chat_id).map((f) => f.name).join(", ");
    const owner = isOwner(env, u.chat_id);
    const actions = owner ? `<span class="muted">owner</span>` : ({
      pending: btn({ action: "approve", chat: u.chat_id }, "✅ Approve", "primary") + btn({ action: "decline", chat: u.chat_id }, "Decline") + btn({ action: "ban", chat: u.chat_id }, "Ban", "danger"),
      active: btn({ action: "remove", chat: u.chat_id }, "Remove") + btn({ action: "ban", chat: u.chat_id }, "Ban", "danger"),
    } as Record<string, string>)[u.status] || btn({ action: "unban", chat: u.chat_id }, "Let them ask again");
    return `<tr><td><b>${esc(owner ? `${u.name} (you)` : u.name)}</b><br><span class="muted">${esc(u.chat_id)}</span></td><td>${pill(u.status)}</td><td>${u.source ? esc(u.source) : '<span class="muted">—</span>'}</td>
      <td class="wrap">${esc(teams) || '<span class="muted">none yet</span>'}</td><td>${esc(u.tz)}<br><span class="muted">${u.window_on ? `${esc(u.window_start)}–${esc(u.window_end)}` : "every match"}</span></td>
      <td>${esc(fmt(u.created, ownerTz))}</td><td>${esc(ago(u.last_seen, now))}</td><td>${esc(reportsToday(u))}/${owner ? "∞" : lim.reports}</td><td class="act"><div>${actions}</div></td></tr>`;
  }).join("");
  const usersSection = `<section><h2>Users</h2><p class="hint">Removing frees the place (they can /start again); banning makes the bot ignore them.</p>
    <div class="scroll"><table><tr><th>Who</th><th>Status</th><th>From</th><th>Teams</th><th>Time zone · window</th><th>Joined</th><th>Last seen</th><th>/report today</th><th></th></tr>${userRows}</table></div></section>`;

  const problemRows = problems.map((p) => {
    const status = p.status === "sending" ? "stuck" : "failed";
    const keys = { match: p.match_key, chat: p.chat_id, kind: p.kind, item: p.item };
    return `<tr><td>${esc(matchLabel(p.match_key))}</td><td>${esc(name[p.chat_id] || p.chat_id)}</td><td class="item">${esc(p.kind)}${p.item ? `<br><span class="muted">${esc(p.item.slice(0, 50))}</span>` : ""}</td>
      <td class="wrap">${pill(p.status === "sending" ? "sending" : "failed")} <span class="muted">${status === "stuck" ? "run died mid-send" : ""}</span></td><td>${esc(p.attempts)}</td>
      <td class="wrap">${esc(p.error || "")}</td><td>${esc(ago(p.t, now))}</td>
      <td class="act"><div>${status === "stuck" ? btn({ action: "retry", ...keys }, "Send again") : ""}${btn({ action: "dismiss", ...keys }, "Dismiss")}</div></td></tr>`;
  }).join("");
  const deliveries = `<section><h2>Deliveries</h2><p class="hint">Failed messages are tried again by the next run. "Stuck" means a run died while sending, so it may or may not have arrived: it isn't resent unless you say so.</p>
    ${problems.length ? `<div class="scroll"><table><tr><th>Match</th><th>To</th><th>What</th><th>Status</th><th>Tries</th><th>Error</th><th>When</th><th></th></tr>${problemRows}</table></div>` : '<p class="empty">Nothing failed in the last 3 days.</p>'}
    <p class="hint" style="margin-top:12px">Last 3 days: ${Object.entries(counts).map(([s, n]) => `${pill(s)} ${esc(n)}`).join(" ") || "nothing sent"}</p></section>`;

  const days = [...Array(7)].map((_, i) => today(now - (6 - i) * 86400e3));
  const quotaRows = QUOTAS.map((q) => {
    const limit = q.limit === "MAX_SIGNUPS_DAY" ? lim.signupsPerDay : (q.limit as number | null);
    const n = todayOf(q.key), series = days.map((dd) => usage.find((r) => r.day === dd && r.key === q.key)?.n || 0);
    const top = Math.max(1, ...series), pct = limit ? Math.min(100, Math.round((100 * n) / limit)) : 0;
    return `<tr><td><b>${esc(q.name)}</b>${q.note ? `<br><span class="muted">${esc(q.note)}</span>` : ""}</td><td>${esc(n.toLocaleString("en"))}${limit ? ` <span class="muted">/ ${esc(limit.toLocaleString("en"))}</span>` : ""}</td>
      <td>${limit ? `<div class="bar"><i class="${pct >= 80 ? "hot" : ""}" style="width:${pct}%"></i></div>` : '<span class="muted">no limit</span>'}</td>
      <td><div class="spark" title="${attr(series.join(", "))}">${series.map((v) => `<i style="height:${Math.round((100 * v) / top)}%"></i>`).join("")}</div></td></tr>`;
  }).join("");
  const ghLine = "error" in github ? `<span class="muted">GitHub: ${esc(github.error)}</span>`
    : `GitHub API: <b>${esc(github.remaining)}</b> of ${esc(github.limit)} requests left this hour (resets ${esc(fmt(github.reset * 1000, ownerTz))})`;
  const quotas = `<section><h2>Quotas</h2><p class="hint">Today (UTC) and the last 7 days. Free limits are per day.</p>
    <div class="scroll"><table><tr><th>What</th><th>Today</th><th></th><th>7 days</th></tr>${quotaRows}</table></div><p class="hint" style="margin-top:12px">${ghLine}</p></section>`;

  const runRows = Array.isArray(runs) ? runs.map((r) => `<tr><td>${esc(fmt(Date.parse(r.created_at), ownerTz))}</td><td>${esc(r.event)}</td>
    <td>${pill(r.status === "completed" ? r.conclusion ?? "" : r.status)}</td><td><a href="${attr(r.html_url)}" rel="noreferrer">log</a></td></tr>`).join("") : "";
  const runsSection = `<section><h2>Report runs</h2><p class="hint">The GitHub runs that draw and send the reports.</p>
    ${runRows ? `<div class="scroll"><table><tr><th>Started</th><th>By</th><th>Result</th><th></th></tr>${runRows}</table></div>` : `<p class="empty">${esc("error" in runs ? runs.error : "No runs yet.")}</p>`}
    <p style="margin-top:12px">${btn({ action: "run" }, "Start a run now", "primary")} <span class="muted">sends whatever is due; nothing is sent twice</span></p></section>`;

  const where = env.DEPLOY_ENV === "staging" ? " · staging" : "";
  return `<header>${BALL}<div><h1>FutMorning admin</h1><div class="sub">${esc(fmt(now, ownerTz))} (${esc(ownerTz)})${esc(where)}</div></div>
    <a class="back" href="/app">Settings app</a><form method="post" action="/admin/logout"><button>Sign out</button></form></header>
    <main>${note ? `<div class="note">${esc(note)}</div>` : ""}<div class="stats">${stats}</div>${signup}${usersSection}${deliveries}${quotas}${runsSection}</main>`;
}
