// The public status page: the numbers from metrics.ts, in the admin page's colours.

import type { Reliability } from "./metrics.ts";
import { esc } from "./util.ts";

const CSS = `:root{--bg:#f3f0e8;--ink:#11170e;--muted:#5d6458;--line:#dcd6c8;--green:#1f8948}
@media(prefers-color-scheme:dark){:root{--bg:#11170e;--ink:#f3f0e8;--muted:#a5ad9d;--line:#2d3628;--green:#4fc47c}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.5 ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:680px;margin:0 auto;padding:40px 20px 64px}h1{font-size:28px;letter-spacing:-.02em;margin:0 0 4px}p{color:var(--muted);margin:0 0 28px}
dl{margin:0}div{display:grid;grid-template-columns:1fr auto;gap:2px 20px;padding:14px 0;border-top:1px solid var(--line)}dt{font-weight:600}
dd{margin:0;text-align:right;font-weight:700;font-variant-numeric:tabular-nums}dd.why{grid-column:1/-1;text-align:left;font-weight:400;color:var(--muted);font-size:14px}
a{color:var(--green)}footer{margin-top:28px;color:var(--muted);font-size:14px}`;

export function statusPage(r: Reliability): string {
  const none = "no data yet";
  const show = (v: number | null, unit = "") => (v === null ? none : `${v.toLocaleString("en")}${unit}`);
  const wait = r.minutes_after_full_time, m = r.messages, a = r.analysis;
  const rows: [string, string, string][] = [
    ["Report after full time, median", show(wait.median, " min"), `Over ${wait.reports} reports. The bot looks for finished matches once an hour, so up to an hour of this is waiting.`],
    ["Report after full time, 95th percentile", show(wait.p95, " min"), "19 in 20 reports arrived within this."],
    ["Messages delivered", show(m.success_percent, "%"), `${m.sent.toLocaleString("en")} sent, ${m.not_delivered.toLocaleString("en")} not. Someone blocking the bot counts as not delivered.`],
    ["Repeat sends stopped", show(m.repeats_stopped), "Times a second run or a retry was told a message had already gone, or was on its way."],
    ["Matches covered", show(r.matches), "With at least one message sent."],
    ["Match analyses", show(a.written), `${a.sent_back_for_a_number} sent back because a number wasn't in the match data; ${a.points_dropped} points dropped for good.`],
    ["Cost of an analysis", a.average_cost_usd === null ? none : `$${a.average_cost_usd.toFixed(4)}`, "What the language model charged, at its peak price; $0 on a free plan. Everything else runs on free plans."],
    ["Questions answered", show(r.questions.answered), `${r.questions.failed} failed.`],
  ];
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>FutMorning status</title><meta name="description" content="How quickly and reliably FutMorning delivers match reports"><style>${CSS}</style></head><body><main>
<h1>FutMorning status</h1><p>The last ${r.days} days, measured from the bot's own delivery records.</p>
<dl>${rows.map(([k, v, why]) => `<div><dt>${esc(k)}</dt><dd>${esc(v)}</dd><dd class="why">${esc(why)}</dd></div>`).join("")}</dl>
<footer>Updated ${esc(r.updated.slice(0, 16).replace("T", " "))} UTC, at most every 10 minutes · <a href="/status.json">JSON</a> · <a href="https://github.com/memeosu/FutMorning">Source code</a></footer></main></body></html>`;
}
