"""The report as text and the photo captions."""
from html import escape

from .context import context_lines
from .util import short_team


def build_report(m, tz):
    home, away = m["home"], m["away"]
    gh, ga = home["score"], away["score"]
    ours = [s for s in (home, away) if s["followed"]]
    if len(ours) == 1:
        us, them = (gh, ga) if ours[0] is home else (ga, gh)
        emoji = "✅" if us > them else "❌" if us < them else "🟰"
    else:
        emoji = "⚽"
    suffix = (f" (pens {m['pens'][0]}–{m['pens'][1]})" if m["status"] == "PEN" and m["pens"]
              else " (after extra time)" if m["status"] == "AET" else "")
    kickoff = m["kickoff"].astimezone(tz)
    league = " · ".join(x for x in (m["league"], m["round"]) if x)
    parts = [
        f"{emoji} <b>{escape(home['name'])} {gh}–{ga} {escape(away['name'])}</b>{suffix}\n"
        f"{escape(league)}\n"
        f"{kickoff.strftime('%a %d %b, %H:%M')} ({tz.key.split('/')[-1].replace('_', ' ')} time)"
    ]
    parts += context_lines(m)
    if m["timeline"]:
        parts.append("<b>Timeline</b>\n" + "\n".join(m["timeline"]))
    if m["stats"]:
        rows = [f"{str(h):>9} │ {label:^12} │ {a}" for label, h, a in m["stats"]]
        parts.append(f"<b>Team stats</b> ({escape(home['name'])} | {escape(away['name'])})\n"
                     "<pre>" + escape("\n".join(rows)) + "</pre>")
    if m["ratings"]:
        out = []
        if m["motm"] and m["motm"][0]:
            r = f" {m['motm'][1]:.1f}" if m["motm"][1] else ""
            out.append(f"🏆 Player of the match: <b>{escape(m['motm'][0])}</b>{r}")
        for name, followed, rated in sorted(m["ratings"], key=lambda t: not t[1]):
            shown = rated if followed else rated[:3]
            label = f"<b>{escape(name)}</b>" + ("" if followed else " (top 3)")
            out.append(label + "\n" + " · ".join(f"{escape(n)} {r:.1f}" for n, r in shown))
        parts.append("<b>Player ratings</b>\n" + "\n".join(out))
    elif m["source"] == "backup":
        parts.append("<i>The main data source didn't respond, so there are no ratings or xG this time.</i>")
    return "\n\n".join(parts)


def youtube_text(found):
    title, url = found
    return f"🎬 <b>Highlights</b>\n{escape(title)}\n{url}"


def result_emoji(m):
    home, away = m["home"], m["away"]
    ours = [s for s in (home, away) if s["followed"]]
    if len(ours) != 1:
        return "⚽"
    us, them = (home["score"], away["score"]) if ours[0] is home else (away["score"], home["score"])
    if us == them and m["status"] == "PEN" and m.get("pens"):
        us, them = m["pens"] if ours[0] is home else m["pens"][::-1]
    return "✅" if us > them else "❌" if us < them else "🟰"


def score_line(m):
    pens = f" (pens {m['pens'][0]}–{m['pens'][1]})" if m["status"] == "PEN" and m.get("pens") else ""
    return (f"{escape(m.get('short_home') or m['home']['name'])} {m['home']['score']}–"
            f"{m['away']['score']} {escape(m.get('short_away') or m['away']['name'])}{pens}")


def next_text(m, tz):
    n = m.get("next")
    if not n:
        return ""
    ko = n["kickoff"].astimezone(tz)
    where = "H" if n["we_home"] else "A"
    comp = f" · {escape(n['competition'])}" if n.get("competition") else ""
    return f"📅 Next: {escape(short_team(n['opponent']))} ({where}) · {ko.strftime('%a %d %b, %H:%M')}{comp}"


def report_caption(m, tz):
    """One clean line, with the details folded into a tap-to-expand quote."""
    line = f"{result_emoji(m)} <b>{score_line(m)}</b>"
    if m.get("motm") and m["motm"][0]:
        r = f" {m['motm'][1]:.1f}" if m["motm"][1] else ""
        line += f" · ⭐ {escape(m['motm'][0].split()[-1])}{r}"
    line = "\n".join([line, *context_lines(m)])
    details = []
    goals = [e for e in m.get("events") or [] if e["kind"] == "goal"]
    if goals:
        details.append("⚽ " + ", ".join(
            f"{e['minute']} {escape(e['player'])}{' (OG)' if e.get('og') else ' (pen)' if e.get('pen') else ''}"
            for e in goals))
    reds = [e for e in m.get("events") or [] if e["kind"] == "red"]
    if reds:
        details.append("🟥 " + ", ".join(f"{e['minute']} {escape(e['player'])}" for e in reds))
    league = " · ".join(x for x in (m["league"], m["round"]) if x)
    if league:
        details.append(f"🏆 {escape(league)}")
    if next_text(m, tz):
        details.append(next_text(m, tz))
    caption = line + ("\n<blockquote expandable>" + "\n".join(details) + "</blockquote>" if details else "")
    return caption if len(caption) <= 1000 else line
