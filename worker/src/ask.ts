// /ask: questions about the stored matches, answered by a language model that has to look
// things up with the tools in history.ts.
//
// The question goes on the delivery queue, because an answer takes several model calls and a
// Telegram webhook should return at once. The model never sees anything about the person but
// the teams they follow, and its only powers are the read-only tools. Every number in the
// answer is checked against what the tools returned (grounding.ts): one that isn't there
// sends the answer back once, and if it's still there the reader is told.

import { getFollows, getUser, isOwner, limits } from "./db.ts";
import { unsupported } from "./grounding.ts";
import { TOOLS, runTool } from "./history.ts";
import { send, tg } from "./telegram.ts";
import type { AskJob, Env, User } from "./types.ts";
import { tally } from "./usage.ts";
import { esc } from "./util.ts";

export const MAX_QUESTION = 300;
const RETRY_AFTER = [3e3, 10e3, 25e3]; // ms
const MAX_ROUNDS = 6; // rounds of lookups before it has to answer

const localDay = (tz: string, now: number) => new Intl.DateTimeFormat("en-CA", { timeZone: tz }).format(new Date(now));

// Which model answers: Google's on its free plan if its key is set, else DeepSeek's (paid, cheap).
// Both speak the same API. ASK_MODEL picks another model of the same provider.
function provider(env: Env) {
  if (env.GEMINI_API_KEY) return { url: "https://generativelanguage.googleapis.com/v1beta/openai", key: env.GEMINI_API_KEY, model: "gemini-3.5-flash-lite" };
  if (env.DEEPSEEK_API_KEY) return { url: "https://api.deepseek.com", key: env.DEEPSEEK_API_KEY, model: "deepseek-flash" };
  return null;
}

export const canAsk = (env: Env) => !!provider(env) && !!env.DELIVERIES;

const PRIVACY = "Questions go to Google's free AI plan, and Google may use them to improve its products, so leave out anything personal.";

// The /ask command, and any message that ends in a question mark.
export async function cmdAsk(env: Env, user: User, question: string, now = Date.now()) {
  if (!env.DELIVERIES || !canAsk(env)) return send(env, user.chat_id, "Questions aren't switched on for this bot.");
  if (!question) {
    return send(env, user.chat_id, "Ask about your teams' matches, for example:\n<code>/ask how has Real Madrid's xG changed since October?</code>\n<code>/ask who has the better defence, Arsenal or Liverpool?</code>" + (env.GEMINI_API_KEY ? `\n\n<i>${PRIVACY}</i>` : ""));
  }
  if (question.length > MAX_QUESTION) return send(env, user.chat_id, `That's a long one: keep it under ${MAX_QUESTION} characters.`);
  const max = limits(env).asks, day = localDay(user.tz, now);
  // counted in the same statement that checks it, so two quick questions can't both take the last one
  const counted = await env.DB.prepare(
    "UPDATE users SET asks_count = CASE WHEN asks_day = ? THEN asks_count + 1 ELSE 1 END, asks_day = ? WHERE chat_id = ? AND (asks_day <> ? OR asks_count < ? OR ?)",
  ).bind(day, day, user.chat_id, day, max, isOwner(env, user.chat_id) ? 1 : 0).run();
  if (!counted.meta.changes) return send(env, user.chat_id, `You've asked today's ${max} questions. Try again tomorrow.`);
  if (env.GEMINI_API_KEY && !user.asks_day) await send(env, user.chat_id, `<i>${PRIVACY}</i>`); // before their first answer
  await env.DELIVERIES.send({ ask: { chat: user.chat_id, question } }, { contentType: "json" });
  tally("queue_ops");
}

// The queue's side: work out the answer and send it.
export async function answerJob(env: Env, job: AskJob) {
  const { chat, question } = job.ask;
  const user = await getUser(env, chat);
  if (user?.status !== "active") return;
  await tg(env, "sendChatAction", { chat_id: chat, action: "typing" }).catch(() => {});
  let text: string;
  try {
    const teams = (await getFollows(env, chat)).map((f) => f.name);
    const a = await answer(env, question, teams);
    text = esc(a.text) + (a.unsupported.length ? `\n\n<i>⚠️ Not found in the match data: ${esc(a.unsupported.join(", "))}</i>` : "");
    tally("asks");
  } catch (e) {
    console.log("ask failed:", e instanceof Error ? e.stack : e);
    tally("asks_failed");
    text = "⚠️ I couldn't work that one out. Try again in a minute.";
  }
  await send(env, chat, text);
}

interface Message {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  tool_calls?: { id: string; type: "function"; function: { name: string; arguments: string } }[];
  tool_call_id?: string;
}

interface Completion {
  choices: { message: Message }[];
  usage?: { prompt_tokens?: number; completion_tokens?: number };
}

const system = (teams: string[], now: number) => `You answer questions about football matches from a database of finished matches, using the tools. Today is ${new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", weekday: "long", day: "numeric", month: "long", year: "numeric" }).format(new Date(now))}.
The person asking follows: ${teams.join(", ") || "no team yet"}. "We", "us" or "my team" means the first of them.

- Look it up before you answer. Never answer from memory: if the tools don't have it, say so and say what they do have.
- Give figures exactly as the tools give them. Don't add, subtract or work out averages or percentages yourself.
- Say how many matches a comparison rests on, and be careful with few of them.
- The database has finished matches only: no line-ups, injuries, transfers, odds or future matches.
- If the question isn't about football matches, say in one sentence that you only cover those.
- Plain text, no Markdown, at most 90 words. Start with the answer.`;

async function chat(env: Env, messages: Message[], tools: boolean): Promise<Message> {
  const p = provider(env)!;
  const request = () => fetch(`${env.LLM_API || p.url}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${p.key}` },
    body: JSON.stringify({
      model: env.ASK_MODEL || p.model, messages, max_tokens: 4000,
      tools: TOOLS.map(({ name, description, parameters }) => ({ type: "function", function: { name, description, parameters } })),
      tool_choice: tools ? "auto" : "none",
    }),
    signal: AbortSignal.timeout(60e3),
  });
  let r = await request();
  // busy, or over the free plan's requests a minute: that passes
  for (const wait of RETRY_AFTER) {
    if (r.status !== 429 && r.status !== 503) break;
    await new Promise((done) => setTimeout(done, wait * Number(env.RETRY_SCALE ?? 1)));
    r = await request();
  }
  if (!r.ok) throw new Error(`the model returned ${r.status}: ${(await r.text()).slice(0, 200)}`);
  const c = await r.json<Completion>();
  tally("ask_tokens_in", c.usage?.prompt_tokens ?? 0);
  tally("ask_tokens_out", c.usage?.completion_tokens ?? 0);
  const m = c.choices[0]?.message;
  if (!m) throw new Error("the model sent no message");
  return m;
}

export async function answer(env: Env, question: string, teams: string[], now = Date.now()) {
  const messages: Message[] = [{ role: "system", content: system(teams, now) }, { role: "user", content: question }];
  const evidence = [question, String(messages[0]!.content).split("\n")[0]!]; // the question's own numbers and today's date may be repeated
  let calls = 0, revised = false;
  for (let round = 0; ; round++) {
    const reply = await chat(env, messages, round < MAX_ROUNDS);
    messages.push(reply); // as it came: some models want their own fields back
    if (reply.tool_calls?.length && round < MAX_ROUNDS) {
      for (const c of reply.tool_calls) {
        calls++;
        let args: unknown = null;
        try { args = JSON.parse(c.function.arguments || "{}"); } catch { /* runTool says what's wrong */ }
        const out = await runTool(env, c.function.name, args);
        if (!out.error) evidence.push(out.text);
        messages.push({ role: "tool", tool_call_id: c.id, content: out.text });
      }
      continue;
    }
    const text = (reply.content || "").trim();
    if (!text) throw new Error("the model sent an empty answer");
    const bad = unsupported(text, evidence);
    if (bad.length && !revised && round < MAX_ROUNDS) {
      revised = true;
      messages.push({ role: "user", content: `These numbers aren't in what the tools returned: ${bad.join(", ")}. Look them up or leave them out, and answer again. Reply with only the answer.` });
      continue;
    }
    return { text: text.slice(0, 3500), unsupported: bad, calls, revised };
  }
}
