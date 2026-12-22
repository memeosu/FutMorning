"""Runs the analyst on the eval's matches, has a judge read every point, and writes the results.

    python analyst/eval/run.py run deepseek-flash test      # the analyses, into cache/runs/
    python analyst/eval/run.py judge deepseek-flash test    # the judge's labels, added to them
    python analyst/eval/run.py plant test                   # how many altered numbers the check catches
    python analyst/eval/run.py report test                  # results/<model>-<split>.json and paired-<split>.json

Only `run` and `judge` call the API; they need GEMINI_API_KEY or DEEPSEEK_API_KEY, by the model. Matches already done are
skipped, so a run can be stopped and carried on. The API lowers its concurrency limit as the
account's balance falls: run one command at a time. A match the account's limit stopped isn't saved.
What each command spent (at peak prices) is printed and added to cache/spend.jsonl.
"""
import asyncio
import json
import math
import random
import re
import statistics
import sys
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path[:0] = [str(HERE.parent), str(HERE)]

from matches import CACHE, load  # noqa: E402

from match_analyst import tools  # noqa: E402
from match_analyst.graph import AnalysisFailed, all_bad, brief_text, build_graph, evidence_in, unsupported, usage_of  # noqa: E402
from match_analyst.grounding import NUMBER, Evidence, numbers  # noqa: E402
from match_analyst.llm import chat_model  # noqa: E402
from match_analyst.prices import cost_usd  # noqa: E402
from match_analyst.schema import AnalysisRequest  # noqa: E402

RUNS, RESULTS = CACHE / "runs", HERE / "results"
JUDGE = "deepseek-v4-pro"
AT_ONCE = 4
ACCOUNT = re.compile(r"Error code: (402|429)")  # no balance, or too many calls for it: not the model's failure
LABELS = ("supported", "partly", "unsupported")

JUDGE_PROMPT = """You check a football match breakdown against the match data. For each numbered \
point, decide whether the data below backs it.

supported: every fact in it agrees with the data (each figure, what it measures, which team or \
player, which period), and its explanation is a fair reading of those facts.
partly: the main claim holds, but some detail is wrong or isn't in the data.
unsupported: the main claim contradicts the data or can't be told from it.

A sum or difference that is right counts as in the data. Tactical wording is fine when the figures \
fit it; naming a cause or a tactic nothing in the data shows is not. Check every figure before you decide.

Reply with JSON only: {"points": [{"n": 1, "label": "supported", "why": "at most 25 words"}]}"""


def model(name):
    return chat_model(f'{name.partition("-")[0]}:{name}', timeout=300)


def spent(what, usd):
    with open(CACHE / "spend.jsonl", "a", encoding="utf-8") as f:
        f.write(json.dumps({"what": what, "usd": round(usd, 4)}) + "\n")
    total = sum(json.loads(ln)["usd"] for ln in open(CACHE / "spend.jsonl", encoding="utf-8"))
    print(f"{what}: ${usd:.3f}; the eval so far: ${total:.2f} (peak prices)")


def runs_file(name, split):
    RUNS.mkdir(parents=True, exist_ok=True)
    return RUNS / f"{name}-{split}.json"


def read(path):
    return json.loads(path.read_text(encoding="utf-8")) if path.exists() else {}


def write(path, data):
    path.write_text(json.dumps(data, ensure_ascii=False, indent=1), encoding="utf-8")


async def analyse_one(graph, name, req):
    """One analysis, keeping the state as it goes so a failure still leaves the first submission."""
    started, state, error = time.monotonic(), {}, None
    try:
        async for state in graph.astream({"match": req.match, "focus_team_id": req.focus_team_id, "messages": []},
                                         config={"recursion_limit": 40}, stream_mode="values"):
            pass
    except AnalysisFailed as e:
        error = str(e)
    except Exception as e:
        error = f"{type(e).__name__}: {e}"[:300]
    msgs, first, final = state.get("messages") or [], state.get("first"), state.get("result")
    usage = usage_of(msgs)
    checks = state.get("checks")
    evidence = evidence_in(msgs) if msgs else None
    return {"seconds": round(time.monotonic() - started, 1), "error": error, "usage": usage.model_dump(),
            "cost_usd": cost_usd(name, usage), "tool_calls": state.get("tool_calls", 0),
            "checks": checks.model_dump() if checks else None,
            "first": first and first.model_dump(), "final": final and final.model_dump(),
            "flags": {k: a and unsupported(evidence, a) for k, a in (("first", first), ("final", final))},
            "evidence": [str(m.content) for m in msgs if m.type in ("human", "tool")]}


async def each(todo, work):
    gate = asyncio.Semaphore(AT_ONCE)

    async def one(item):
        async with gate:
            await work(item)
    await asyncio.gather(*(one(x) for x in todo))


def account_stopped(r):
    return bool(r["error"] and ACCOUNT.search(r["error"]))


async def run(name, split, limit):
    path = runs_file(name, split)
    done, graph, cost = read(path), build_graph(model(name)), []

    async def work(item):
        row, payload = item
        r = await analyse_one(graph, name, AnalysisRequest.model_validate_json(payload.read_text(encoding="utf-8")))
        cost.append(r["cost_usd"] or 0)
        if not account_stopped(r):
            done[row["id"]] = r
            write(path, done)
        print(row["id"], f"{r['seconds']}s ${r['cost_usd']}", r["error"] or r["checks"], flush=True)
    try:
        await each([x for x in load(split)[:limit] if x[0]["id"] not in done or account_stopped(done[x[0]["id"]])], work)
    finally:
        spent(f"run {name} {split}", sum(cost))


def match_data(m):
    """Everything the tools can say about the match, for the judge."""
    parts = [brief_text(m, None)]
    parts += [tools.lookup_stats(m, p) for p in tools.PERIODS if p in m.stats]
    parts += [tools.xg_timeline(m, n) for n in (15, 5, 45)]
    parts += [tools.match_events(m), tools.player_ratings(m), tools.head_to_head(m, 10)]
    return "\n\n".join(parts)


def points_of(r):
    """The different points in the first and final submissions, each judged once."""
    return list(dict.fromkeys(p for k in ("first", "final") if r[k] for p in r[k]["points"]))


async def judge(name, split, limit):
    path = runs_file(name, split)
    done, llm, cost = read(path), model(JUDGE), []

    async def work(item):
        row, payload = item
        r = done[row["id"]]
        points = points_of(r)
        m = AnalysisRequest.model_validate_json(payload.read_text(encoding="utf-8")).match
        text = f"MATCH DATA\n{match_data(m)}\n\nPOINTS\n" + "\n".join(f"{i}. {p}" for i, p in enumerate(points, 1))
        for _ in range(2):
            try:
                reply = await llm.ainvoke([("system", JUDGE_PROMPT), ("human", text)])
            except Exception as e:
                print(row["id"], f"not judged: {type(e).__name__}: {e}"[:200], flush=True)
                return
            cost.append(cost_usd(JUDGE, usage_of([reply])))
            try:
                got = json.loads(re.search(r"\{.*\}", str(reply.content), re.S).group(0))["points"]
                labels = {points[g["n"] - 1]: {"label": g["label"], "why": g["why"]} for g in got}
                if set(labels) == set(points) and all(v["label"] in LABELS for v in labels.values()):
                    r["judge"] = labels
                    write(path, done)
                    return
            except (AttributeError, KeyError, IndexError, TypeError, ValueError):
                pass
        print(row["id"], "the judge's reply couldn't be read twice")
    try:
        await each([x for x in load(split)[:limit] if x[0]["id"] in done and points_of(done[x[0]["id"]])
                    and "judge" not in done[x[0]["id"]]], work)
    finally:
        spent(f"judge {name} {split}", sum(cost))


def p95(values):
    return sorted(values)[max(0, math.ceil(0.95 * len(values)) - 1)]


def spread(values, digits):
    return {"median": round(statistics.median(values), digits), "p95": round(p95(values), digits)}


def summary(name, rows):
    started = len(rows)
    rows = [r for r in rows if not account_stopped(r)]
    out = {"model": name, "judge": JUDGE, "stopped_by_account_limit": started - len(rows),
           "matches": len(rows), "failed": sum(not r["final"] for r in rows),
           "errors": sorted(re.sub(r" \(request_id.*", "", r["error"]) for r in rows if r["error"]),
           "sent_back": sum(bool(r["checks"] and r["checks"]["revised"]) for r in rows),
           "points_dropped": sum(r["checks"]["dropped"] for r in rows if r["checks"]),
           "tool_calls": spread([r["tool_calls"] for r in rows], 1), "seconds": spread([r["seconds"] for r in rows], 1),
           "cost_usd": {**spread([r["cost_usd"] or 0 for r in rows], 4), "total": round(sum(r["cost_usd"] or 0 for r in rows), 3)}}
    for k in ("first", "final"):
        got = [r for r in rows if r[k]]
        written = sum(len(numbers(t)) for r in got for t in (r[k]["headline"], *r[k]["points"], r[k]["verdict"]))
        flagged = sum(len(all_bad(r["flags"][k])) for r in got)
        labels = [r["judge"][p]["label"] for r in got if "judge" in r for p in r[k]["points"]]
        out[k] = {"submissions": len(got), "points": sum(len(r[k]["points"]) for r in got), "numbers": written,
                  "numbers_unsupported": flagged, "unsupported_rate": round(flagged / written, 4) if written else None,
                  "judged_points": len(labels), "judge": {x: labels.count(x) for x in LABELS}}
    return out


def plant(split):
    """Alter each number of the final breakdowns, one at a time, by up to a quarter (at least one
    unit of its last digit), and count how many the check catches. Real mistakes are too rare to
    say how good it is at finding them."""
    rng = random.Random(1)
    out = {}
    for path in sorted(RUNS.glob(f"*-{split}.json")):
        tried = {k: [0, 0] for k in ("percent", "decimal", "integer")}
        for r in read(path).values():
            evidence = Evidence([e for e in r["evidence"] if not e.startswith("Not accepted")]) if r["final"] else None
            for text in r["final"]["points"] if r["final"] else []:
                for hit in NUMBER.finditer(text):
                    _, kind, value, decimals = numbers(hit.group(0))[0]
                    unit = 10 ** -decimals
                    off = max(1, round(value * rng.uniform(0.02, 0.25) / unit)) * unit
                    wrong = value - off if rng.random() < 0.5 and value > off else value + off
                    planted = f"{wrong:.{decimals}f}"
                    changed = text[: hit.start(1)] + planted + text[hit.end(1):]
                    caught = len(evidence.unsupported(changed)) > len(evidence.unsupported(text))
                    tried[kind][0] += 1
                    tried[kind][1] += caught
        out[path.stem.removesuffix(f"-{split}")] = {k: {"altered": n, "caught": c, "rate": round(c / n, 3)}
                                                    for k, (n, c) in tried.items() if n}
    write(RESULTS / f"altered-numbers-{split}.json", out)
    print(json.dumps(out, indent=1))


def report(split):
    RESULTS.mkdir(exist_ok=True)
    runs = {p.stem.removesuffix(f"-{split}"): read(p) for p in sorted(RUNS.glob(f"*-{split}.json"))}
    for name, rows in runs.items():
        write(RESULTS / f"{name}-{split}.json", summary(name, list(rows.values())))
    both = sorted(set.intersection(*({k for k, r in rows.items() if r["final"]} for rows in runs.values())))
    paired = {"match_ids": both, "models": [summary(name, [rows[k] for k in both]) for name, rows in runs.items()]}
    write(RESULTS / f"paired-{split}.json", paired)
    print(json.dumps({"each": [summary(n, list(rows.values())) for n, rows in runs.items()], "paired": paired}, indent=1))


if __name__ == "__main__":
    what, *args = sys.argv[1:]
    if what in ("report", "plant"):
        {"report": report, "plant": plant}[what](args[0])
    else:
        limit = int(args[2]) if len(args) > 2 else None
        asyncio.run({"run": run, "judge": judge}[what](args[0], args[1], limit))
