// Small helpers: escaping, names, time zones and local times.

import type { User } from "./types.ts";

export const DAY = 86400e3;

export function chunk<T>(list: T[], n: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += n) out.push(list.slice(i, i + n));
  return out;
}

export function esc(s: unknown) {
  return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function norm(s: unknown): string {
  return String(s).normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]/g, "");
}

export function sameName(a: string, b: string) {
  const x = norm(a), y = norm(b);
  return x === y || (y.length >= 4 && x.includes(y));
}

export const TZ_ALIASES: Record<string, string> = { uk: "Europe/London", england: "Europe/London", sg: "Asia/Singapore", kl: "Asia/Kuala_Lumpur", nyc: "America/New_York", la: "America/Los_Angeles", sydney: "Australia/Sydney" };

export function validTz(tz: string) {
  try {
    new Intl.DateTimeFormat("en", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export function findTimezone(arg: string) {
  const a = arg.trim();
  if (TZ_ALIASES[norm(a)]) return TZ_ALIASES[norm(a)];
  if (a.includes("/") && validTz(a)) return new Intl.DateTimeFormat("en", { timeZone: a }).resolvedOptions().timeZone;
  const want = norm(a);
  const all = Intl.supportedValuesOf ? Intl.supportedValuesOf("timeZone") : [];
  return all.find((z) => norm(z.split("/").pop() ?? "") === want) || all.find((z) => norm(z) === want) || null;
}

// Same rules as short_team() in bot.py, plus a few names too long for the table.
// (settings.json short_names apply to the morning reports only.)
export const SHORT_NAMES: Record<string, string> = {
  "Manchester United": "Man Utd", "Manchester City": "Man City", "Paris Saint-Germain": "PSG",
  "Bayern München": "Bayern", "Tottenham Hotspur": "Spurs", "Borussia Dortmund": "Dortmund",
  "Wolverhampton Wanderers": "Wolves", "Brighton & Hove Albion": "Brighton",
  "Atletico Madrid": "Atlético", "Atlético Madrid": "Atlético", "Internazionale": "Inter",
  "Deportivo A Coruña": "Dépor", "Racing Santander": "Racing", "Rayo Vallecano": "Rayo",
  "Crystal Palace": "C. Palace", "Nottingham Forest": "Nottm Forest",
};

export function shortName(s: string) {
  let n = SHORT_NAMES[s];
  if (!n) {
    let words = String(s).split(/\s+/);
    if (words.length > 1 && words[0] === "Deportivo" && (words[1] ?? "").length > 3) words = words.slice(1);
    const kept = words.filter((w) => !["FC", "CF", "AFC", "SC", "SSC", "AC", "SD", "UD", "CD", "RCD", "KV"].includes(w));
    n = (kept.length ? kept : words).join(" ");
  }
  return n.length > 13 ? n.slice(0, 12).trimEnd() + "." : n;
}

export const pad = (v: unknown, n: number) => String(v).padStart(n);

export const padEnd = (v: unknown, n: number) => String(v).padEnd(n);

export const toMin = (s: string) => Number(s.split(":")[0]) * 60 + Number(s.split(":")[1]);

export function fmtDate(d: Date, tz: string) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-GB", {
    timeZone: tz, weekday: "short", day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit", hour12: false,
  }).formatToParts(d).map((x) => [x.type, x.value]));
  return `${p.weekday} ${p.day} ${p.month}, ${p.hour}:${p.minute}`;
}

export function fmtTime(d: Date, tz: string) {
  return new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "2-digit", minute: "2-digit", hour12: false }).format(d);
}

export function localMinutes(d: Date, tz: string) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "2-digit", minute: "2-digit", hour12: false })
    .formatToParts(d).map((x) => [x.type, x.value]));
  return (Number(p.hour) % 24) * 60 + Number(p.minute);
}

export function kickoffInWindow(d: Date, u: Pick<User, "tz" | "window_start" | "window_end">) {
  const m = localMinutes(d, u.tz);
  return m >= toMin(u.window_start) && m < toMin(u.window_end);
}

export function startOfDay(ms: number, tz: string) {
  const d = new Date(ms);
  return ms - localMinutes(d, tz) * 60e3 - d.getUTCSeconds() * 1e3 - d.getUTCMilliseconds();
}

export function until(d: Date) {
  const mins = Math.max(0, Math.round((d.getTime() - Date.now()) / 60e3));
  const days = Math.floor(mins / 1440), hrs = Math.floor((mins % 1440) / 60);
  return days ? `${days}d ${hrs}h` : hrs ? `${hrs}h ${mins % 60}m` : `${mins}m`;
}

// What went wrong, as text, whatever was thrown.
export const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));
