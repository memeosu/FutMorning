"""Draws the match card and the lineups/ratings pitch as PNG images (Pillow).

Everything is drawn at S x size and scaled down at the end, so circles and
text come out smooth. Coordinates in this file are in final pixels (1080 wide).
"""
import io
import math
import re
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from urllib.request import Request, urlopen

from PIL import Image, ImageDraw, ImageFilter, ImageFont

S = 2
W = 1080
FONT_DIR = Path(__file__).resolve().parent.parent / "fonts"
UA = "football-report/2.0"

PLAYER_IMG = "https://images.fotmob.com/image_resources/playerimages/{}.png"
TEAM_IMG = "https://images.fotmob.com/image_resources/logo/teamlogo/{}.png"
LEAGUE_IMG = "https://images.fotmob.com/image_resources/logo/leaguelogo/{}.png"

BG = (15, 18, 24)
PANEL = (27, 31, 40)
PANEL_2 = (40, 45, 56)
LINE = (52, 58, 71)
TEXT = (242, 244, 247)
MUTED = (146, 154, 169)
FAINT = (98, 106, 120)
PITCH = (29, 35, 44)
PITCH_LINE = (58, 66, 80)
PHOTO_BG = (222, 226, 233)
YELLOW = (247, 197, 24)
RED = (230, 57, 53)
GREEN = (34, 180, 90)

# stats where the lower number is the better one
# league accents (the primary source league ids), bright enough to read on the dark cards
LEAGUE_COLORS = {
    47: (150, 96, 230),   # Premier League
    87: (255, 85, 70),    # LaLiga
    55: (40, 140, 240),   # Serie A
    54: (225, 40, 50),    # Bundesliga
    53: (205, 225, 40),   # Ligue 1
    42: (70, 120, 255),   # Champions League
    73: (255, 140, 20),   # Europa League
    10216: (30, 200, 120),  # Conference League
    132: (230, 60, 60),   # FA Cup
    133: (60, 170, 255),  # EFL Cup
    138: (240, 200, 60),  # Copa del Rey
    61: (40, 200, 140),   # Liga Portugal
    57: (250, 110, 40),   # Eredivisie
}
LEAGUE_FALLBACK = (120, 130, 150)


def league_color(league_id):
    try:
        return LEAGUE_COLORS.get(int(league_id), LEAGUE_FALLBACK)
    except (TypeError, ValueError):
        return LEAGUE_FALLBACK


LOWER_IS_BETTER = {"Fouls", "Offsides", "Yellows", "Reds", "Big ch. miss"}

_fonts = {}


def font(size, weight="Regular"):
    key = (size, weight)
    if key not in _fonts:
        _fonts[key] = ImageFont.truetype(str(FONT_DIR / f"Inter-{weight}.ttf"), int(size * S))
    return _fonts[key]


# ------------------------------------------------------------- images ----
def fetch_image(url):
    try:
        with urlopen(Request(url, headers={"User-Agent": UA}), timeout=15) as r:
            return Image.open(io.BytesIO(r.read())).convert("RGBA")
    except Exception:
        return None  # a missing photo falls back to the shirt number


def fetch_many(urls):
    urls = list(dict.fromkeys(u for u in urls if u))
    with ThreadPoolExecutor(8) as ex:
        return dict(zip(urls, ex.map(fetch_image, urls)))


# ------------------------------------------------------------- colours ----
def hex_rgb(s):
    s = s.strip().lstrip("#")
    return tuple(int(s[i:i + 2], 16) for i in (0, 2, 4))


def lum(c):
    return (0.299 * c[0] + 0.587 * c[1] + 0.114 * c[2]) / 255


def lighten(c, t):
    return tuple(int(v + (255 - v) * t) for v in c)


def mix(c, other, t):
    return tuple(int(a + (b - a) * t) for a, b in zip(c, other))


def ink_on(c):
    return (20, 22, 26) if lum(c) > 0.6 else (255, 255, 255)


def team_colors(raw):
    try:
        dm = raw["general"]["teamColors"]["darkMode"]
        h, a = hex_rgb(dm["home"]), hex_rgb(dm["away"])
    except (KeyError, TypeError, ValueError):
        h, a = (240, 240, 240), (64, 140, 255)
    h, a = [c if lum(c) >= 0.35 else lighten(c, 0.35) for c in (h, a)]
    if sum(abs(x - y) for x, y in zip(h, a)) < 120:  # two similar kits: keep them apart
        a = (64, 140, 255) if lum(h) > 0.6 else (240, 240, 240)
    return h, a


def rating_color(r):
    if r is None:
        return (88, 96, 110)
    if r >= 9:
        return (52, 120, 246)
    if r >= 8:
        return (0, 168, 196)
    if r >= 7:
        return (30, 168, 82)
    if r >= 6.5:
        return (214, 168, 0)
    if r >= 6:
        return (234, 124, 32)
    return (218, 44, 34)


# -------------------------------------------------------------- canvas ----
class Canvas:
    def __init__(self, height):
        self.img = Image.new("RGB", (W * S, height * S), BG)
        self.d = ImageDraw.Draw(self.img)

    def rect(self, x0, y0, x1, y1, fill, r=0, outline=None, width=1):
        self.d.rounded_rectangle([x0 * S, y0 * S, x1 * S, y1 * S], radius=r * S, fill=fill,
                                 outline=outline, width=int(width * S))

    def circle(self, cx, cy, rad, fill=None, outline=None, width=1):
        self.d.ellipse([(cx - rad) * S, (cy - rad) * S, (cx + rad) * S, (cy + rad) * S],
                       fill=fill, outline=outline, width=int(width * S))

    def arc(self, cx, cy, rad, start, end, fill, width=2):
        self.d.arc([(cx - rad) * S, (cy - rad) * S, (cx + rad) * S, (cy + rad) * S],
                   start, end, fill=fill, width=int(width * S))

    def line(self, pts, fill, width=2):
        self.d.line([(x * S, y * S) for x, y in pts], fill=fill, width=int(width * S))

    def polygon(self, pts, fill):
        self.d.polygon([(x * S, y * S) for x, y in pts], fill=fill)

    def text(self, x, y, s, size, weight="Regular", fill=TEXT, anchor="la"):
        self.d.text((x * S, y * S), s, font=font(size, weight), fill=fill, anchor=anchor)

    def textlen(self, s, size, weight="Regular"):
        return font(size, weight).getlength(s) / S

    def fit(self, s, size, weight, maxw, min_size=None):
        """Shrink, then truncate, until the text fits maxw. Returns (text, size)."""
        min_size = min_size or int(size * 0.8)
        while size > min_size and self.textlen(s, size, weight) > maxw:
            size -= 1
        while len(s) > 3 and self.textlen(s, size, weight) > maxw:
            s = s[:-2].rstrip() + "…"
        return s, size

    def paste(self, im, cx, cy, size, circle=False, bg=None):
        px = int(size * S)
        im = im.copy()
        if circle:  # photos fill the circle
            side = min(im.size)
            im = im.crop(((im.width - side) // 2, 0, (im.width + side) // 2, side))
            im = im.resize((px, px), Image.LANCZOS)
        else:  # logos keep their shape
            im.thumbnail((px, px), Image.LANCZOS)
        tile = Image.new("RGBA", (px, px), (bg + (255,)) if bg else (0, 0, 0, 0))
        tile.alpha_composite(im, ((px - im.width) // 2, (px - im.height) // 2))
        if circle:
            mask = Image.new("L", (px, px), 0)
            ImageDraw.Draw(mask).ellipse([0, 0, px - 1, px - 1], fill=255)
        else:
            mask = tile.split()[3]
        self.img.paste(tile.convert("RGB"), (int((cx - size / 2) * S), int((cy - size / 2) * S)), mask)

    def glow(self, cx, cy, rad, color, clip, alpha=90):
        """A soft patch of a club's colour behind its crest, kept inside the clip box (x0, y0, x1, y1, r)."""
        layer = Image.new("L", self.img.size, 0)
        ImageDraw.Draw(layer).ellipse([(cx - rad) * S, (cy - rad) * S, (cx + rad) * S, (cy + rad) * S], fill=alpha)
        layer = layer.filter(ImageFilter.GaussianBlur(rad * S * 0.45))
        mask = Image.new("L", self.img.size, 0)
        x0, y0, x1, y1, r = clip
        ImageDraw.Draw(mask).rounded_rectangle([x0 * S, y0 * S, x1 * S, y1 * S], radius=r * S, fill=255)
        layer = Image.composite(layer, Image.new("L", self.img.size, 0), mask)
        self.img.paste(Image.new("RGB", self.img.size, color), (0, 0), layer)

    def logo_chip(self, im, cx, cy, size):
        """League logos are drawn for light backgrounds: put them on a light disc."""
        self.circle(cx, cy, size / 2, fill=(238, 240, 244))
        self.paste(im, cx, cy, size * 0.68)

    def png(self, height, small=False):
        im = self.img.crop((0, 0, W * S, int(height * S))).resize((W, int(height)), Image.LANCZOS)
        if small:  # 256 colours: a third of the size, which the Worker (10 ms CPU) can serve for sure
            im = im.quantize(256, method=Image.MEDIANCUT, dither=Image.NONE)
        buf = io.BytesIO()
        im.save(buf, "PNG", optimize=True)
        return buf.getvalue()


# --------------------------------------------------------------- icons ----
def icon_ball(c, cx, cy, r=12, color=(250, 250, 250)):
    c.circle(cx, cy, r, color, outline=(25, 25, 25), width=1.5)
    pts = [(cx + 0.42 * r * math.cos(math.radians(a)), cy + 0.42 * r * math.sin(math.radians(a)))
           for a in range(-90, 270, 72)]
    c.polygon(pts, (25, 25, 25))


def icon_card(c, cx, cy, color, h=22):
    c.rect(cx - h * 0.35, cy - h / 2, cx + h * 0.35, cy + h / 2, color, r=3)


def icon_second_yellow(c, cx, cy, h=22):
    icon_card(c, cx - 4, cy - 3, YELLOW, h)
    icon_card(c, cx + 3, cy + 2, RED, h)


def icon_sub(c, cx, cy, coming_on, r=11):
    c.circle(cx, cy, r, GREEN if coming_on else RED)
    k = r * 0.5
    if coming_on:
        c.polygon([(cx, cy - k), (cx - k, cy + k * 0.6), (cx + k, cy + k * 0.6)], (255, 255, 255))
    else:
        c.polygon([(cx, cy + k), (cx - k, cy - k * 0.6), (cx + k, cy - k * 0.6)], (255, 255, 255))


def icon_assist(c, cx, cy, r=11):
    c.circle(cx, cy, r, (236, 239, 243), outline=(25, 25, 25), width=1.5)
    c.text(cx, cy + 0.5, "A", 14, "ExtraBold", (25, 25, 25), "mm")


def icon_star(c, cx, cy, r=11, color=(0, 168, 196)):
    pts = []
    for i in range(10):
        rad = r if i % 2 == 0 else r * 0.45
        a = math.radians(-90 + i * 36)
        pts.append((cx + rad * math.cos(a), cy + rad * math.sin(a)))
    c.polygon(pts, color)


def icon_var(c, cx, cy):
    w = c.textlen("VAR", 14, "ExtraBold") + 10
    c.rect(cx - w / 2, cy - 11, cx + w / 2, cy + 11, (236, 239, 243), r=4)
    c.text(cx, cy, "VAR", 14, "ExtraBold", (25, 25, 25), "mm")


def badge(c, cx, cy, rating, size=22, min_w=58):
    s = f"{rating:.1f}" if rating is not None else "–"
    w = max(min_w, c.textlen(s, size, "Bold") + 18)
    h = size + 12
    c.rect(cx - w / 2, cy - h / 2, cx + w / 2, cy + h / 2, rating_color(rating), r=7)
    c.text(cx, cy, s, size, "Bold", (255, 255, 255), "mm")
    return w


# ---------------------------------------------------------- data bits ----
def num(v):
    m = re.search(r"-?\d+(?:\.\d+)?", str(v))
    return float(m.group()) if m else None


def short_name(p):
    name = p.get("name") or "?"
    first, last = p.get("firstName") or "", p.get("lastName") or ""
    if len(name) <= 13:
        return name
    if last.lower() in ("júnior", "junior", "jr", "jr."):
        return f"{first} Jr."
    if first and last:
        return f"{first[0]}. {last}"
    return name


def perf_events(p):
    return [e.get("type", "") for e in ((p.get("performance") or {}).get("events") or [])]


def sub_events(p):
    return (p.get("performance") or {}).get("substitutionEvents") or []


def player_rating(p):
    r = (p.get("performance") or {}).get("rating")
    try:
        return float(r)
    except (TypeError, ValueError):
        return None


def motm_id(raw):
    pom = ((raw.get("content") or {}).get("matchFacts") or {}).get("playerOfTheMatch") or {}
    return pom.get("id")


def wanted_images(raw):
    urls = [LEAGUE_IMG.format((raw.get("general") or {}).get("parentLeagueId") or (raw.get("general") or {}).get("leagueId"))]
    for t in raw["header"]["teams"][:2]:
        urls.append(TEAM_IMG.format(t["id"]))
    lu = (raw.get("content") or {}).get("lineup") or {}
    for side in ("homeTeam", "awayTeam"):
        team = lu.get(side) or {}
        for p in (team.get("starters") or []) + [s for s in team.get("subs") or [] if sub_events(s)]:
            urls.append(PLAYER_IMG.format(p["id"]))
    if motm_id(raw):
        urls.append(PLAYER_IMG.format(motm_id(raw)))
    return urls


def wanted_images_for(m, raw):
    urls = wanted_images(raw)
    if (m.get("next") or {}).get("opponent_id"):
        urls.append(TEAM_IMG.format(m["next"]["opponent_id"]))
    return urls


# ---------------------------------------------------------- match card ----
CARD_STATS = ["Possession", "xG", "Shots", "On target", "Big chances", "Passes", "Corners", "Yellows"]


def match_card(m, raw, tz, imgs):
    c = Canvas(3600)
    P = 32
    cx = W / 2
    general = raw["general"]
    home_t, away_t = raw["header"]["teams"][:2]
    hc, ac = team_colors(raw)

    # league stripe, then league + date
    league_id = general.get("parentLeagueId") or general.get("leagueId")
    c.rect(0, 0, W, 8, league_color(league_id))
    y = 30
    x = P + 4
    league_logo = imgs.get(LEAGUE_IMG.format(league_id))
    if league_logo:
        c.logo_chip(league_logo, x + 22, y + 20, 44)
        x += 58
    league = " · ".join(t for t in (m["league"], m["round"]) if t)
    league, ls = c.fit(league, 30, "SemiBold", 560)
    c.text(x, y + 20, league, ls, "SemiBold", MUTED, "lm")
    ko = m["kickoff"].astimezone(tz)
    c.text(W - P - 4, y + 20, ko.strftime("%a %d %b · %H:%M"), 30, "Medium", MUTED, "rm")
    y += 64

    # header panel: logos, score, status, then the goal/card list
    events = m.get("events") or []
    top = y
    ph = 344 + (len(events) * 52 + 30 if events else 0)
    c.rect(P, top, W - P, top + ph, PANEL, r=28)
    for xx, col in ((205, hc), (W - 205, ac)):
        c.glow(xx, top + 108, 120, col, (P, top, W - P, top + ph, 28), alpha=70)
    for t, short, xx in ((home_t, m.get("short_home"), 205), (away_t, m.get("short_away"), W - 205)):
        logo = imgs.get(TEAM_IMG.format(t["id"]))
        if logo:
            c.paste(logo, xx, top + 108, 140)
        name, fs = c.fit(short or t["name"], 38, "Bold", 300, 28)
        c.text(xx, top + 206, name, fs, "Bold", TEXT, "ma")

    gh, ga = m["home"]["score"], m["away"]["score"]
    c.text(cx, top + 104, f"{gh} - {ga}", 118, "ExtraBold", TEXT, "mm")
    status = {"PEN": f"Penalties {m['pens'][0]}–{m['pens'][1]}" if m.get("pens") else "Penalties",
              "AET": "After extra time"}.get(m["status"], "Full time")
    c.text(cx, top + 190, status, 30, "SemiBold", MUTED, "mm")
    ours = [s for s in ("home", "away") if m[s]["followed"]]
    if len(ours) == 1:
        us, them = (gh, ga) if ours[0] == "home" else (ga, gh)
        if us == them and m["status"] == "PEN" and m.get("pens"):
            us, them = m["pens"] if ours[0] == "home" else m["pens"][::-1]
        label, col = (("WIN", GREEN) if us > them else ("LOSS", RED) if us < them else ("DRAW", (110, 118, 132)))
        w = c.textlen(label, 26, "ExtraBold") + 44
        c.rect(cx - w / 2, top + 230, cx + w / 2, top + 274, col, r=22)
        c.text(cx, top + 252, label, 26, "ExtraBold", (255, 255, 255), "mm")

    ey = top + 320
    if events:
        c.line([(P + 32, ey - 4), (W - P - 32, ey - 4)], LINE, 2)
        ey += 20
    for e in events:
        yy = ey + 24
        kind = e["kind"]
        if kind == "goal":
            icon_ball(c, cx, yy, 15, (230, 70, 60) if e.get("og") else (250, 250, 250))
        elif kind == "red":
            if e.get("second_yellow"):
                icon_second_yellow(c, cx, yy, 26)
            else:
                icon_card(c, cx, yy, RED, 26)
        elif kind == "miss":
            icon_ball(c, cx, yy, 15, (120, 126, 138))
        elif kind == "var":
            icon_var(c, cx, yy)
        main = e["player"]
        if len(main) > 16:
            main = main.split()[-1]  # long names: surname only
        tag = {"goal": " (OG)" if e.get("og") else " (pen)" if e.get("pen") else "",
               "miss": " (pen missed)"}.get(kind, "")
        if kind == "var":
            main, tag = e.get("detail", "VAR"), ""
        minute = e["minute"]
        mw = c.textlen(minute, 30, "SemiBold")
        if e["home"]:
            right = cx - 40
            c.text(right, yy, minute, 30, "SemiBold", MUTED, "rm")
            s, fs = c.fit(main + tag, 32, "SemiBold", right - mw - 12 - (P + 36), 24)
            c.text(right - mw - 12, yy, s, fs, "SemiBold", TEXT, "rm")
        else:
            left = cx + 40
            s, fs = c.fit(main + tag, 32, "SemiBold", (W - P - 36) - left - mw - 12, 24)
            c.text(left, yy, s, fs, "SemiBold", TEXT, "lm")
            c.text(left + c.textlen(s, fs, "SemiBold") + 12, yy, minute, 30, "SemiBold", MUTED, "lm")
        ey += 52
    y = top + ph + 22

    # stats panel: the key numbers only
    by_label = {label: (h, a) for label, h, a in m.get("stats") or []}
    wanted = CARD_STATS + (["Reds"] if any(num(v) for v in by_label.get("Reds", ())) else [])
    rows = [(label, *by_label[label]) for label in wanted if label in by_label]
    if rows:
        sh = 92 + len(rows) * 86
        c.rect(P, y, W - P, y + sh, PANEL, r=28)
        c.text(cx, y + 46, "Match stats", 34, "Bold", TEXT, "mm")
        yy = y + 106
        bx0, bx1 = P + 36, W - P - 36
        for label, h, a in rows:
            hv, av = num(h), num(a)
            hb = ab = False
            if hv is not None and av is not None and hv != av:
                lower = label in LOWER_IS_BETTER
                hb = (hv < av) if lower else (hv > av)
                ab = not hb
            for val, better, col, left in ((str(h), hb, hc, True), (str(a), ab, ac, False)):
                w = c.textlen(val, 32, "Bold") + 28
                x0 = bx0 if left else bx1 - w
                if better:
                    c.rect(x0, yy - 23, x0 + w, yy + 23, col, r=23)
                c.text(x0 + w / 2, yy, val, 32, "Bold", ink_on(col) if better else TEXT, "mm")
            c.text(cx, yy, label, 30, "Medium", MUTED, "mm")
            by = yy + 36
            total = (hv or 0) + (av or 0)
            mid = cx if not total else bx0 + (bx1 - bx0) * (hv or 0) / total
            gap = 5
            mid = min(max(mid, bx0 + 10 + gap), bx1 - 10 - gap)
            c.rect(bx0, by - 5, mid - gap, by + 5, hc, r=5)
            c.rect(mid + gap, by - 5, bx1, by + 5, ac, r=5)
            yy += 86
        y += sh + 22

    # bottom strip: player of the match | next match
    nxt = m.get("next")
    has_motm = bool(m.get("motm") and m["motm"][0])
    boxes = [b for b, ok in (("motm", has_motm), ("next", bool(nxt))) if ok]
    if boxes:
        bh = 176
        bw = (W - 2 * P - 20 * (len(boxes) - 1)) / len(boxes)
        for i, box in enumerate(boxes):
            x0 = P + i * (bw + 20)
            c.rect(x0, y, x0 + bw, y + bh, PANEL, r=28)
            if box == "motm":
                name, rating = m["motm"]
                photo = imgs.get(PLAYER_IMG.format(motm_id(raw)))
                pxc = x0 + 78
                c.circle(pxc, y + bh / 2, 48, PHOTO_BG)
                if photo:
                    c.paste(photo, pxc, y + bh / 2, 96, circle=True, bg=PHOTO_BG)
                icon_star(c, pxc + 38, y + bh / 2 - 38, 14)
                tx = x0 + 146
                c.text(tx, y + 44, "PLAYER OF THE MATCH", 22, "Bold", MUTED, "lm")
                shown = name.split()[-1] if len(boxes) > 1 else name
                nm, fs = c.fit(shown, 36, "ExtraBold", bw - 146 - 24, 26)
                c.text(tx, y + 92, nm, fs, "ExtraBold", TEXT, "lm")
                if rating:
                    badge(c, tx + 42, y + 138, rating, 28, 84)
            else:
                logo = imgs.get(TEAM_IMG.format(nxt.get("opponent_id")))
                lxc = x0 + 72
                if logo:
                    c.paste(logo, lxc, y + bh / 2, 80)
                tx = x0 + 136
                c.text(tx, y + 44, "NEXT MATCH", 22, "Bold", MUTED, "lm")
                opp = f"{nxt.get('short_opponent') or nxt['opponent']} ({'H' if nxt['we_home'] else 'A'})"
                nm, fs = c.fit(opp, 34, "ExtraBold", bw - 136 - 24, 24)
                c.text(tx, y + 92, nm, fs, "ExtraBold", TEXT, "lm")
                nko = nxt["kickoff"].astimezone(tz)
                when, ws = c.fit(nko.strftime("%a %d %b · %H:%M"), 26, "SemiBold", bw - 136 - 24, 20)
                c.text(tx, y + 136, when, ws, "SemiBold", MUTED, "lm")
        y += bh + 18

    return c.png(y + 26)


# ------------------------------------------------------------- lineups ----
def team_bar(c, team, team_id, y, imgs):
    P = 24
    c.rect(P, y, W - P, y + 84, PANEL, r=20)
    logo = imgs.get(TEAM_IMG.format(team_id))
    x = P + 24
    if logo:
        c.paste(logo, x + 26, y + 42, 52)
        x += 68
    name, fs = c.fit(team.get("name", ""), 32, "Bold", 520)
    c.text(x, y + 42, name, fs, "Bold", TEXT, "lm")
    x += c.textlen(name, fs, "Bold") + 18
    r = None
    try:
        r = float(team.get("rating"))
    except (TypeError, ValueError):
        pass
    if r is not None:
        bw = badge(c, 0, -1000, r, 24)  # measure off-canvas
        badge(c, x + bw / 2, y + 42, r, 24)
    if team.get("formation"):
        c.text(W - P - 28, y + 42, team["formation"], 30, "Bold", MUTED, "rm")
    return y + 84


def draw_pitch(c, x0, y0, x1, y1):
    c.rect(x0, y0, x1, y1, PITCH, r=18)
    lw = 2
    mx, my = (x0 + x1) / 2, (y0 + y1) / 2
    w = x1 - x0
    c.rect(x0 + 14, y0 + 14, x1 - 14, y1 - 14, None, r=6, outline=PITCH_LINE, width=lw)
    c.line([(x0 + 14, my), (x1 - 14, my)], PITCH_LINE, lw)
    c.circle(mx, my, 92, None, PITCH_LINE, lw)
    c.circle(mx, my, 5, PITCH_LINE)
    for top in (True, False):
        edge = y0 + 14 if top else y1 - 14
        sign = 1 if top else -1
        bw, bd = w * 0.56, 150
        gw, gd = w * 0.26, 54
        ya, yb = sorted((edge, edge + sign * bd))
        c.rect(mx - bw / 2, ya, mx + bw / 2, yb, None, outline=PITCH_LINE, width=lw)
        ya, yb = sorted((edge, edge + sign * gd))
        c.rect(mx - gw / 2, ya, mx + gw / 2, yb, None, outline=PITCH_LINE, width=lw)
        spot = edge + sign * 104
        c.arc(mx, spot, 80, 37 if top else 217, 143 if top else 323, PITCH_LINE, lw)


def draw_player(c, p, cx, cy, imgs, star_id, d=74):
    ev = perf_events(p)
    rating = player_rating(p)
    photo = imgs.get(PLAYER_IMG.format(p["id"]))
    c.circle(cx, cy, d / 2 + 3, (70, 78, 92))
    if photo:
        c.circle(cx, cy, d / 2, PHOTO_BG)
        c.paste(photo, cx, cy, d, circle=True, bg=PHOTO_BG)
    else:
        c.circle(cx, cy, d / 2, PANEL_2)
        c.text(cx, cy, str(p.get("shirtNumber") or "?"), 30, "Bold", TEXT, "mm")

    # icons around the photo
    goals = sum(1 for t in ev if t in ("goal", "penaltyGoal"))
    own = sum(1 for t in ev if "own" in t.lower())
    for i in range(goals + own):
        icon_ball(c, cx + d / 2 - 2 - i * 18, cy - d / 2 + 8, 12,
                  (230, 70, 60) if i >= goals else (250, 250, 250))
    if "assist" in ev:
        icon_assist(c, cx + d / 2 + 2, cy + 16)
    if "secondYellow" in ev:
        icon_second_yellow(c, cx - d / 2 + 6, cy - d / 2 + 10, 20)
    elif "redCard" in ev:
        icon_card(c, cx - d / 2 + 6, cy - d / 2 + 10, RED, 20)
    elif "yellowCard" in ev:
        icon_card(c, cx - d / 2 + 6, cy - d / 2 + 10, YELLOW, 20)
    subs = sub_events(p)
    if any(s.get("type") == "subOut" for s in subs):
        icon_sub(c, cx - d / 2 - 2, cy + 16, False)
    elif any(s.get("type") == "subIn" for s in subs):
        icon_sub(c, cx - d / 2 - 2, cy + 16, True)

    bw = badge(c, cx, cy + d / 2 + 2, rating, 20, 52)
    if star_id and p["id"] == star_id:
        icon_star(c, cx + bw / 2 + 14, cy + d / 2 + 2, 11)

    num_s = str(p.get("shirtNumber") or "")
    name, fs = c.fit(short_name(p), 22, "SemiBold", 168 - c.textlen(num_s + " ", 20, "Medium"))
    nw = c.textlen(num_s + " ", 20, "Medium")
    total = nw + c.textlen(name, fs, "SemiBold")
    x = cx - total / 2
    ny = cy + d / 2 + 36
    c.text(x, ny, num_s + " ", 20, "Medium", MUTED, "lm")
    c.text(x + nw, ny, name, fs, "SemiBold", TEXT, "lm")


def lineup_image(raw, imgs):
    lu = raw["content"]["lineup"]
    home, away = lu["homeTeam"], lu["awayTeam"]
    hid, aid = raw["header"]["teams"][0]["id"], raw["header"]["teams"][1]["id"]
    star = motm_id(raw)
    c = Canvas(3400)
    P = 24
    y = team_bar(c, home, hid, 24, imgs) + 12

    half = 760
    top, bottom = y, y + 2 * half
    draw_pitch(c, P, top, W - P, bottom)
    span = W - 2 * P - 150

    def place(starters, first, last):
        """Each line of the formation (GK, defence, midfield...) gets an even
        share of the half, from `first` (goalkeeper) to `last` (forwards)."""
        ps = [p for p in starters or [] if "x" in (p.get("verticalLayout") or {})]
        keys = sorted({round(p["verticalLayout"]["y"] * 20) for p in ps})
        step = (last - first) / max(1, len(keys) - 1)
        d = max(56, min(74, abs(step) - 62))
        for p in ps:
            yield p, keys.index(round(p["verticalLayout"]["y"] * 20)) * step + first, d

    for p, py, d in place(home.get("starters"), top + 66, top + half - 92):
        draw_player(c, p, P + 75 + p["verticalLayout"]["x"] * span, py, imgs, star, d)
    for p, py, d in place(away.get("starters"), bottom - 110, top + half + 58):
        # away team attacks upwards: mirror left/right too
        draw_player(c, p, P + 75 + (1 - p["verticalLayout"]["x"]) * span, py, imgs, star, d)
    y = bottom + 12
    y = team_bar(c, away, aid, y, imgs) + 20

    # substitutes who came on
    cols = []
    for team in (home, away):
        played = [s for s in team.get("subs") or [] if any(e.get("type") == "subIn" for e in sub_events(s))]
        played.sort(key=lambda s: min(e.get("time") or 0 for e in sub_events(s)))
        cols.append(played)
    rows = max(len(cols[0]), len(cols[1]))
    if rows:
        ph = 76 + rows * 72
        c.rect(P, y, W - P, y + ph, PANEL, r=20)
        c.text(W / 2, y + 38, "Substitutes", 28, "Bold", TEXT, "mm")
        colw = (W - 2 * P) / 2
        for ci, players in enumerate(cols):
            x0 = P + ci * colw
            for ri, s in enumerate(players):
                yy = y + 102 + ri * 72
                t = min(e.get("time") or 0 for e in sub_events(s) if e.get("type") == "subIn")
                icon_sub(c, x0 + 34, yy, True)
                c.text(x0 + 54, yy, f"{t}'", 22, "SemiBold", MUTED, "lm")
                photo = imgs.get(PLAYER_IMG.format(s["id"]))
                px = x0 + 124
                c.circle(px, yy, 26, PHOTO_BG if photo else PANEL_2)
                if photo:
                    c.paste(photo, px, yy, 52, circle=True, bg=PHOTO_BG)
                bwid = 54
                name, fs = c.fit(short_name(s), 24, "SemiBold", colw - 124 - 34 - bwid - 34)
                c.text(px + 38, yy, name, fs, "SemiBold", TEXT, "lm")
                ev = perf_events(s)
                ix = px + 38 + c.textlen(name, fs, "SemiBold") + 16
                for t_ in ev:
                    if ix > x0 + colw - bwid - 40:
                        break
                    if t_ in ("goal", "penaltyGoal"):
                        icon_ball(c, ix, yy, 11)
                    elif t_ == "assist":
                        icon_assist(c, ix, yy, 10)
                    elif t_ == "yellowCard":
                        icon_card(c, ix, yy, YELLOW, 18)
                    elif t_ in ("redCard", "secondYellow"):
                        icon_card(c, ix, yy, RED, 18)
                    else:
                        continue
                    ix += 26
                badge(c, x0 + colw - 24 - bwid / 2, yy, player_rating(s), 21, bwid)
        y += ph + 16
    return c.png(y + 24)


# -------------------------------------------------------------- digest ----
RESULT_STYLE = {"W": ("WIN", GREEN), "L": ("LOSS", RED), "D": ("DRAW", (110, 118, 132))}


def digest_image(title, subtitle, groups):
    """One card with every new result, grouped by league.
    groups: [{"league", "league_id", "rows": [{"home": {"name", "id", "score"}, "away": {...},
    "color" (the followed club's colour), "result" ("W"/"D"/"L"/None), "note", "motm"}]}]"""
    urls = [LEAGUE_IMG.format(g["league_id"]) for g in groups if g.get("league_id")]
    urls += [TEAM_IMG.format(r[s]["id"]) for g in groups for r in g["rows"] for s in ("home", "away") if r[s].get("id")]
    imgs = fetch_many(urls)
    P, ROW, cx = 32, 178, W / 2
    height = 150 + sum(70 + len(g["rows"]) * ROW + 28 for g in groups) + 70
    c = Canvas(height + 50)
    c.rect(0, 0, W, 8, (90, 100, 120))
    x0 = 0
    for g in groups:  # the stripe shows every league of the night
        w = W / len(groups)
        c.rect(x0, 0, x0 + w, 8, league_color(g.get("league_id")))
        x0 += w
    c.text(P + 4, 70, title, 46, "ExtraBold", TEXT, "lm")
    c.text(P + 4, 116, subtitle, 28, "Medium", MUTED, "lm")
    y = 150
    for g in groups:
        col = league_color(g.get("league_id"))
        x = P + 4
        logo = imgs.get(LEAGUE_IMG.format(g.get("league_id")))
        if logo:
            c.logo_chip(logo, x + 22, y + 30, 44)
            x += 58
        name, fs = c.fit(g["league"].upper(), 26, "Bold", W - 2 * P - 80)
        c.text(x, y + 30, name, fs, "Bold", col, "lm")
        y += 70
        top = y
        c.rect(P, top, W - P, top + len(g["rows"]) * ROW, PANEL, r=24)
        for i, r in enumerate(g["rows"]):
            ry = top + i * ROW
            if i:
                c.line([(P + 28, ry), (W - P - 28, ry)], LINE, 2)
            if r.get("color"):  # the followed club's colour down the side
                c.rect(P + 12, ry + 24, P + 19, ry + ROW - 24, r["color"], r=4)
            for side, lx, nx, anchor in (("home", P + 72, cx - 112, "rm"), ("away", W - P - 72, cx + 112, "lm")):
                t = r[side]
                lg = imgs.get(TEAM_IMG.format(t.get("id")))
                if lg:
                    c.paste(lg, lx, ry + 62, 66)
                nm, nfs = c.fit(t["name"], 32, "Bold", 232, 24)
                c.text(nx, ry + 62, nm, nfs, "Bold", TEXT, anchor)
            c.text(cx, ry + 58, f"{r['home']['score']}–{r['away']['score']}", 56, "ExtraBold", TEXT, "mm")
            if r.get("result") in RESULT_STYLE:
                label, rc = RESULT_STYLE[r["result"]]
                w = c.textlen(label, 18, "ExtraBold") + 28
                c.rect(cx - w / 2, ry + 98, cx + w / 2, ry + 126, rc, r=14)
                c.text(cx, ry + 112, label, 18, "ExtraBold", (255, 255, 255), "mm")
            line = " · ".join(x for x in (r.get("note"), r.get("motm")) if x)
            if line:
                line, lfs = c.fit(line, 24, "Medium", W - 2 * P - 80)
                c.text(cx, ry + 152, line, lfs, "Medium", MUTED, "mm")
        y = top + len(g["rows"]) * ROW + 28
    c.text(cx, y + 26, "Full match cards below", 24, "Medium", FAINT, "mm")
    return c.png(y + 60)


# ------------------------------------------------------- /next and /table ----
def week_image(title, subtitle, days, window_note):
    """Coming fixtures by day. days: [{"label", "rows": [{"time", "home": {"name", "id"},
    "away": {...}, "league", "league_id", "morning" (True/False: inside their time window, None: no window)}]}]"""
    urls = [TEAM_IMG.format(r[s]["id"]) for d in days for r in d["rows"] for s in ("home", "away") if r[s].get("id")]
    urls += [LEAGUE_IMG.format(r["league_id"]) for d in days for r in d["rows"] if r.get("league_id")]
    imgs = fetch_many(urls)
    P, ROW, cx = 32, 150, W / 2
    height = 150 + sum(64 + len(d["rows"]) * ROW + 24 for d in days) + (90 if days else 120)
    c = Canvas(height + 40)
    c.rect(0, 0, W, 8, (90, 140, 255))
    c.text(P + 4, 70, title, 46, "ExtraBold", TEXT, "lm")
    c.text(P + 4, 116, subtitle, 28, "Medium", MUTED, "lm")
    y = 150
    if not days:
        c.text(cx, y + 50, "No matches in the next 7 days", 30, "SemiBold", MUTED, "mm")
        return c.png(y + 110)
    for d in days:
        c.text(P + 4, y + 30, d["label"].upper(), 26, "Bold", MUTED, "lm")
        y += 64
        top = y
        c.rect(P, top, W - P, top + len(d["rows"]) * ROW, PANEL, r=24)
        for i, r in enumerate(d["rows"]):
            ry = top + i * ROW
            if i:
                c.line([(P + 28, ry), (W - P - 28, ry)], LINE, 2)
            for side, lx, nx, anchor in (("home", P + 70, cx - 100, "rm"), ("away", W - P - 70, cx + 100, "lm")):
                t = r[side]
                lg = imgs.get(TEAM_IMG.format(t.get("id")))
                if lg:
                    c.paste(lg, lx, ry + 56, 60)
                nm, nfs = c.fit(t["name"], 31, "Bold", 240, 24)
                c.text(nx, ry + 56, nm, nfs, "Bold", TEXT, anchor)
            c.text(cx, ry + 56, r["time"], 36, "ExtraBold", TEXT, "mm")
            # bottom line: the competition, and with a time window whether it's inside it
            col = league_color(r.get("league_id"))
            label, lfs = c.fit(r.get("league") or "", 21, "SemiBold", 330)
            if r.get("morning") is not None:
                note = "In your window" if r["morning"] else "Not in your window"
                lw = c.textlen(label, lfs, "SemiBold") + 30
                nw = c.textlen(note, 21, "SemiBold") + 30
                x = cx - (lw + 12 + nw) / 2
                c.rect(x, ry + 100, x + lw, ry + 132, mix(PANEL, col, 0.28), r=16)
                c.text(x + lw / 2, ry + 116, label, lfs, "SemiBold", lighten(col, 0.35), "mm")
                x += lw + 12
                ncol = (60, 190, 120) if r["morning"] else FAINT
                c.rect(x, ry + 100, x + nw, ry + 132, mix(PANEL, ncol, 0.22), r=16)
                c.text(x + nw / 2, ry + 116, note, 21, "SemiBold", lighten(ncol, 0.25) if r["morning"] else MUTED, "mm")
            elif label:
                lw = c.textlen(label, lfs, "SemiBold") + 30
                c.rect(cx - lw / 2, ry + 100, cx + lw / 2, ry + 132, mix(PANEL, col, 0.28), r=16)
                c.text(cx, ry + 116, label, lfs, "SemiBold", lighten(col, 0.35), "mm")
        y = top + len(d["rows"]) * ROW + 24
    c.text(cx, y + 30, window_note, 24, "Medium", FAINT, "mm")
    return c.png(y + 64, small=True)


def table_image(league, league_id, rows, legend, highlight):
    """A league table. rows: the primary source table rows; highlight: the primary source ids of the followed clubs."""
    imgs = fetch_many([TEAM_IMG.format(r["id"]) for r in rows] + ([LEAGUE_IMG.format(league_id)] if league_id else []))
    P, ROW = 32, 58
    col = league_color(league_id)
    height = 130 + 56 + len(rows) * ROW + 30 + (len(legend) and 70)
    c = Canvas(height + 40)
    c.rect(0, 0, W, 8, col)
    x = P + 4
    logo = imgs.get(LEAGUE_IMG.format(league_id))
    if logo:
        c.logo_chip(logo, x + 28, 72, 56)
        x += 72
    name, fs = c.fit(league, 42, "ExtraBold", W - x - P)
    c.text(x, 72, name, fs, "ExtraBold", TEXT, "lm")
    y = 130
    cols = {"P": 640, "W": 712, "D": 772, "L": 832, "GD": 918, "Pts": W - P - 30}
    c.text(P + 34, y + 24, "#", 22, "SemiBold", FAINT, "mm")
    c.text(P + 130, y + 24, "Team", 22, "SemiBold", FAINT, "lm")
    for k, cxx in cols.items():
        c.text(cxx, y + 24, k, 22, "SemiBold", FAINT, "mm")
    y += 56
    c.rect(P, y, W - P, y + len(rows) * ROW, PANEL, r=20)
    for i, r in enumerate(rows):
        ry = y + i * ROW
        mine = r.get("id") in highlight
        if mine:  # a followed club: a lit-up row in the league colour, outlined, with a star after its name
            c.rect(P + 6, ry + 4, W - P - 6, ry + ROW - 4, mix(PANEL, col, 0.42), r=12,
                   outline=mix(col, TEXT, 0.35), width=2)
        if r.get("qualColor"):
            try:
                c.rect(P + 8, ry + 14, P + 13, ry + ROW - 14, hex_rgb(r["qualColor"]), r=2)
            except ValueError:
                pass
        weight = "ExtraBold" if mine else "SemiBold"
        c.text(P + 34, ry + ROW / 2, str(r.get("idx", i + 1)), 24, weight, TEXT if mine else MUTED, "mm")
        lg = imgs.get(TEAM_IMG.format(r.get("id")))
        if lg:
            c.paste(lg, P + 88, ry + ROW / 2, 38)
        nm, nfs = c.fit(r.get("shortName") or r.get("name", ""), 27, weight, 440, 22)
        c.text(P + 122, ry + ROW / 2, nm, nfs, weight, TEXT, "lm")
        if mine:
            sx, sy = P + 122 + c.textlen(nm, nfs, weight) + 22, ry + ROW / 2
            c.polygon([(sx + math.sin(a * math.pi / 5) * (11 if a % 2 == 0 else 4.6),
                        sy - math.cos(a * math.pi / 5) * (11 if a % 2 == 0 else 4.6)) for a in range(10)], (255, 200, 61))
        gd = r.get("goalConDiff", 0)
        vals = {"P": r.get("played"), "W": r.get("wins"), "D": r.get("draws"), "L": r.get("losses"),
                "GD": f"+{gd}" if isinstance(gd, int) and gd > 0 else gd, "Pts": r.get("pts")}
        for k, cxx in cols.items():
            c.text(cxx, ry + ROW / 2, str(vals[k] if vals[k] is not None else ""), 26 if k == "Pts" else 24,
                   "ExtraBold" if k == "Pts" or mine else "Medium", TEXT if k == "Pts" or mine else MUTED, "mm")
    y += len(rows) * ROW + 30
    x = P + 8
    for item in legend:  # what the colours at the side mean
        try:
            lc = hex_rgb(item["color"])
        except (KeyError, ValueError):
            continue
        label = item.get("title", "")
        w = c.textlen(label, 22, "Medium")
        if x + w + 40 > W - P:
            break
        c.circle(x + 8, y + 22, 8, fill=lc)
        c.text(x + 24, y + 22, label, 22, "Medium", MUTED, "lm")
        x += w + 60
    return c.png(y + (60 if legend else 10), small=True)


def render_all(m, raw, tz):
    """Returns [(filename, png_bytes, caption_hint)] — card always, pitch when lineups exist."""
    imgs = fetch_many(wanted_images_for(m, raw))
    out = [("match.png", match_card(m, raw, tz, imgs))]
    lu = (raw.get("content") or {}).get("lineup") or {}
    if (lu.get("homeTeam") or {}).get("starters") and (lu.get("awayTeam") or {}).get("starters"):
        out.append(("lineups.png", lineup_image(raw, imgs)))
    return out
