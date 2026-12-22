// Checks that every number in an answer appears in what the model was shown. The same rules
// as analyst/match_analyst/grounding.py (which explains them), tested on the same cases:
// tests/fixtures/grounding_cases.json. Change one, change the other, then that file.

type Kind = "percent" | "decimal" | "integer";
interface Found { written: string; kind: Kind; value: number; decimals: number }

const NUMBER = /(?<![A-Za-z0-9_.])(\d+(?:\.\d+)?)(\s?%|\s(?:per\s?cent)\b)?/gi;
const ALLOWED = /\b(?:45|90)(?:th)?[\s-]minutes?\b|\bout of 10\b/gi;
const TEN_MEN = /\b10(?:\s|-)(?:men|man|players)\b/gi;
const RED = /\bred\b/i;
const DATE = /\b(\d{4})-\d{2}-\d{2}\b/g;

export function numbers(text: string): Found[] {
  return [...text.matchAll(NUMBER)].map(([, digits = "", pct]) => {
    const decimals = digits.split(".")[1]?.length ?? 0;
    return { written: pct ? `${digits}%` : digits, kind: pct ? "percent" : decimals ? "decimal" : "integer", value: Number(digits), decimals };
  });
}

// The numbers in `text` that the evidence doesn't have, as written, each once.
export function unsupported(text: string, evidence: string[]): string[] {
  const known: Record<Kind, Set<number>> = { percent: new Set(), decimal: new Set(), integer: new Set() };
  for (const e of evidence) for (const n of numbers(e.replace(DATE, "$1"))) known[n.kind].add(n.value);
  let rest = text.replace(ALLOWED, " ");
  if (evidence.some((e) => RED.test(e))) rest = rest.replace(TEN_MEN, " ");
  const bad = numbers(rest).filter((n) => {
    if (n.kind === "integer") return !known.integer.has(n.value) && !known.percent.has(n.value);
    const half = 0.5 * 10 ** -n.decimals + 1e-9;
    return ![...known[n.kind]].some((v) => Math.abs(n.value - v) <= half);
  });
  return [...new Set(bad.map((n) => n.written))];
}
