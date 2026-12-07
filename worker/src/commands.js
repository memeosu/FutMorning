// The commands: /next, /last, /table, /report, /follow, /timezone, /window, /users, and joining.

import { countUsers, getFollows, getUser, isOwner, limits } from "./db.js";
import { espnTeamId } from "./espn.js";
import { fotmobMatch, fotmobTeam, goalLines, lastFixture, nextFixture, searchTeam } from "./fotmob.js";
import { startOnboarding, teamStep, tzStep } from "./onboarding.js";
import { UPDATING, dropImages, expectedPictures, sendPicture, showTable, storedImages, tableSig, tablesMatch, teamTables } from "./pictures.js";
import { requestRedraw, startReport } from "./runs.js";
import { send, tg } from "./telegram.js";
import { chunk, esc, findTimezone, fmtDate, fmtTime, kickoffInWindow, pad, padEnd, sameName, shortName, toMin, until } from "./util.js";

export function displayName(from) {
  const n = [from?.first_name, from?.last_name].filter(Boolean).join(" ") || "Someone";
  return from?.username ? `${n} (@${from.username})` : n;
}

export async function join(env, chat, from) {
  const user = await getUser(env, chat);
  if (user?.status === "pending") return send(env, chat, "⏳ Still waiting for the owner to approve you.");
  if (user?.status === "declined") return send(env, chat, "Sorry, this bot isn't open to new users.");
  const lim = limits(env);
  if ((await countUsers(env)) >= lim.users) {
    return send(env, chat, "Sorry, the bot is full right now. Ask the owner to make room.");
  }
  const name = displayName(from);
  await env.DB.prepare("INSERT OR REPLACE INTO users (chat_id, name, status, created) VALUES (?, ?, 'pending', ?)")
    .bind(String(chat), name, Date.now()).run();
  await send(env, chat, "👋 Hi! I've asked the owner to let you in. You'll get a message here once you're approved.");
  const used = await countUsers(env);
  await send(env, env.TELEGRAM_CHAT_ID, `🙋 <b>${esc(name)}</b> wants to use the bot (${used}/${lim.users} places, counting them).`, {
    reply_markup: { inline_keyboard: [[
      { text: "✅ Approve", callback_data: `approve:${chat}` },
      { text: "❌ Decline", callback_data: `decline:${chat}` },
    ]] },
  });
}

export async function decide(env, q, action, chat) {
  const user = await getUser(env, chat);
  const done = (text) => tg(env, "editMessageText", {
    chat_id: q.message.chat.id, message_id: q.message.message_id, text, parse_mode: "HTML",
  }).catch(() => {});
  if (!user) return done("That request is gone.");
  if (action === "approve") {
    if (user.status !== "active") {
      await env.DB.prepare("UPDATE users SET status = 'active' WHERE chat_id = ?").bind(chat).run();
      await startOnboarding(env, { ...user, status: "active" }, "✅ You're in!\n\n");
    }
    return done(`✅ Approved <b>${esc(user.name)}</b>`);
  }
  if (action === "decline") {
    await env.DB.prepare("UPDATE users SET status = 'declined' WHERE chat_id = ?").bind(chat).run();
    await send(env, chat, "Sorry, the owner didn't approve access.").catch(() => {});
    return done(`❌ Declined <b>${esc(user.name)}</b>`);
  }
  if (action === "remove") {
    await env.DB.batch([
      env.DB.prepare("DELETE FROM users WHERE chat_id = ?").bind(chat),
      env.DB.prepare("DELETE FROM follows WHERE chat_id = ?").bind(chat),
    ]);
    return done(`🗑 Removed <b>${esc(user.name)}</b>. They can ask again with /start.`);
  }
}

// Teams to answer about: the one named in the command, or all of the user's teams.
export async function targetTeams(env, user, arg) {
  const mine = await getFollows(env, user.chat_id);
  if (!arg) {
    if (!mine.length) throw new Error("you don't follow a team yet: try /follow Real Madrid");
    return { mine, teams: mine };
  }
  const own = mine.find((t) => sameName(t.name, arg));
  if (own) return { mine, teams: [own] };
  const found = await searchTeam(arg);
  if (!found) throw new Error(`no team called "${arg}"`);
  return { mine, teams: [{ name: found.name, fotmob: Number(found.id) }] };
}

export async function cmdNext(env, user, arg, all = false) {
  if (!arg && !all && (await askTeam(env, user, "next", "📅 Next match for which team?"))) return;
  let updating = false;
  if (!arg) {
    const pic = (await storedImages(env, `next:${user.chat_id}`))[0];
    const want = await expectedPictures(env, user, false);
    if (pic && (!want || pic.sig === want.next)) { // FotMob down: the picture is the best there is
      return sendPicture(env, user.chat_id, pic, "📅 <b>Coming up</b> · /next Arsenal for one team");
    }
    updating = await requestRedraw(env).catch(() => false) || Boolean(pic);
  }
  const { mine, teams } = await targetTeams(env, user, arg);
  const lines = [];
  for (const t of teams) {
    const fx = nextFixture(await fotmobTeam(t.fotmob));
    if (!fx) {
      lines.push(`<b>${esc(t.name)}</b>: no match scheduled`);
      continue;
    }
    const ko = new Date(fx.status.utcTime);
    const home = fx.home.id === t.fotmob;
    const inWindow = mine.some((x) => x.fotmob === t.fotmob) && kickoffInWindow(ko, user);
    lines.push(
      `📅 <b>${esc(t.name)}</b> v ${esc(fx.opponent.name)} (${home ? "H" : "A"})\n` +
        `${fmtDate(ko, user.tz)} · ${fx.status.started ? "🔴 playing now" : `in ${until(ko)}`}` +
        (fx.tournament?.name ? ` · ${esc(fx.tournament.name)}` : "") +
        (inWindow ? `\n🌅 Report and highlights by ${user.window_end}` : ""),
    );
  }
  await send(env, user.chat_id, lines.join("\n\n") + (updating ? `\n\n${UPDATING}` : ""));
}

export async function cmdLast(env, user, arg, all = false) {
  if (!arg && !all && (await askTeam(env, user, "last", "🔙 Last result for which team?"))) return;
  const { mine, teams } = await targetTeams(env, user, arg);
  for (const t of teams) {
    const fx = lastFixture(await fotmobTeam(t.fotmob));
    if (!fx) {
      await send(env, user.chat_id, `<b>${esc(t.name)}</b>: no recent match`);
      continue;
    }
    const details = await fotmobMatch(fx.id).catch(() => null);
    const ko = new Date(fx.status.utcTime);
    const us = fx.home.id === t.fotmob ? fx.home.score : fx.away.score;
    const them = fx.home.id === t.fotmob ? fx.away.score : fx.home.score;
    const icon = us > them ? "✅" : us < them ? "❌" : "🟰";
    let text =
      `${icon} <b>${esc(fx.home.name)} ${fx.home.score}–${fx.away.score} ${esc(fx.away.name)}</b>\n` +
      `${esc(fx.tournament?.name || "")} · ${fmtDate(ko, user.tz)}`;
    const goals = details ? goalLines(details) : [];
    if (goals.length) text += "\n\n" + goals.join("\n");
    const followed = mine.some((x) => x.fotmob === t.fotmob);
    await send(env, user.chat_id, text, followed ? {
      reply_markup: { inline_keyboard: [[{ text: "📊 Full card + highlights", callback_data: `report:${fx.id}` }]] },
    } : {});
  }
}

export const REPORT_RECENT = 7 * 86400e3; // /report offers the matches of the last week

export async function cmdReport(env, user, arg, all = false) {
  const { teams } = await targetTeams(env, user, arg);
  const last = await Promise.all(teams.map((t) => fotmobTeam(t.fotmob).then(lastFixture).catch(() => null)));
  const seen = new Set();
  const matches = last.filter((fx) => fx && !seen.has(fx.id) && seen.add(fx.id))
    .sort((a, b) => Date.parse(b.status.utcTime) - Date.parse(a.status.utcTime));
  if (!matches.length) return send(env, user.chat_id, "No recent match to report.");
  const recent = matches.filter((fx) => Date.now() - Date.parse(fx.status.utcTime) < REPORT_RECENT);
  if (all && recent.length > 1) return reportMany(env, user, recent);
  if (recent.length > 1) { // several teams played this week: let them pick
    const rows = recent.map((fx) => [{ text: `${matchLabel(fx)} · ${fmtDay(new Date(fx.status.utcTime), user.tz)}`.slice(0, 60), callback_data: `pick:report:${fx.id}` }]);
    rows.push([{ text: `📦 All ${recent.length}`, callback_data: "pick:report:all" }]);
    return send(env, user.chat_id, "🎬 Full card + highlights for which match?", { reply_markup: { inline_keyboard: rows } });
  }
  return reportOne(env, user, (recent[0] || matches[0]));
}

export async function reportOne(env, user, fx) {
  const r = await startReport(env, user, String(fx.id));
  await send(env, user.chat_id, r.ok ? `⏳ ${esc(r.note)}: ${esc(fx.home.name)} v ${esc(fx.away.name)}.` : esc(r.note));
}

export async function reportMany(env, user, list) {
  const lines = [];
  for (const fx of list) {
    const r = await startReport(env, user, String(fx.id));
    lines.push(r.ok ? `⏳ ${esc(fx.home.name)} v ${esc(fx.away.name)}` : `⚠️ ${esc(fx.home.name)} v ${esc(fx.away.name)}: ${esc(r.note)}`);
    if (!r.ok) break; // out of today's requests
  }
  await send(env, user.chat_id, `Sending the cards + highlights (about 2 min each):\n${lines.join("\n")}`);
}

export const matchLabel = (fx) => `${shortName(fx.home.name)} ${fx.home.score}–${fx.away.score} ${shortName(fx.away.name)}`;

export const fmtDay = (d, tz) => new Intl.DateTimeFormat("en-GB", { timeZone: tz, weekday: "short", day: "numeric", month: "short" }).format(d);

// With more than one team followed and none named, ask which (or all) with buttons.
export async function askTeam(env, user, cmd, question) {
  const mine = await getFollows(env, user.chat_id);
  if (mine.length < 2) return false;
  const buttons = mine.map((t) => ({ text: t.name, callback_data: `pick:${cmd}:${t.fotmob}` }));
  const rows = chunk(buttons, 2);
  if (cmd !== "table") rows.push([{ text: "📋 All teams", callback_data: `pick:${cmd}:all` }]); // a table is per team
  await send(env, user.chat_id, question, { reply_markup: { inline_keyboard: rows } });
  return true;
}

export async function pickAction(env, user, [cmd, value]) {
  const run = { next: cmdNext, last: cmdLast, table: cmdTable }[cmd];
  if (cmd === "report") {
    if (value === "all") return cmdReport(env, user, "", true);
    const d = await fotmobMatch(value).catch(() => null);
    const t = d?.header?.teams || [];
    return reportOne(env, user, { id: value, home: { name: t[0]?.name || "?" }, away: { name: t[1]?.name || "?" } });
  }
  if (!run) return;
  if (value === "all") return run(env, user, "", true);
  const team = (await getFollows(env, user.chat_id)).find((t) => String(t.fotmob) === value);
  if (team) return run(env, user, team.name, true);
}

export async function cmdTable(env, user, arg, all = false) {
  if (!arg && !all && (await askTeam(env, user, "table", "🏆 Table for which team?"))) return;
  let updating = false;
  if (!arg) {
    const pics = await storedImages(env, `table:${user.chat_id}:%`);
    const want = await expectedPictures(env, user, true);
    if (pics.length && (!want || tablesMatch(user, pics, want))) return showTable(env, user, 0);
    updating = await requestRedraw(env).catch(() => false) || pics.length > 0;
  }
  const { mine, teams } = await targetTeams(env, user, arg);
  const now = Date.now();
  const seen = new Set();
  const tables = []; // every table of the chosen team(s): own league, then ongoing competitions
  for (const t of teams) {
    const d = await fotmobTeam(t.fotmob, true);
    const list = teamTables(d, t.fotmob, now);
    if (!list.length) await send(env, user.chat_id, `<b>${esc(t.name)}</b>: no league table`);
    for (const x of list) if (!seen.has(x.key)) { seen.add(x.key); tables.push(x); }
  }
  if (arg && teams.length === 1 && mine.some((m) => m.fotmob === teams[0].fotmob) && tables.length) {
    // one of the user's own teams: its pictures, as long as they're current
    const pics = await storedImages(env, `table:${user.chat_id}:%`);
    const idx = tables.map((x) => pics.findIndex((p) => p.key === `table:${user.chat_id}:${x.key}`));
    if (idx.every((j, n) => j >= 0 && pics[j].sig === tableSig(tables[n].key, tables[n].rows))) {
      return showTable(env, user, idx[0], undefined, idx);
    }
    updating = await requestRedraw(env).catch(() => false) || pics.length > 0;
  }
  const ids = new Set(teams.map((x) => x.fotmob));
  for (const tbl of tables) {
    const rows = tbl.rows.map((r) => {
      const mark = ids.has(r.id) ? "▶" : " ";
      const gd = (r.goalConDiff > 0 ? "+" : "") + r.goalConDiff;
      return `${mark}${pad(r.idx, 2)} ${padEnd(shortName(r.name), 13)} ${pad(r.played, 2)} ${pad(gd, 3)} ${pad(r.pts, 3)}`;
    });
    const head = `  #  Team          P  GD Pts`;
    await send(env, user.chat_id, `🏆 <b>${esc(tbl.name)}</b>\n<pre>${esc([head, ...rows].join("\n"))}</pre>`);
  }
  if (updating) await send(env, user.chat_id, UPDATING);
}

export async function cmdTeams(env, user) {
  const mine = await getFollows(env, user.chat_id);
  const lines = mine.map((t) => {
    return `• <b>${esc(t.name)}</b>`;
  });
  await send(env, user.chat_id,
    `<b>Your teams</b>\n${lines.join("\n") || "None yet: try /follow Real Madrid"}\n\n` +
      `🕐 ${esc(user.tz)} (now ${fmtTime(new Date(), user.tz)})\n` +
      `🌅 Matches kicking off ${user.window_start}–${user.window_end}, sent by ${user.window_end}`);
}

export const HIGHLIGHTS = "🎬 Highlights: a video in the chat where one is available, otherwise a link to the official highlights on YouTube.";

// The one way to follow a team: limit and duplicate checks, then the insert.
export async function teamLimit(env, user) {
  const lim = limits(env);
  if (isOwner(env, user.chat_id) || (await getFollows(env, user.chat_id)).length < lim.teams) return "";
  return `You can follow up to ${lim.teams} teams. /unfollow one first.`;
}

export async function followTeam(env, user, found) {
  const limit = await teamLimit(env, user);
  if (limit) return { state: "limit", text: limit };
  const fotmob = Number(found.id);
  if ((await getFollows(env, user.chat_id)).some((t) => t.fotmob === fotmob)) {
    return { state: "dup", text: `Already following <b>${esc(found.name)}</b>.` };
  }
  const espn = await espnTeamId(found.name, found.leagueName).catch(() => null);
  // reuse a YouTube channel someone else already set for this team
  const other = await env.DB.prepare("SELECT youtube FROM follows WHERE fotmob = ? AND youtube != '[]' LIMIT 1").bind(fotmob).first();
  await env.DB.prepare("INSERT INTO follows (chat_id, fotmob, name, espn, youtube) VALUES (?, ?, ?, ?, ?)")
    .bind(user.chat_id, fotmob, found.name, espn, other?.youtube || "[]").run();
  await dropImages(env, user.chat_id);
  return { state: "ok", text: `✅ Now following <b>${esc(found.name)}</b>${found.leagueName ? ` (${esc(found.leagueName)})` : ""}.` };
}

export async function cmdFollow(env, user, arg) {
  if (!arg) {
    const v = await teamStep(env, user, true);
    return send(env, user.chat_id, v.text, { reply_markup: v.reply_markup });
  }
  const limit = await teamLimit(env, user);
  if (limit) return send(env, user.chat_id, limit);
  const found = await searchTeam(arg);
  if (!found) return send(env, user.chat_id, `Couldn't find a team called "${esc(arg)}".`);
  const r = await followTeam(env, user, found);
  await send(env, user.chat_id, r.state === "ok" ? `${r.text}\n${HIGHLIGHTS}` : r.text);
}

export async function cmdUnfollow(env, user, arg) {
  if (!arg) return send(env, user.chat_id, "Which team? e.g. <code>/unfollow Liverpool</code>");
  const team = (await getFollows(env, user.chat_id)).find((t) => sameName(t.name, arg));
  if (!team) return send(env, user.chat_id, `You don't follow "${esc(arg)}". /teams shows your teams.`);
  await env.DB.prepare("DELETE FROM follows WHERE chat_id = ? AND fotmob = ?").bind(user.chat_id, team.fotmob).run();
  await dropImages(env, user.chat_id);
  await send(env, user.chat_id, `Stopped following <b>${esc(team.name)}</b>.`);
}

export async function cmdTimezone(env, user, arg) {
  if (!arg) {
    const v = tzStep(user);
    return send(env, user.chat_id, v.text, { reply_markup: v.reply_markup });
  }
  const tz = findTimezone(arg);
  if (!tz) return send(env, user.chat_id, `I don't know "${esc(arg)}". Try a big city near you, e.g. <code>/timezone London</code>.`);
  await setTimezone(env, user, tz);
  await send(env, user.chat_id, `🕐 Time zone set to <b>${esc(tz)}</b> (now ${fmtTime(new Date(), tz)}).\nReports for kickoffs ${user.window_start}–${user.window_end} your time arrive by ${user.window_end}.`);
}

export async function setTimezone(env, user, tz) {
  await env.DB.prepare("UPDATE users SET tz = ? WHERE chat_id = ?").bind(tz, user.chat_id).run();
  user.tz = tz;
  await dropImages(env, user.chat_id);
}

export async function setWindow(env, user, start, end) {
  await env.DB.prepare("UPDATE users SET window_start = ?, window_end = ? WHERE chat_id = ?").bind(start, end, user.chat_id).run();
  Object.assign(user, { window_start: start, window_end: end });
  await dropImages(env, user.chat_id);
}

export async function cmdWindow(env, user, arg) {
  const m = arg.match(/^(\d{1,2})[:.]?(\d{2})\s*(?:-|–|to)\s*(\d{1,2})[:.]?(\d{2})$/i);
  if (!m) {
    return send(env, user.chat_id, `Your window: kickoffs <b>${user.window_start}–${user.window_end}</b>, sent by ${user.window_end}.\nChange it like <code>/window 01:00-08:00</code>.`);
  }
  const fmt = (h, mm) => `${String(h).padStart(2, "0")}:${mm}`;
  const start = fmt(Number(m[1]), m[2]), end = fmt(Number(m[3]), m[4]);
  if (Number(m[1]) > 23 || Number(m[3]) > 23 || Number(m[2]) > 59 || Number(m[4]) > 59 || toMin(end) - toMin(start) < 60) {
    return send(env, user.chat_id, "The window must be at least an hour within one day, e.g. <code>/window 01:00-08:00</code>.");
  }
  await setWindow(env, user, start, end);
  await send(env, user.chat_id, `🌅 You'll get matches kicking off <b>${start}–${end}</b> (${esc(user.tz)}), sent by ${end}.`);
}

export async function cmdUsers(env) {
  const { results } = await env.DB.prepare("SELECT * FROM users WHERE status IN ('active', 'pending') ORDER BY created").all();
  const { results: follows } = await env.DB.prepare("SELECT chat_id, name FROM follows").all();
  const lim = limits(env);
  const lines = results.map((u) => {
    const teams = follows.filter((f) => f.chat_id === u.chat_id).map((f) => f.name).join(", ") || "no teams";
    const who = isOwner(env, u.chat_id) ? "you" : esc(u.name);
    return `• <b>${who}</b>${u.status === "pending" ? " ⏳ waiting" : ""}: ${esc(teams)} · ${esc(u.tz)}`;
  });
  const buttons = results.filter((u) => !isOwner(env, u.chat_id))
    .map((u) => [{ text: `🗑 Remove ${u.name}`.slice(0, 60), callback_data: `remove:${u.chat_id}` }]);
  await send(env, env.TELEGRAM_CHAT_ID, `<b>Users</b> (${results.length}/${lim.users})\n${lines.join("\n")}`,
    buttons.length ? { reply_markup: { inline_keyboard: buttons } } : {});
}
