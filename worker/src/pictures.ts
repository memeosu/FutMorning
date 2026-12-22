// The /next and /table pictures, drawn by bot.py and stored here.

import type { ChatId, Env, StoredImage, TableRow, TeamPage, User } from "./types.ts";
import { getFollows } from "./db.ts";
import { fixtures, primaryTeam } from "./primary.ts";
import { remember, tg } from "./telegram.ts";
import { chunk, errorText, esc } from "./util.ts";

// The fingerprints someone's pictures should have now.
export interface Wanted {
  next: string;
  tables: { key: string; sig: string }[] | null;
}

interface League {
  key: string;
  name: string;
  rows: TableRow[];
  leagueId: number;
}

export async function storedImages(env: Env, pattern: string) {
  const { results } = await env.DB.prepare("SELECT key, id, title, pos, t, sig FROM images WHERE key LIKE ? ORDER BY pos")
    .bind(pattern).all<StoredImage>();
  return results;
}

// Picture fingerprints: what /next and each table picture show, computed from live primary source data.
// They must match next_sig/table_sig in bot.py; a picture is only sent while its fingerprint
// equals the live one, so a picture never shows outdated data.
export const val = (v: unknown) => (v === null || v === undefined ? "" : String(v));

export function nextSig(user: Pick<User, "tz">, datas: TeamPage[], now = Date.now()) {
  const items = new Map<string, [number, string]>();
  for (const d of datas) {
    for (const fx of fixtures(d)) {
      const st = fx.status || {};
      if (st.finished || st.cancelled || !st.utcTime) continue;
      const ko = Date.parse(st.utcTime);
      if (now - 2 * 3600e3 <= ko && ko <= now + 7 * 86400e3) {
        items.set(String(fx.id), [ko, st.utcTime + (st.matchTimeTbd || st.matchDateTbd ? "?" : "")]);
      }
    }
  }
  const rows = [...items].sort((a, b) => a[1][0] - b[1][0] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)).slice(0, 14);
  const day = new Intl.DateTimeFormat("en-CA", { timeZone: user.tz }).format(new Date(now));
  return day + "|" + rows.map(([id, v]) => `${id}@${v[1]}`).join(",");
}

export function leagueTables(d: TeamPage | null): League[] {
  const out: League[] = [];
  for (const entry of d?.table || []) {
    const x = entry.data;
    if (!x) continue;
    const subs: [string, { all?: TableRow[] } | undefined][] = x.table ? [[x.leagueName, x.table]] : (x.tables || []).map((t) => [`${x.leagueName} · ${t.leagueName}`, t.table]);
    subs.forEach(([name, table], i) => {
      const rows = table?.all || [];
      if (rows.length) out.push({ key: String(x.leagueId) + (subs.length > 1 ? `-${i}` : ""), name, rows, leagueId: x.leagueId });
    });
  }
  return out;
}

// The tables a club is in: its own first, then other competitions only while they're
// ongoing for it (a match still to play, or one in the last two weeks). As team_tables() in bot.py.
export function teamTables(d: TeamPage | null, teamId: number, now = Date.now()) {
  const mine = leagueTables(d).filter((t) => t.rows.some((r) => r.id === teamId));
  const fx = fixtures(d);
  const ongoing = (id: number) => fx.some((f) => {
    const st = f.status || {};
    if (String(f.tournament?.leagueId) !== String(id) || st.cancelled) return false;
    return !st.finished || (st.utcTime && now - Date.parse(st.utcTime) < 14 * 86400e3);
  });
  return mine.filter((t, i) => i === 0 || ongoing(t.leagueId));
}

export const tableSig = (key: string, rows: TableRow[]) => key + "#3|" + rows.map((r) => `${val(r.id)}:${val(r.played)}:${val(r.pts)}`).join(",");

// The fingerprints the user's pictures should have now, or null if the primary source can't say.
export async function expectedPictures(env: Env, user: User, withTables: boolean): Promise<Wanted | null> {
  const ids = (await getFollows(env, user.chat_id)).map((f) => f.teamId);
  const datas = await Promise.all(ids.map((id) => primaryTeam(id, withTables))).catch(() => null);
  return datas && picturesFrom(user, ids, datas, withTables);
}

// The same, from team pages already loaded (in the user's team order).
export function picturesFrom(user: Pick<User, "tz">, ids: number[], datas: TeamPage[], withTables: boolean, now = Date.now()): Wanted | null {
  if (!ids.length) return null;
  const out: Wanted = { next: nextSig(user, datas, now), tables: null };
  if (withTables) {
    const found = ids.map((id, i) => teamTables(datas[i] ?? null, id, now)).filter((ts) => ts.length);
    const done = new Set<string>();
    out.tables = [];
    for (const t of [...found.map((ts) => ts[0]!), ...found.flatMap((ts) => ts.slice(1))]) {
      if (done.has(t.key)) continue;
      done.add(t.key);
      out.tables.push({ key: t.key, sig: tableSig(t.key, t.rows) });
    }
  }
  return out;
}

export function tablesMatch(user: Pick<User, "chat_id">, pics: StoredImage[], want: Wanted) {
  return want.tables?.length === pics.length &&
    want.tables.every((w, i) => pics[i]?.key === `table:${user.chat_id}:${w.key}` && pics[i]?.sig === w.sig);
}

export const UPDATING = "🔄 The picture is being updated with the latest data: ask again in a minute or two.";

export async function dropImages(env: Env, chat: ChatId) {
  // the user's teams, zone or window changed: back to text until the next drawing run
  await env.DB.prepare("DELETE FROM images WHERE key = ? OR key LIKE ?").bind(`next:${chat}`, `table:${chat}:%`).run();
}

export const picUrl = (env: Env, pic: StoredImage) => `${env.PUBLIC_URL}/img/${pic.id}.png?v=${pic.t}`;

export async function sendPicture(env: Env, chat: ChatId, pic: StoredImage, caption: string, extra: Record<string, unknown> = {}) {
  const msg = await tg(env, "sendPhoto", { chat_id: chat, photo: picUrl(env, pic), caption, parse_mode: "HTML", ...extra });
  await remember(env, chat, msg.message_id);
  return msg;
}

// One message for all the user's tables: buttons switch between leagues.
export async function showTable(env: Env, user: User, index: number, messageId?: number, subset?: number[]) {
  const all = await storedImages(env, `table:${user.chat_id}:%`);
  // subset: indices of the pictures to offer (one team's tables); default all of them
  const shown = (subset && subset.length ? subset : all.map((_, j) => j)).filter((j) => all[j]);
  if (!shown.length) return null;
  const i = shown.includes(index) ? index : shown[0]!;
  const pic = all[i]!;
  const tag = subset && subset.length ? `:${subset.join(".")}` : "";
  const buttons = shown.length > 1
    ? { inline_keyboard: chunk(shown.map((j) => ({ text: (j === i ? "• " : "") + all[j]!.title, callback_data: `tbl:${j}${tag}` })), 2) }
    : undefined;
  const caption = `🏆 <b>${esc(pic.title)}</b>`;
  if (messageId) {
    return tg(env, "editMessageMedia", {
      chat_id: user.chat_id, message_id: messageId,
      media: { type: "photo", media: picUrl(env, pic), caption, parse_mode: "HTML" }, reply_markup: buttons,
    }).catch((e) => { if (!/not modified/i.test(errorText(e))) throw e; });
  }
  return sendPicture(env, user.chat_id, pic, caption, buttons ? { reply_markup: buttons } : {});
}
