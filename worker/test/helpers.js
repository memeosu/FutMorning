// Test doubles for the Worker: D1 on Node's built-in SQLite, and a fetch that
// answers for Telegram, GitHub and the primary source and records every call.
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

export const fixture = (name) => JSON.parse(readFileSync(new URL(`../../tests/fixtures/${name}`, import.meta.url), "utf8"));

// The parts of the D1 API the Worker uses.
export class FakeD1 {
  constructor() {
    this.db = new DatabaseSync(":memory:");
  }
  prepare(sql) {
    const db = this.db;
    const stmt = {
      args: [],
      bind(...args) {
        return { ...stmt, args };
      },
      async first(col) {
        const row = db.prepare(sql).get(...this.args) ?? null;
        return row && col ? row[col] : row;
      },
      async all() {
        return { results: db.prepare(sql).all(...this.args), success: true };
      },
      async run() {
        const r = db.prepare(sql).run(...this.args);
        return { success: true, meta: { changes: Number(r.changes) } };
      },
    };
    return stmt;
  }
  async batch(stmts) {
    this.db.exec("BEGIN");
    try {
      const out = [];
      for (const s of stmts) out.push(await s.run());
      this.db.exec("COMMIT");
      return out;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }
  tables() {
    return this.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map((r) => r.name);
  }
  columns(table) {
    return this.db.prepare(`PRAGMA table_info(${table})`).all().map((r) => r.name);
  }
}

export const OWNER = "1";

export function makeEnv(overrides = {}) {
  return {
    DB: new FakeD1(),
    TELEGRAM_BOT_TOKEN: "123:abc",
    TELEGRAM_CHAT_ID: OWNER,
    WEBHOOK_SECRET: "hook-secret",
    BOT_API_KEY: "api-key",
    GITHUB_TOKEN: "gh-token",
    GITHUB_REPO: "owner/FutMorning",
    MAX_USERS: "3",
    ...overrides,
  };
}

// Replaces globalThis.fetch. teams: {teamId: team page data}.
export function fakeFetch({ teams = {}, github = 204 } = {}) {
  const calls = [];
  let n = 0;
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input instanceof Request ? input.url : input);
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ url, method: init.method || "GET", body });
    const tg = url.match(/^https:\/\/api\.telegram\.org\/bot[^/]+\/(\w+)$/);
    if (tg) {
      n++;
      return Response.json({ ok: true, result: tg[1] === "sendMessage" || tg[1] === "sendPhoto" ? { message_id: n, chat: { id: body.chat_id } } : true });
    }
    if (url.startsWith("https://api.github.com/")) return new Response(github === 204 ? null : "{}", { status: github });
    const team = url.match(/^https:\/\/www\.fotmob\.com\/api\/data\/teams\?id=(\d+)/);
    if (team && teams[team[1]]) return Response.json(teams[team[1]]);
    return new Response("not found", { status: 404 });
  };
  return {
    calls,
    telegram: (method) => calls.filter((c) => c.url.endsWith(`/${method}`)).map((c) => c.body),
    dispatches: () => calls.filter((c) => c.url.includes("/dispatches")).map((c) => c.body),
  };
}

// The tables as an older Worker left them: created, then the columns added since.
export async function legacySchema(env, schema) {
  for (const sql of schema) await env.DB.prepare(sql).run();
  for (const sql of ["ALTER TABLE follows ADD COLUMN pos INTEGER", "ALTER TABLE images ADD COLUMN sig TEXT", "ALTER TABLE users ADD COLUMN onboard TEXT"]) {
    await env.DB.prepare(sql).run();
  }
}

export const telegramUpdate = (env, update) => new Request("https://bot.example/telegram", {
  method: "POST", headers: { "X-Telegram-Bot-Api-Secret-Token": env.WEBHOOK_SECRET }, body: JSON.stringify(update),
});

// ctx.waitUntil, collecting the promises so a test can wait for the work to finish
export function makeCtx() {
  const pending = [];
  return { waitUntil: (p) => pending.push(p), done: () => Promise.all(pending) };
}
