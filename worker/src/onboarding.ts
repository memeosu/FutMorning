// Onboarding in the chat: a team, then the time zone, and done. The Mini App does the same in two taps.

import type { Button, CallbackQuery, Env, FoundTeam, User, View } from "./types.ts";
import { HIGHLIGHTS, followTeam, setTimezone, tzSet } from "./commands.ts";
import { getFollows } from "./db.ts";
import { searchTeams } from "./primary.ts";
import { appButton, send, tg } from "./telegram.ts";
import { chunk, errorText, esc, findTimezone, fmtTime, validTz } from "./util.ts";

// New users choose teams and time zone with buttons (callback data "ob:<step>[:arg][:s]").
// ":s" marks a single choice (/follow or /timezone without text): confirm and stop, no further steps.
// users.onboard holds the step waiting for typed text ("team", "tz", with ":s" for a single choice).
export const POPULAR: [label: string, id: number, name: string, league: string][] = [
  ["Real Madrid", 8633, "Real Madrid", "LaLiga"], ["Barcelona", 8634, "Barcelona", "LaLiga"],
  ["Arsenal", 9825, "Arsenal", "Premier League"], ["Liverpool", 8650, "Liverpool", "Premier League"],
  ["Man City", 8456, "Manchester City", "Premier League"], ["Man Utd", 10260, "Manchester United", "Premier League"],
  ["Chelsea", 8455, "Chelsea", "Premier League"], ["Bayern", 9823, "Bayern München", "Bundesliga"],
  ["PSG", 9847, "Paris Saint-Germain", "Ligue 1"], ["Inter", 8636, "Inter", "Serie A"],
  ["Juventus", 9885, "Juventus", "Serie A"], ["Dortmund", 9789, "Borussia Dortmund", "Bundesliga"],
];

export const ZONES: [city: string, tz: string][] = [
  ["Singapore", "Asia/Singapore"], ["London", "Europe/London"], ["New York", "America/New_York"], ["Los Angeles", "America/Los_Angeles"],
  ["Sydney", "Australia/Sydney"], ["Kuala Lumpur", "Asia/Kuala_Lumpur"], ["Madrid", "Europe/Madrid"], ["Dubai", "Asia/Dubai"],
];

export const setOnboard = (env: Env, user: User, value: string | null) => {
  user.onboard = value;
  return env.DB.prepare("UPDATE users SET onboard = ? WHERE chat_id = ?").bind(value, user.chat_id).run();
};

export async function editStep(env: Env, user: User, messageId: number, view: View) {
  await tg(env, "editMessageText", { chat_id: user.chat_id, message_id: messageId, text: view.text, parse_mode: "HTML", link_preview_options: { is_disabled: true }, reply_markup: view.reply_markup })
    .catch((e) => { if (!/not modified/i.test(errorText(e))) throw e; });
}

export const WELCOME = "👋 <b>Welcome to FutMorning!</b>\nMatch reports for your teams, waiting here when you wake up.\n\n";

export const startOnboarding = async (env: Env, user: User, greeting = "") => {
  const v = await teamStep(env, user, false, greeting);
  return send(env, user.chat_id, v.text, { reply_markup: v.reply_markup });
};

export async function teamStep(env: Env, user: User, solo = false, greeting = "") {
  const mine = new Set((await getFollows(env, user.chat_id)).map((t) => t.teamId));
  const s = solo ? ":s" : "";
  const rows: Button[][] = chunk(POPULAR.map(([label, id]) => ({ text: (mine.has(id) ? "✓ " : "") + label, callback_data: `ob:t:${id}${s}` })), 2);
  rows.push([{ text: "🔎 Another team", callback_data: `ob:find${s}` }]);
  if (!solo && appButton(env)) rows.unshift(appButton(env, "📱 Set up in the app (2 taps)")!);
  return { text: `${greeting}⚽ Which team do you follow?${solo ? "" : " Tap one below."}`, reply_markup: { inline_keyboard: rows } };
}

export function tzStep(user: User, solo = true) {
  const now = new Date(), s = solo ? ":s" : "";
  const rows: Button[][] = chunk(ZONES.map(([city, tz]) => ({
    text: `${tz === user.tz ? "✓ " : ""}${city} · ${fmtTime(now, tz)}`, callback_data: `ob:tz:${tz}${s}`,
  })), 2);
  rows.push([{ text: "🔎 Other city", callback_data: `ob:tzfind${s}` }]);
  const here = ZONES.some(([, tz]) => tz === user.tz) ? "" : `\nNow: <b>${esc(user.tz)}</b> (${fmtTime(now, user.tz)}).`;
  return { text: `🕐 ${solo ? "Where are you?" : "Last step: where are you?"} Kickoff times are shown in your time.${here}`, reply_markup: { inline_keyboard: rows } };
}

export async function doneStep(env: Env, user: User) {
  const teams = (await getFollows(env, user.chat_id)).map((t) => esc(t.name));
  const text = [
    "🎉 <b>You're all set!</b>",
    "",
    `⚽ Teams: ${teams.join(", ") || "none yet (add one with /follow Real Madrid)"}`,
    `🕐 Time zone: ${esc(user.tz)} (now ${fmtTime(new Date(), user.tz)})`,
    ...(user.window_on ? [`🌅 Only kickoffs ${user.window_start}–${user.window_end}, sent by ${user.window_end} (change it in /settings)`] : []),
    "",
    user.window_on ? "For each match in your time window:" : "For every match of your teams, as soon as it's over:",
    "• the match card",
    "• lineups with player ratings",
    "• the highlights video, or a link where there's no video",
    "• a digest if there were 2 or more matches",
    "",
    "Handy: /next /last /table /report",
    "Change anything later with /settings.",
  ].join("\n");
  return { text };
}

export const afterFollow = (text: string, solo: boolean): View => ({
  text,
  reply_markup: solo ? undefined : { inline_keyboard: [[
    { text: "➕ Add another team", callback_data: "ob:more" },
    { text: "Next →", callback_data: "ob:next" },
  ]] },
});

export async function onboardAction(env: Env, user: User, [step = "", arg = "", flag]: string[], q: CallbackQuery) {
  const messageId = q.message.message_id;
  const solo = (step === "t" || step === "tz" ? flag : arg) === "s";
  const s = solo ? ":s" : "";
  const edit = (v: View) => editStep(env, user, messageId, v);
  if (step === "t") {
    const id = Number(arg);
    const popular = POPULAR.find((p) => p[1] === id);
    let found: Pick<FoundTeam, "id" | "name" | "leagueName">;
    if (popular) found = { id, name: popular[2], leagueName: popular[3] };
    else { // candidate from a typed search: the button text is "Name · League"
      const label = (q.message.reply_markup?.inline_keyboard || []).flat().find((b) => b.callback_data === q.data)?.text;
      const [name, leagueName] = (label || "").split(" · ");
      if (!name) return "That button is out of date.";
      found = { id, name, leagueName };
    }
    const r = await followTeam(env, user, found);
    await setOnboard(env, user, null);
    if (solo) await edit({ text: r.state === "ok" ? `${r.text}\n${HIGHLIGHTS}` : r.text });
    else await edit(afterFollow(r.state === "ok" ? `✅ Following <b>${esc(found.name)}</b>.` : r.text, false));
    return r.state === "ok" ? "" : r.text.replace(/<[^>]+>/g, "");
  }
  if (step === "find") {
    await setOnboard(env, user, "team" + s);
    await edit({ text: "🔎 Type the team's name", reply_markup: { inline_keyboard: [[{ text: "↩️ Back", callback_data: `ob:back${s}` }]] } });
  } else if (step === "back" || step === "more") {
    await setOnboard(env, user, null);
    await edit(await teamStep(env, user, solo));
  } else if (step === "next") {
    await setOnboard(env, user, null);
    await edit(tzStep(user, false));
  } else if (step === "tzfind") {
    await setOnboard(env, user, "tz" + s);
    await edit({ text: "🔎 Type your city, e.g. Tokyo or Berlin", reply_markup: { inline_keyboard: [[{ text: "↩️ Back", callback_data: `ob:tzback${s}` }]] } });
  } else if (step === "tzback") {
    await setOnboard(env, user, null);
    await edit(tzStep(user, solo));
  } else if (step === "tz") {
    if (!validTz(arg)) return "Unknown time zone.";
    await setOnboard(env, user, null);
    await setTimezone(env, user, arg);
    await edit(solo ? { text: tzDone(user) } : await doneStep(env, user));
  } else if (step === "w") { // a window button on an old onboarding message: windows are set in /settings now
    await edit(await doneStep(env, user));
  }
  return "";
}

export const tzDone = tzSet;

// Plain text while a step is waiting for it.
export async function onboardText(env: Env, user: User, text: string) {
  const [step, flag] = (user.onboard ?? "").split(":");
  const solo = flag === "s", s = solo ? ":s" : "";
  const term = text.slice(0, 60);
  const back = (cb: string): Button[][] => [[{ text: "↩️ Back", callback_data: cb }]];
  if (step === "team") {
    const found = await searchTeams(term, 3);
    if (!found.length) {
      return send(env, user.chat_id, `Couldn't find a team called "${esc(term)}". Type another name.`, { reply_markup: { inline_keyboard: back(`ob:back${s}`) } });
    }
    const rows = found.map((t) => [{ text: `${t.name}${t.leagueName ? ` · ${t.leagueName}` : ""}`, callback_data: `ob:t:${t.id}${s}` }]);
    return send(env, user.chat_id, "Which one?", { reply_markup: { inline_keyboard: [...rows, ...back(`ob:back${s}`)] } });
  }
  if (step === "tz") {
    const tz = findTimezone(term);
    if (!tz) {
      return send(env, user.chat_id, `I don't know "${esc(term)}". Try a big city near you, or a zone like Europe/London.`, { reply_markup: { inline_keyboard: back(`ob:tzback${s}`) } });
    }
    await setOnboard(env, user, null);
    await setTimezone(env, user, tz);
    if (solo) return send(env, user.chat_id, tzDone(user));
    return send(env, user.chat_id, (await doneStep(env, user)).text);
  }
  await setOnboard(env, user, null);
}
