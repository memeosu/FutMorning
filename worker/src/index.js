// Telegram commands for the football report bot, running on Cloudflare Workers.
//
// Telegram pushes each message to /telegram (a webhook), so replies are instant.
// The heavy work (images, video) still runs on GitHub Actions: /report and the
// button under /last start the workflow for that match.
//
// Secrets: TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID, WEBHOOK_SECRET, GITHUB_TOKEN
// Vars:    GITHUB_REPO ("owner/name"), CONFIG_PATH ("teams.json")
// KV:      MESSAGES (ids of command/reply messages, cleared every morning)

const FOTMOB = "https://www.fotmob.com/api/data";
const UA = "football-report/2.0";

const HELP = [
  "<b>Commands</b>",
  "/next: next match for each team",
  "/last: last result, with a button for the full card + highlights",
  "/table: league table",
  "/teams: teams you follow",
  "/follow <i>team</i>: follow a team, e.g. <code>/follow Liverpool</code>",
  "/unfollow <i>team</i>: stop following",
  "/report: send the full card + highlights of the last match now",
  "",
  "Add a team name to /next, /last or /table to ask about any team, e.g. <code>/table Arsenal</code>.",
].join("\n");

const COMMANDS = [
  ["next", "Next match"],
  ["last", "Last result"],
  ["table", "League table"],
  ["teams", "Teams you follow"],
  ["follow", "Follow a team: /follow Liverpool"],
  ["unfollow", "Stop following a team"],
  ["report", "Full card + highlights of the last match"],
  ["help", "What the bot can do"],
];

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/telegram" && request.method === "POST") {
      if (request.headers.get("X-Telegram-Bot-Api-Secret-Token") !== env.WEBHOOK_SECRET) {
        return new Response("forbidden", { status: 403 });
      }
      const update = await request.json();
      ctx.waitUntil(handleUpdate(update, env).catch((e) => console.log("update failed", e.stack || e)));
      return new Response("ok");
    }
    if (url.pathname === "/setup" && url.searchParams.get("key") === env.WEBHOOK_SECRET) {
      return Response.json(await setup(url.origin, env));
    }
    return new Response("football report bot", { status: 200 });
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(clearOld(env));
  },
};

// ------------------------------------------------------------ telegram ----
async function tg(env, method, body) {
  const r = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const j = await r.json();
  if (!j.ok) throw new Error(`Telegram ${method}: ${j.description}`);
  return j.result;
}

async function reply(env, text, extra = {}) {
  const msg = await tg(env, "sendMessage", {
    chat_id: env.TELEGRAM_CHAT_ID,
    text,
    parse_mode: "HTML",
    link_preview_options: { is_disabled: true },
    ...extra,
  });
  await remember(env, msg.message_id);
  return msg;
}

async function setup(origin, env) {
  const webhook = await tg(env, "setWebhook", {
    url: `${origin}/telegram`,
    secret_token: env.WEBHOOK_SECRET,
    allowed_updates: ["message", "callback_query"],
    drop_pending_updates: true,
  });
  const commands = await tg(env, "setMyCommands", {
    commands: COMMANDS.map(([command, description]) => ({ command, description })),
  });
  return { webhook, commands };
}

// ---------------------------------------------------- message clear-up ----
// Command and reply messages are deleted the next morning, like the reports.
async function remember(env, id) {
  if (!env.MESSAGES) return;
  const ids = JSON.parse((await env.MESSAGES.get("ids")) || "[]");
  ids.push({ id, t: Date.now() });
  await env.MESSAGES.put("ids", JSON.stringify(ids.slice(-500)));
}

async function clearOld(env) {
  if (!env.MESSAGES) return;
  const cfg = await loadConfig(env).catch(() => ({}));
  if (cfg.clear_after_days === 0) return;
  const days = cfg.clear_after_days || 1;
  const cutoff = startOfDay(Date.now(), cfg.timezone || "Asia/Singapore") - (days - 1) * 86400e3;
  const ids = JSON.parse((await env.MESSAGES.get("ids")) || "[]");
  const old = ids.filter((m) => m.t < cutoff);
  const keep = ids.filter((m) => m.t >= cutoff);
  const fresh = old.filter((m) => Date.now() - m.t < 47 * 3600e3).map((m) => m.id); // Telegram: 48 h max
  for (let i = 0; i < fresh.length; i += 100) {
    try {
      await tg(env, "deleteMessages", { chat_id: env.TELEGRAM_CHAT_ID, message_ids: fresh.slice(i, i + 100) });
    } catch (e) {
      console.log("delete failed", e.message);
    }
  }
  await env.MESSAGES.put("ids", JSON.stringify(keep));
}

// ------------------------------------------------------------ commands ----
async function handleUpdate(update, env) {
  const chatId = String(update.message?.chat?.id ?? update.callback_query?.message?.chat?.id ?? "");
  if (chatId !== String(env.TELEGRAM_CHAT_ID)) return; // only you can use the bot

  if (update.callback_query) {
    const q = update.callback_query;
    const [action, matchId] = (q.data || "").split(":");
    if (action === "report") {
      await startReport(env, matchId);
      await tg(env, "answerCallbackQuery", { callback_query_id: q.id, text: "Sending card + highlights (about 2 min)" });
    } else {
      await tg(env, "answerCallbackQuery", { callback_query_id: q.id });
    }
    return;
  }

  const msg = update.message;
  if (!msg?.text) return;
  await remember(env, msg.message_id);
  const m = msg.text.trim().match(/^\/(\w+)(?:@\w+)?\s*(.*)$/s);
  if (!m) return reply(env, "Send /help to see the commands.");
  const [, cmd, arg] = [m[0], m[1].toLowerCase(), m[2].trim()];

  try {
    const handler = {
      start: () => reply(env, HELP),
      help: () => reply(env, HELP),
      next: () => cmdNext(env, arg),
      last: () => cmdLast(env, arg),
      table: () => cmdTable(env, arg),
      teams: () => cmdTeams(env),
      follow: () => cmdFollow(env, arg),
      unfollow: () => cmdUnfollow(env, arg),
      report: () => cmdReport(env, arg),
    }[cmd];
    if (!handler) return reply(env, "I don't know that one. Send /help to see the commands.");
    await tg(env, "sendChatAction", { chat_id: env.TELEGRAM_CHAT_ID, action: "typing" });
    await handler();
  } catch (e) {
    console.log(cmd, "failed", e.stack || e);
    await reply(env, `⚠️ /${cmd} failed: ${esc(e.message)}`);
  }
}

// Teams to answer about: the one named in the command, or every followed team.
async function targetTeams(env, arg) {
  const cfg = await loadConfig(env);
  if (!arg) return { cfg, teams: cfg.teams };
  const own = cfg.teams.find((t) => sameName(t.name, arg));
  if (own) return { cfg, teams: [own] };
  const found = await searchTeam(arg);
  if (!found) throw new Error(`no team called "${arg}"`);
  return { cfg, teams: [{ name: found.name, fotmob: Number(found.id) }] };
}

async function cmdNext(env, arg) {
  const { cfg, teams } = await targetTeams(env, arg);
  const tz = cfg.timezone || "Asia/Singapore";
  const lines = [];
  for (const t of teams) {
    const d = await fotmobTeam(t.fotmob);
    const fx = nextFixture(d);
    if (!fx) {
      lines.push(`<b>${esc(t.name)}</b>: no match scheduled`);
      continue;
    }
    const ko = new Date(fx.status.utcTime);
    const home = fx.home.id === t.fotmob;
    const inWindow = cfg.teams.some((x) => x.fotmob === t.fotmob) && kickoffInWindow(ko, cfg);
    lines.push(
      `📅 <b>${esc(t.name)}</b> v ${esc(fx.opponent.name)} (${home ? "H" : "A"})\n` +
        `${fmtDate(ko, tz)} · in ${until(ko)}` +
        (fx.tournament?.name ? ` · ${esc(fx.tournament.name)}` : "") +
        (inWindow ? "\n🌅 Report and highlights by 8am" : ""),
    );
  }
  await reply(env, lines.join("\n\n"));
}

async function cmdLast(env, arg) {
  const { cfg, teams } = await targetTeams(env, arg);
  const tz = cfg.timezone || "Asia/Singapore";
  for (const t of teams) {
    const d = await fotmobTeam(t.fotmob);
    const fx = lastFixture(d);
    if (!fx) {
      await reply(env, `<b>${esc(t.name)}</b>: no recent match`);
      continue;
    }
    const details = await fetchJson(`${FOTMOB}/matchDetails?matchId=${fx.id}`).catch(() => null);
    const ko = new Date(fx.status.utcTime);
    const us = fx.home.id === t.fotmob ? fx.home.score : fx.away.score;
    const them = fx.home.id === t.fotmob ? fx.away.score : fx.home.score;
    const icon = us > them ? "✅" : us < them ? "❌" : "🟰";
    let text =
      `${icon} <b>${esc(fx.home.name)} ${fx.home.score}–${fx.away.score} ${esc(fx.away.name)}</b>\n` +
      `${esc(fx.tournament?.name || "")} · ${fmtDate(ko, tz)}`;
    const goals = details ? goalLines(details) : [];
    if (goals.length) text += "\n\n" + goals.join("\n");
    const followed = cfg.teams.some((x) => x.fotmob === t.fotmob);
    await reply(env, text, followed ? {
      reply_markup: { inline_keyboard: [[{ text: "📊 Full card + highlights", callback_data: `report:${fx.id}` }]] },
    } : {});
  }
}

async function cmdReport(env, arg) {
  const { teams } = await targetTeams(env, arg);
  const d = await fotmobTeam(teams[0].fotmob);
  const fx = lastFixture(d);
  if (!fx) return reply(env, "No recent match to report.");
  await startReport(env, fx.id);
  await reply(env, `⏳ Sending the card + highlights for ${esc(fx.home.name)} v ${esc(fx.away.name)} (about 2 min).`);
}

async function cmdTable(env, arg) {
  const { cfg, teams } = await targetTeams(env, arg);
  const seen = new Set();
  for (const t of teams) {
    const d = await fotmobTeam(t.fotmob);
    const tbl = leagueTable(d, t.fotmob);
    if (!tbl) {
      await reply(env, `<b>${esc(t.name)}</b>: no league table`);
      continue;
    }
    if (seen.has(tbl.league)) continue;
    seen.add(tbl.league);
    const ids = new Set(teams.map((x) => x.fotmob));
    const rows = tbl.rows.map((r) => {
      const mark = ids.has(r.id) ? "▶" : " ";
      const gd = (r.goalConDiff > 0 ? "+" : "") + r.goalConDiff;
      return `${mark}${pad(r.idx, 2)} ${padEnd(shortName(r.name, cfg.short_names), 13)} ${pad(r.played, 2)} ${pad(gd, 3)} ${pad(r.pts, 3)}`;
    });
    const head = `  #  Team          P  GD Pts`;
    await reply(env, `🏆 <b>${esc(tbl.league)}</b>\n<pre>${esc([head, ...rows].join("\n"))}</pre>`);
  }
}

async function cmdTeams(env) {
  const cfg = await loadConfig(env);
  const lines = cfg.teams.map((t) => {
    const video = t.espn != null ? "video ✓" : "no ESPN video";
    const yt = (t.youtube || []).length ? "YouTube ✓" : "no YouTube";
    return `• <b>${esc(t.name)}</b> (${video}, ${yt})`;
  });
  await reply(env, `<b>Following</b>\n${lines.join("\n")}\n\nReports cover matches kicking off ${cfg.window_start || "01:00"}–${cfg.window_end || "08:00"}.`);
}

async function cmdFollow(env, arg) {
  if (!arg) return reply(env, "Which team? e.g. <code>/follow Liverpool</code>");
  const { cfg, sha } = await loadConfigWithSha(env);
  const found = await searchTeam(arg);
  if (!found) return reply(env, `Couldn't find a team called "${esc(arg)}".`);
  const fotmob = Number(found.id);
  if (cfg.teams.some((t) => t.fotmob === fotmob)) return reply(env, `Already following <b>${esc(found.name)}</b>.`);

  const espn = await espnTeamId(found.name, found.leagueName).catch(() => null);
  const team = { name: found.name, fotmob, espn, youtube: [] };
  if (espn == null) delete team.espn;
  cfg.teams.push(team);
  await saveConfig(env, cfg, sha, `follow ${found.name}`);
  await reply(env,
    `✅ Now following <b>${esc(found.name)}</b> (${esc(found.leagueName || "")}).\n` +
      (espn != null ? "Highlights video comes from ESPN where it has the rights." : "ESPN doesn't list this team, so there's no video.") +
      "\nTo also get the club's YouTube highlights link, add its channel id to <code>youtube</code> in teams.json.");
}

async function cmdUnfollow(env, arg) {
  if (!arg) return reply(env, "Which team? e.g. <code>/unfollow Liverpool</code>");
  const { cfg, sha } = await loadConfigWithSha(env);
  const team = cfg.teams.find((t) => sameName(t.name, arg));
  if (!team) return reply(env, `You don't follow "${esc(arg)}". /teams shows who you follow.`);
  if (cfg.teams.length === 1) return reply(env, "That's your only team: follow another one first.");
  cfg.teams = cfg.teams.filter((t) => t !== team);
  await saveConfig(env, cfg, sha, `unfollow ${team.name}`);
  await reply(env, `Stopped following <b>${esc(team.name)}</b>.`);
}

// -------------------------------------------------------------- FotMob ----
async function fetchJson(url, init = {}) {
  const r = await fetch(url, { ...init, headers: { "user-agent": UA, accept: "application/json", ...(init.headers || {}) } });
  if (!r.ok) throw new Error(`${new URL(url).hostname} returned ${r.status}`);
  return r.json();
}

const fotmobTeam = (id) => fetchJson(`${FOTMOB}/teams?id=${id}`);

async function searchTeam(term) {
  const groups = await fetchJson(`${FOTMOB}/search/suggest?term=${encodeURIComponent(term)}`);
  const teams = groups.flatMap((g) => g.suggestions || []).filter((s) => s.type === "team");
  // the best match FotMob gives, preferring men's senior teams
  const plain = teams.filter((s) => !/\((W)\)|U\d\d|\bII\b|\bB$/.test(s.name));
  return plain[0] || teams[0] || null;
}

function fixtures(d) {
  return d?.fixtures?.allFixtures?.fixtures || [];
}

function nextFixture(d) {
  const now = Date.now();
  return fixtures(d).find((f) => !f.status.finished && !f.status.cancelled && new Date(f.status.utcTime) > now - 3 * 3600e3) || null;
}

function lastFixture(d) {
  const done = fixtures(d).filter((f) => f.status.finished);
  return done[done.length - 1] || null;
}

function goalLines(details) {
  const ev = details?.header?.events || {};
  const lines = [];
  for (const [side, key] of [["home", "homeTeamGoals"], ["away", "awayTeamGoals"]]) {
    for (const goals of Object.values(ev[key] || {})) {
      for (const g of goals) {
        if (g.isPenaltyShootoutEvent) continue;
        const min = g.overloadTime ? `${g.time}+${g.overloadTime}'` : `${g.time}'`;
        const tag = g.ownGoal ? " (OG)" : g.suffix ? ` (${g.suffix})` : "";
        lines.push({ t: g.time * 100 + (g.overloadTime || 0), s: `⚽ ${min} ${esc(g.fullName || g.nameStr)}${esc(tag)}` });
      }
    }
  }
  const reds = [...Object.values(ev.homeTeamRedCards || {}), ...Object.values(ev.awayTeamRedCards || {})].flat();
  for (const r of reds) lines.push({ t: r.time * 100, s: `🟥 ${r.time}' ${esc(r.fullName || r.nameStr)}` });
  return lines.sort((a, b) => a.t - b.t).map((l) => l.s);
}

function leagueTable(d, teamId) {
  for (const entry of d?.table || []) {
    const data = entry.data || {};
    const tables = data.table ? [{ name: data.leagueName, table: data.table }] : (data.tables || []).map((x) => ({ name: `${data.leagueName} · ${x.leagueName}`, table: x.table }));
    for (const t of tables) {
      const rows = t.table?.all || [];
      if (rows.some((r) => r.id === teamId)) return { league: t.name || data.leagueName, rows };
    }
  }
  return null;
}

// ---------------------------------------------------------------- ESPN ----
async function espnTeamId(name, leagueName) {
  const j = await fetchJson(`https://site.web.api.espn.com/apis/search/v2?query=${encodeURIComponent(name)}&limit=10&type=team`);
  const teams = (j.results || []).flatMap((r) => r.contents || []).filter((c) => c.type === "team" && c.sport === "soccer");
  const pick = teams.find((c) => sameName(c.displayName, name) && (!leagueName || c.subtitle === leagueName))
    || teams.find((c) => sameName(c.displayName, name))
    || teams[0];
  const id = pick?.uid?.match(/~t:(\d+)/)?.[1];
  return id ? Number(id) : null;
}

// -------------------------------------------------------------- GitHub ----
async function gh(env, path, init = {}) {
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

async function loadConfigWithSha(env) {
  const f = await gh(env, `/contents/${env.CONFIG_PATH || "teams.json"}`);
  const text = new TextDecoder().decode(Uint8Array.from(atob(f.content.replace(/\n/g, "")), (c) => c.charCodeAt(0)));
  return { cfg: JSON.parse(text), sha: f.sha };
}

async function loadConfig(env) {
  return (await loadConfigWithSha(env)).cfg;
}

async function saveConfig(env, cfg, sha, message) {
  const bytes = new TextEncoder().encode(JSON.stringify(cfg, null, 2) + "\n");
  let bin = "";
  bytes.forEach((b) => (bin += String.fromCharCode(b)));
  await gh(env, `/contents/${env.CONFIG_PATH || "teams.json"}`, {
    method: "PUT",
    body: JSON.stringify({ message, content: btoa(bin), sha }),
  });
}

async function startReport(env, matchId) {
  if (!/^\d+$/.test(matchId || "")) throw new Error("bad match id");
  await gh(env, `/actions/workflows/football-report.yml/dispatches`, {
    method: "POST",
    body: JSON.stringify({ ref: "main", inputs: { match: String(matchId) } }),
  });
}

// ------------------------------------------------------------- helpers ----
function esc(s) {
  return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function norm(s) {
  return String(s).normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]/g, "");
}

function sameName(a, b) {
  const x = norm(a), y = norm(b);
  return x === y || (y.length >= 4 && x.includes(y));
}

// Same rules as short_team() in bot.py, plus a few names too long for the table.
const SHORT_NAMES = {
  "Manchester United": "Man Utd", "Manchester City": "Man City", "Paris Saint-Germain": "PSG",
  "Bayern München": "Bayern", "Tottenham Hotspur": "Spurs", "Borussia Dortmund": "Dortmund",
  "Wolverhampton Wanderers": "Wolves", "Brighton & Hove Albion": "Brighton",
  "Atletico Madrid": "Atlético", "Atlético Madrid": "Atlético", "Internazionale": "Inter",
  "Deportivo A Coruña": "Dépor", "Racing Santander": "Racing", "Rayo Vallecano": "Rayo",
  "Crystal Palace": "C. Palace", "Nottingham Forest": "Nottm Forest",
};

function shortName(s, custom = {}) {
  let n = custom[s] || SHORT_NAMES[s];
  if (!n) {
    let words = String(s).split(/\s+/);
    if (words.length > 1 && words[0] === "Deportivo" && words[1].length > 3) words = words.slice(1);
    const kept = words.filter((w) => !["FC", "CF", "AFC", "SC", "SSC", "AC", "SD", "UD", "CD", "RCD", "KV"].includes(w));
    n = (kept.length ? kept : words).join(" ");
  }
  return n.length > 13 ? n.slice(0, 12).trimEnd() + "." : n;
}

const pad = (v, n) => String(v).padStart(n);
const padEnd = (v, n) => String(v).padEnd(n);

function fmtDate(d, tz) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: tz, weekday: "short", day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit", hour12: false,
  }).formatToParts(d);
  const p = Object.fromEntries(parts.map((x) => [x.type, x.value]));
  return `${p.weekday} ${p.day} ${p.month}, ${p.hour}:${p.minute}`;
}

function localMinutes(d, tz) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "2-digit", minute: "2-digit", hour12: false })
    .formatToParts(d).map((x) => [x.type, x.value]));
  return (Number(p.hour) % 24) * 60 + Number(p.minute);
}

function kickoffInWindow(d, cfg) {
  const toMin = (s) => Number(s.split(":")[0]) * 60 + Number(s.split(":")[1]);
  const m = localMinutes(d, cfg.timezone || "Asia/Singapore");
  return m >= toMin(cfg.window_start || "01:00") && m < toMin(cfg.window_end || "08:00");
}

function startOfDay(ms, tz) {
  const d = new Date(ms);
  return ms - localMinutes(d, tz) * 60e3 - d.getUTCSeconds() * 1e3 - d.getUTCMilliseconds();
}

function until(d) {
  const mins = Math.max(0, Math.round((d - Date.now()) / 60e3));
  const days = Math.floor(mins / 1440), hrs = Math.floor((mins % 1440) / 60);
  return days ? `${days}d ${hrs}h` : hrs ? `${hrs}h ${mins % 60}m` : `${mins}m`;
}

// exported for the local test
export const _test = { searchTeam, nextFixture, lastFixture, goalLines, leagueTable, espnTeamId, fotmobTeam, fmtDate, kickoffInWindow, startOfDay, shortName, pad, padEnd, sameName, fetchJson };
