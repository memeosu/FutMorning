// The Mini App's page (/app), script (/app/app.js) and Motion (/app/motion.js). Plain HTML, CSS
// and JS, no build step. It looks like a Telegram settings screen: grouped lists on Telegram's own
// theme (light or dark), system type, FutMorning's green as the one accent. Motion only where
// it explains a change: rows slide when reordered, the window selector's thumb springs to its
// new spot, a removed team collapses, the time zone list unfolds. Reduced motion keeps fades.
// (No backticks in the client code: it lives in a String.raw template.)

export { MOTION_JS } from "./vendor/motion.js";

export const APP_CSP = "default-src 'none'; script-src 'self' https://telegram.org; style-src 'unsafe-inline'; " +
  "img-src https://images.fotmob.com data:; connect-src 'self'; form-action 'self'; base-uri 'none'";

export const APP_HTML = String.raw`<!doctype html>
<html lang="en"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="color-scheme" content="light dark">
<title>FutMorning</title>
<script src="https://telegram.org/js/telegram-web-app.js"></script>
<style>
:root{
  --bg:var(--tg-theme-secondary-bg-color,#efeff3);
  --card:var(--tg-theme-section-bg-color,var(--tg-theme-bg-color,#fff));
  --text:var(--tg-theme-text-color,#111);
  --hint:var(--tg-theme-hint-color,#8a8a8e);
  --line:var(--tg-theme-section-separator-color,rgba(60,60,67,.14));
  --fill:rgba(118,118,128,.12);
  --thumb:#fff;
  --press:rgba(118,118,128,.14);
  --accent:#1f8948;
  --accent-text:#1a7a3f;
  --ease-out:cubic-bezier(.23,1,.32,1);
  --r:12px;
}
html[data-scheme=dark]{--fill:rgba(118,118,128,.24);--thumb:#5a5a5e;--press:rgba(255,255,255,.08);--accent-text:#4cc47c;--bg:var(--tg-theme-secondary-bg-color,#000);--card:var(--tg-theme-section-bg-color,#1c1c1e);--text:var(--tg-theme-text-color,#fff)}
*{box-sizing:border-box;-webkit-tap-highlight-color:transparent}
html{background:var(--bg)}
body{margin:0;background:var(--bg);color:var(--text);font:17px/1.35 -apple-system,BlinkMacSystemFont,"SF Pro Text",system-ui,Roboto,"Segoe UI",sans-serif;
  -webkit-font-smoothing:antialiased;overscroll-behavior:none;caret-color:var(--accent);padding:0 0 calc(32px + env(safe-area-inset-bottom))}
::selection{background:rgba(31,137,72,.22)}
button,select,input{font:inherit;color:inherit}
button{cursor:pointer}
:focus{outline:none}
:focus-visible{outline:2px solid var(--accent);outline-offset:2px;border-radius:8px}
.num{font-variant-numeric:tabular-nums}
svg.i{width:20px;height:20px;flex:none;fill:none;stroke:currentColor;stroke-width:2;stroke-linecap:round;stroke-linejoin:round}

.top{padding:22px 20px 6px;display:flex;gap:12px;align-items:flex-start;max-width:560px;margin:0 auto}
.top .mark{flex:none;width:32px;height:32px;margin-top:2px}
.top h1{margin:0;font-size:22px;line-height:1.2;font-weight:700;letter-spacing:-.015em}
.top p{margin:3px 0 0;font-size:15px;color:var(--hint);text-wrap:pretty}
.top p b{color:var(--text);font-weight:600}

main{padding:0 16px;max-width:560px;margin:0 auto}
.sect{margin-top:26px}
.head{display:flex;justify-content:space-between;align-items:baseline;padding:0 4px 7px;font-size:14px;color:var(--hint)}
.head h2{margin:0;font:inherit;font-weight:600;color:var(--text)}
.group{background:var(--card);border-radius:var(--r);overflow:hidden}
.foot{padding:7px 4px 0;font-size:13px;line-height:1.4;color:var(--hint);text-wrap:pretty}
.foot b{font-weight:600;color:var(--text)}

.row{position:relative;display:flex;align-items:center;gap:12px;min-height:52px;padding:6px 12px 6px 16px;width:100%;border:0;background:none;text-align:left}
.row+.row:before,.row+.panel:before,.panel+.row:before,.seg+.row:before,.panel>.row+.row:before,.panel>.chips+.row:before{content:"";position:absolute;top:0;left:16px;right:0;border-top:.5px solid var(--line)}
.row.indent+.row:before,.panel>.row.indent+.row:before{left:60px}
button.row{transition:background-color .15s ease}
button.row:active{background:var(--press);transition:none}
button.row:disabled{cursor:default}
button.row:disabled:active{background:none}
.row .body{flex:1;min-width:0}
.row .t{display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.row .s{display:block;font-size:13px;color:var(--hint);margin-top:1px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.row .v{color:var(--hint);white-space:nowrap}
.row .chev{color:var(--hint);opacity:.6;width:18px;height:18px}
.row.action{color:var(--accent-text)}
.crest{width:32px;height:32px;object-fit:contain;flex:none}
.ib{flex:none;width:40px;height:44px;border:0;background:none;color:var(--hint);display:grid;place-items:center;border-radius:10px;transition:transform .16s var(--ease-out),opacity .15s}
.ib:active{transform:scale(.9);background:var(--press)}
.ib:disabled{opacity:.25;pointer-events:none}
.ctrls{display:flex;margin-right:-8px}
.lead{color:var(--accent-text)!important}
.check{color:var(--accent-text)}
.add{width:28px;height:28px;border-radius:50%;background:var(--accent);color:#fff;display:grid;place-items:center;flex:none}
.add svg.i{width:16px;height:16px;stroke-width:2.6}
.row.action .add{margin:0 2px}

.field{gap:10px;padding-right:8px}
.field svg.i{color:var(--hint)}
.field input{flex:1;min-width:0;border:0;background:none;padding:8px 0;outline:none;-webkit-appearance:none;appearance:none}
.field input::placeholder{color:var(--hint)}
.field input::-webkit-search-cancel-button{display:none}
.txt{border:0;background:none;color:var(--accent-text);padding:10px 8px;border-radius:8px;font-size:16px;font-weight:600}
.txt:active{opacity:.6}

.chips{display:flex;flex-wrap:wrap;gap:8px;padding:0 16px 14px}
.chip{border:0;background:var(--fill);border-radius:99px;padding:5px 12px 5px 5px;font-size:15px;display:inline-flex;align-items:center;gap:7px;transition:transform .16s var(--ease-out)}
.chip:active{transform:scale(.96)}
.chip img{width:24px;height:24px;object-fit:contain}
.label{position:relative;padding:12px 16px 8px;font-size:13px;color:var(--hint)}
.label:before{content:"";position:absolute;top:0;left:16px;right:0;border-top:.5px solid var(--line)}

.seg{position:relative;display:grid;grid-template-columns:repeat(4,1fr);background:var(--fill);border-radius:9px;padding:2px;margin:12px 16px}
.seg .thumb{position:absolute;top:2px;bottom:2px;left:2px;width:calc((100% - 4px)/4);border-radius:7px;background:var(--thumb);box-shadow:0 2px 6px rgba(0,0,0,.10),0 1px 1px rgba(0,0,0,.06)}
.seg button{position:relative;border:0;background:none;padding:7px 0;font-size:15px;font-weight:500;border-radius:7px;line-height:1.2;transition:transform .16s var(--ease-out)}
.seg button:active{transform:scale(.95)}
.seg button small{display:block;font-size:11px;font-weight:400;color:var(--hint);margin-top:1px}
.pick select{position:absolute;inset:0;opacity:0;width:100%;-webkit-appearance:none;appearance:none;cursor:pointer}
.pick:has(select:active){background:var(--press)}
.pick:has(select:focus-visible){outline:2px solid var(--accent);outline-offset:-2px}

.panel{position:relative;overflow:hidden}
.empty{position:relative;padding:15px 16px;color:var(--hint);font-size:15px}
.empty:before{content:"";position:absolute;top:0;left:16px;right:0;border-top:.5px solid var(--line)}

.hero-join{padding:64px 24px 0;text-align:center}
.hero-join .mark{width:56px;height:56px}
.hero-join h1{margin:16px 0 6px;font-size:26px;letter-spacing:-.02em}
.hero-join p{margin:0 auto;max-width:30ch;color:var(--hint);font-size:16px;text-wrap:balance}
.cta{display:block;width:100%;max-width:340px;margin:28px auto 0;border:0;border-radius:12px;padding:15px;font-weight:600;background:var(--accent);color:#fff;transition:transform .16s var(--ease-out)}
.cta:active{transform:scale(.97)}

.toast{position:fixed;left:50%;bottom:calc(20px + env(safe-area-inset-bottom));transform:translateX(-50%);max-width:calc(100% - 32px);background:rgba(28,28,30,.94);color:#fff;
  border-radius:99px;padding:10px 16px;font-size:15px;box-shadow:0 6px 24px rgba(0,0,0,.18);pointer-events:none;z-index:9;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;opacity:0}
.skel{margin:26px 16px 0;height:220px;border-radius:var(--r);background:var(--card);opacity:.6}
[hidden]{display:none!important}
</style></head>
<body>
<header class="top" id="top" hidden></header>
<main id="app"><div class="skel"></div></main>
<div class="toast" id="toast" role="status" aria-live="polite"></div>
<script src="/app/motion.js"></script>
<script src="/app/app.js"></script>
</body></html>`;

export const APP_JS = String.raw`(function () {
  "use strict";
  var tg = window.Telegram && window.Telegram.WebApp;
  var M = window.Motion || null;
  var app = document.getElementById("app"), top = document.getElementById("top");
  var reduce = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  var state = null, searchTimer = null, searchSeq = 0, adding = false, zonesOpen = false, query = "", lastResults = null;
  var thumbAt = null, unfolding = false;

  if (tg) {
    tg.ready();
    tg.expand();
    if (tg.colorScheme === "dark") document.documentElement.setAttribute("data-scheme", "dark");
    try { tg.setHeaderColor("secondary_bg_color"); tg.setBackgroundColor("secondary_bg_color"); } catch (e) {}
    try { if (tg.disableVerticalSwipes) tg.disableVerticalSwipes(); } catch (e) {}
  }
  function haptic(kind) { try { tg.HapticFeedback.notificationOccurred(kind); } catch (e) {} }
  function tap() { try { tg.HapticFeedback.selectionChanged(); } catch (e) {} }

  // ---------------------------------------------------------------- motion --

  var EASE = [0.23, 1, 0.32, 1];
  function springy(stiffness, damping) { return { type: M && M.spring, stiffness: stiffness, damping: damping }; }
  function anim(node, keyframes, opts) {
    if (!M || !node) return null;
    if (reduce) {
      if (!keyframes.opacity) return null;
      keyframes = { opacity: keyframes.opacity };
      opts = { duration: 0.15 };
    }
    try { return M.animate(node, keyframes, opts || springy(520, 42)); } catch (e) { return null; }
  }
  function positions() {
    var m = {};
    Array.prototype.forEach.call(app.querySelectorAll("[data-key]"), function (n) { m[n.getAttribute("data-key")] = n.getBoundingClientRect().top; });
    return m;
  }

  // ------------------------------------------------------------------- dom --

  function el(tag, attrs, kids) {
    var n = document.createElement(tag);
    Object.keys(attrs || {}).forEach(function (k) {
      if (k === "on") Object.keys(attrs.on).forEach(function (ev) { n.addEventListener(ev, attrs.on[ev]); });
      else if (k === "text") n.textContent = attrs.text;
      else if (k === "class") n.className = attrs[k];
      else if (attrs[k] === true) n.setAttribute(k, "");
      else if (attrs[k] !== false && attrs[k] != null) n.setAttribute(k, attrs[k]);
    });
    (kids || []).forEach(function (c) { if (c != null) n.appendChild(typeof c === "string" ? document.createTextNode(c) : c); });
    return n;
  }
  var SVG = "http://www.w3.org/2000/svg";
  var PATHS = {
    up: "M6 15l6-6 6 6", down: "M6 9l6 6 6-6", x: "M17 7L7 17M7 7l10 10", plus: "M12 5v14M5 12h14",
    check: "M20 6L9 17l-5-5", right: "M9 6l6 6-6 6", updown: "M8 9l4-4 4 4M8 15l4 4 4-4",
    search: "M11 4a7 7 0 1 0 0 14a7 7 0 1 0 0-14M20 20l-4-4", locate: "M12 3v3M12 18v3M3 12h3M18 12h3M12 8a4 4 0 1 0 0 8a4 4 0 1 0 0-8",
  };
  function svg(name, attrs) {
    var n = document.createElementNS(SVG, name);
    Object.keys(attrs).forEach(function (k) { n.setAttribute(k, attrs[k]); });
    return n;
  }
  function icon(name, cls) {
    var s = svg("svg", { viewBox: "0 0 24 24", class: "i" + (cls ? " " + cls : ""), "aria-hidden": "true" });
    s.appendChild(svg("path", { d: PATHS[name] }));
    return s;
  }
  function mark(cls) {
    var s = svg("svg", { viewBox: "0 0 40 40", class: cls, "aria-hidden": "true" });
    s.appendChild(svg("circle", { cx: 20, cy: 20, r: 20, fill: "#1f8948" }));
    s.appendChild(svg("circle", { cx: 20, cy: 20, r: 12.5, fill: "#fff" }));
    s.appendChild(svg("polygon", { points: "20,15.2 24.6,18.5 22.8,23.9 17.2,23.9 15.4,18.5", fill: "#11170e" }));
    var g = svg("g", { stroke: "#11170e", "stroke-width": 1.8 });
    [[20, 15.2, 20, 7.5], [24.6, 18.5, 31.9, 16.1], [22.8, 23.9, 27.3, 30.1], [17.2, 23.9, 12.7, 30.1], [15.4, 18.5, 8.1, 16.1]].forEach(function (l) {
      g.appendChild(svg("line", { x1: l[0], y1: l[1], x2: l[2], y2: l[3] }));
    });
    s.appendChild(g);
    return s;
  }
  function crest(src, cls) {
    var i = el("img", { src: src, alt: "", class: cls == null ? "crest" : cls, loading: "lazy", decoding: "async" });
    i.onerror = function () { i.style.visibility = "hidden"; };
    return i;
  }
  function city(tz) { return String(tz).split("/").pop().replace(/_/g, " "); }

  var toastTimer;
  function toast(msg) {
    var t = document.getElementById("toast");
    t.textContent = msg;
    clearTimeout(toastTimer);
    if (!anim(t, { opacity: [0, 1], transform: ["translate(-50%, 14px) scale(.97)", "translate(-50%, 0px) scale(1)"] }, springy(420, 32))) t.style.opacity = "1";
    toastTimer = setTimeout(function () {
      if (!anim(t, { opacity: [1, 0] }, { duration: 0.18, ease: EASE })) t.style.opacity = "0";
    }, 2400);
  }

  function api(action, body) {
    return fetch("/app/api/" + action, {
      method: "POST",
      headers: { "content-type": "application/json", "x-init-data": tg ? tg.initData : "" },
      body: JSON.stringify(body || {}),
    }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (j) {
        if (!r.ok) throw new Error(j.error || ("Something went wrong (" + r.status + ")"));
        return j;
      });
    });
  }
  function change(action, body, okMsg) {
    return api(action, body).then(function (s) { state = s; render(); if (okMsg) toast(okMsg); haptic("success"); })
      .catch(function (e) { toast(e.message); haptic("error"); return reload(); });
  }
  function reload() { return api("state").then(function (s) { state = s; render(); }).catch(function () {}); }

  // ----------------------------------------------------------------- views --

  function summary() {
    var s = state, names = s.teams.map(function (t) { return t.name; }), who;
    if (!names.length) return ["Pick a team and its matches will be waiting here each morning."];
    if (names.length === 1) who = names[0];
    else if (names.length === 2) who = names[0] + " and " + names[1];
    else who = names[0] + ", " + names[1] + " and " + (names.length - 2) + " more";
    return ["Reports on ", el("b", { text: who }), " by ", el("b", { class: "num", text: s.window.end }), ", " + city(s.tz) + " time."];
  }

  function section(title, aside, kids, foot) {
    return el("section", { class: "sect" }, [
      el("div", { class: "head" }, [el("h2", { text: title }), aside ? el("span", { class: "num", text: aside }) : null]),
      el("div", { class: "group" }, kids),
      foot ? el("div", { class: "foot" }, foot) : null,
    ]);
  }

  function teamsSection() {
    var s = state, kids = [];
    s.teams.forEach(function (t, i) {
      var lead = i === 0 && s.teams.length > 1;
      kids.push(el("div", { class: "row indent", "data-key": "team-" + t.id }, [
        crest(t.crest),
        el("div", { class: "body" }, [el("span", { class: "t", text: t.name }), lead ? el("span", { class: "s lead", text: "Leads your digest" }) : null]),
        el("div", { class: "ctrls" }, [
          el("button", { class: "ib", "aria-label": "Move " + t.name + " up", disabled: i === 0, on: { click: function () { move(i, -1); } } }, [icon("up")]),
          el("button", { class: "ib", "aria-label": "Move " + t.name + " down", disabled: i === s.teams.length - 1, on: { click: function () { move(i, 1); } } }, [icon("down")]),
          el("button", { class: "ib", "aria-label": "Stop following " + t.name, on: { click: function (e) { unfollow(t, e.currentTarget); } } }, [icon("x")]),
        ]),
      ]));
    });
    var full = s.maxTeams && s.teams.length >= s.maxTeams;
    if (adding && !full) kids = kids.concat(searchRows());
    else if (!full) {
      kids.push(el("button", { class: "row action", "data-key": "add", on: { click: function () { tap(); adding = true; render(); focusSearch(); } } },
        [el("span", { class: "add" }, [icon("plus")]), el("span", { class: "body t", text: "Add a team" })]));
    }
    var foot = full ? ["That’s the most you can follow. Remove one to add another."]
      : s.teams.length > 1 ? ["The first team leads your morning digest and tables. Use the arrows to change the order."] : null;
    return section("Teams", s.maxTeams ? s.teams.length + " of " + s.maxTeams : null, kids, foot);
  }

  function searchRows() {
    var mine = {}, rows = [];
    state.teams.forEach(function (t) { mine[t.id] = 1; });
    var input = el("input", { type: "search", id: "q", placeholder: "Search any team", autocomplete: "off", autocapitalize: "words", enterkeyhint: "search", value: query, "aria-label": "Search for a team" });
    var results = el("div", { class: "panel", id: "results" });
    rows.push(el("div", { class: "row field", "data-key": "search" }, [icon("search"), input,
      el("button", { class: "txt", text: "Done", on: { click: function () { adding = false; query = ""; lastResults = null; render(); } } })]));
    function popular() {
      var left = state.popular.filter(function (p) { return !mine[p.id]; });
      if (!left.length) return;
      results.appendChild(el("div", { class: "label", text: "Popular" }));
      results.appendChild(el("div", { class: "chips" }, left.map(function (p) {
        return el("button", { class: "chip", on: { click: function () { follow(p); } } }, [crest(p.crest, ""), p.label]);
      })));
    }
    function show(list, q) {
      results.textContent = "";
      if (!list.length) { results.appendChild(el("div", { class: "empty", text: "No team called “" + q + "”." })); return; }
      list.forEach(function (t) {
        var have = !!mine[t.id];
        results.appendChild(el("button", { class: "row indent", disabled: have, on: { click: function () { follow(t); } } }, [
          crest(t.crest),
          el("div", { class: "body" }, [el("span", { class: "t", text: t.name }), el("span", { class: "s", text: have ? "Following" : t.leagueName })]),
          have ? icon("check", "check") : el("span", { class: "add" }, [icon("plus")]),
        ]));
      });
    }
    if (lastResults && query.length >= 2) show(lastResults, query); else popular();
    input.addEventListener("input", function () {
      var q = input.value.trim();
      query = q;
      clearTimeout(searchTimer);
      if (q.length < 2) { lastResults = null; results.textContent = ""; popular(); return; }
      searchTimer = setTimeout(function () {
        var seq = ++searchSeq;
        results.textContent = "";
        results.appendChild(el("div", { class: "empty", text: "Searching…" }));
        api("search", { q: q }).then(function (r) {
          if (seq !== searchSeq) return;
          lastResults = r.teams;
          show(r.teams, q);
          Array.prototype.forEach.call(results.children, function (n, i) {
            anim(n, { opacity: [0, 1], transform: ["translateY(6px)", "translateY(0px)"] }, { duration: 0.22, delay: i * 0.035, ease: EASE });
          });
        }).catch(function (e) { if (seq === searchSeq) { results.textContent = ""; toast(e.message); } });
      }, 280);
    });
    rows.push(results);
    return rows;
  }
  function focusSearch() { var q = document.getElementById("q"); if (q) q.focus(); }

  function deliverySection() {
    var s = state, kids = [], device = null;
    try { device = Intl.DateTimeFormat().resolvedOptions().timeZone; } catch (e) {}

    // the four common windows; the thumb springs between them
    var cur = s.window.start + "-" + s.window.end, at = -1;
    var seg = el("div", { class: "seg", role: "radiogroup", "aria-label": "Morning window", "data-key": "seg" }, [el("span", { class: "thumb", "aria-hidden": "true" })]);
    s.windows.forEach(function (w, i) {
      var key = w.start + "-" + w.end;
      if (key === cur) at = i;
      seg.appendChild(el("button", { role: "radio", "aria-checked": key === cur ? "true" : "false", "aria-label": w.start + " to " + w.end, on: { click: function () { pickWindow(w); } } },
        [el("span", { class: "num", text: w.start.slice(0, 2) + "–" + w.end.slice(0, 2) }), el("small", { text: key === "01:00-08:00" ? "default" : "\u00a0" })]));
    });
    seg.setAttribute("data-at", String(at));
    kids.push(seg);
    kids.push(pickRow("Kickoffs from", s.window.start, 0, function (v) { saveWindow(v, s.window.end); }));
    kids.push(pickRow("Report ready by", s.window.end, 60, function (v) { saveWindow(s.window.start, v); }));

    kids.push(el("button", { class: "row", "data-key": "tz", "aria-expanded": zonesOpen ? "true" : "false", on: { click: function () { tap(); zonesOpen = !zonesOpen; unfolding = zonesOpen; render(); } } }, [
      el("span", { class: "body t", text: "Time zone" }),
      el("span", { class: "v num", text: city(s.tz) + " · " + s.localTime }),
      icon(zonesOpen ? "down" : "right", "chev"),
    ]));
    if (zonesOpen) {
      var panel = el("div", { class: "panel", id: "zones" });
      if (device && device !== s.tz) {
        panel.appendChild(el("button", { class: "row action", on: { click: function () { setZone({ tz: device }, "Time zone: " + city(device)); } } },
          [icon("locate"), el("span", { class: "body t", text: "Use this phone’s zone (" + city(device) + ")" })]));
      }
      s.zones.forEach(function (z) {
        var on = z.tz === s.tz;
        panel.appendChild(el("button", { class: "row", role: "radio", "aria-checked": on ? "true" : "false", on: { click: function () { setZone({ tz: z.tz }, "Time zone: " + z.city); } } }, [
          el("span", { class: "body t", text: z.city }), el("span", { class: "v num", text: z.localTime }),
          on ? icon("check", "check") : el("span", { style: "width:20px;flex:none" }),
        ]));
      });
      var other = el("input", { type: "search", placeholder: "Another city, e.g. Tokyo", enterkeyhint: "done", "aria-label": "Another city" });
      other.addEventListener("keydown", function (e) {
        if (e.key === "Enter" && other.value.trim()) { other.blur(); setZone({ q: other.value.trim() }, "Time zone updated"); }
      });
      panel.appendChild(el("div", { class: "row field" }, [icon("search"), other]));
      kids.push(panel);
    }
    var lead = s.teams.length ? s.teams[0].name : "your team";
    var foot = ["If ", el("b", { text: lead }), " kicks off between ", el("b", { class: "num", text: s.window.start }), " and ",
      el("b", { class: "num", text: s.window.end }), " your time, the card, ratings and highlights are here by ", el("b", { class: "num", text: s.window.end }), "."];
    return section("Morning report", null, kids, foot);
  }

  function pickRow(label, value, minMinutes, onPick) {
    var sel = el("select", { "aria-label": label }), seen = false;
    for (var h = 0; h < 24; h++) {
      var v = (h < 10 ? "0" : "") + h + ":00";
      if (h * 60 < minMinutes) continue;
      if (v === value) seen = true;
      sel.appendChild(el("option", { value: v, selected: v === value, text: v }));
    }
    if (!seen) sel.insertBefore(el("option", { value: value, selected: true, text: value }), sel.firstChild);
    sel.addEventListener("change", function () { onPick(sel.value); });
    return el("label", { class: "row pick" }, [el("span", { class: "body t", text: label }), el("span", { class: "v num", text: value }), icon("updown", "chev"), sel]);
  }

  function ownerSection() {
    return section("Owner", null, [el("button", { class: "row", on: { click: openAdmin } }, [
      el("div", { class: "body" }, [el("span", { class: "t", text: "Admin dashboard" }), el("span", { class: "s", text: "Users, sign-up, failed messages, queue, quotas" })]),
      icon("right", "chev"),
    ])]);
  }
  function openAdmin() {
    // signed in by this Telegram session: a form post, so the page opens here with its cookie
    var f = el("form", { method: "post", action: "/admin/tg" }, [el("input", { type: "hidden", name: "init_data", value: tg ? tg.initData : "" })]);
    document.body.appendChild(f);
    f.submit();
  }

  function notice(title, text, button) {
    top.hidden = true;
    var view = el("div", { class: "hero-join" }, [mark("mark"), el("h1", { text: title }), el("p", { text: text })]);
    if (button) view.appendChild(button);
    app.replaceChildren(view);
  }
  function joinView() {
    var s = state;
    var copy = {
      none: s.mode === "closed" ? ["Closed for now", "FutMorning isn’t taking new people right now."] : ["FutMorning", "Match reports for your teams, waiting in this chat when you wake up."],
      pending: ["Almost there", "You’ve asked to join. You’ll get a message in the chat once you’re approved."],
      declined: ["Not available", "Sorry, this bot isn’t open to new users."],
    }[s.status] || ["FutMorning", ""];
    var button = s.status === "none" && s.mode !== "closed"
      ? el("button", { class: "cta", text: s.mode === "open" ? "Join FutMorning" : "Ask to join", on: { click: function () { change("join", {}, null); } } }) : null;
    notice(copy[0], copy[1], button);
  }

  function render() {
    var s = state;
    if (s.status !== "active") {
      joinView();
      if (tg) tg.MainButton.hide();
      return;
    }
    var before = positions(), focused = document.activeElement && document.activeElement.id;
    top.hidden = false;
    top.replaceChildren(mark("mark"), el("div", {}, [el("h1", { text: "FutMorning" }), el("p", {}, summary())]));
    var frag = document.createDocumentFragment();
    frag.appendChild(teamsSection());
    frag.appendChild(deliverySection());
    if (s.owner) frag.appendChild(ownerSection());
    app.replaceChildren(frag); // one swap, so the scroll position holds
    if (focused) { var f = document.getElementById(focused); if (f) f.focus(); }
    settle(before);
    if (tg) {
      tg.MainButton.setParams({ text: s.teams.length ? "Done" : "Pick a team first", color: "#1f8948", text_color: "#ffffff", is_active: s.teams.length > 0, is_visible: true });
    }
  }

  // what moved since the last render slides from where it was; what's new fades in
  function settle(before) {
    var first = !Object.keys(before).length;
    if (!first) {
      Array.prototype.forEach.call(app.querySelectorAll("[data-key]"), function (n) {
        var k = n.getAttribute("data-key"), was = before[k];
        if (was == null) { anim(n, { opacity: [0, 1] }, { duration: 0.2, ease: EASE }); return; }
        var dy = was - n.getBoundingClientRect().top;
        if (Math.abs(dy) > 1 && /^team-/.test(k)) anim(n, { transform: ["translateY(" + dy + "px)", "translateY(0px)"] });
      });
    }
    var seg = app.querySelector(".seg"), thumb = seg && seg.querySelector(".thumb"), at = seg ? Number(seg.getAttribute("data-at")) : -1;
    if (thumb) {
      thumb.style.visibility = at < 0 ? "hidden" : "visible";
      var to = "translateX(" + (Math.max(at, 0) * 100) + "%)";
      thumb.style.transform = to;
      if (thumbAt != null && thumbAt >= 0 && at >= 0 && thumbAt !== at) anim(thumb, { transform: ["translateX(" + (thumbAt * 100) + "%)", to] }, springy(600, 44));
      thumbAt = at;
    }
    var zones = document.getElementById("zones");
    if (zones && unfolding) {
      var h = zones.scrollHeight;
      var a = anim(zones, { height: ["0px", h + "px"], opacity: [0, 1] }, { duration: 0.28, ease: EASE });
      if (a && a.finished) a.finished.then(function () { zones.style.height = ""; }, function () {});
    }
    unfolding = false;
  }

  // --------------------------------------------------------------- actions --

  function follow(t) {
    tap();
    query = "";
    lastResults = null;
    change("follow", { id: t.id, name: t.name, leagueName: t.leagueName || "" }, "Following " + t.name);
  }
  function unfollow(t, btn) {
    var row = btn && btn.closest(".row");
    var go = function () {
      var send = function () { change("unfollow", { id: t.id }, "Stopped following " + t.name); };
      if (!row) return send();
      row.removeAttribute("data-key");
      row.style.overflow = "hidden";
      var collapse = anim(row, { opacity: [1, 0], height: [row.offsetHeight + "px", "0px"], minHeight: ["0px", "0px"], paddingTop: ["6px", "0px"], paddingBottom: ["6px", "0px"] },
        { duration: 0.22, ease: EASE });
      if (collapse && collapse.finished) collapse.finished.then(send, send); else send();
    };
    if (tg && tg.showConfirm) tg.showConfirm("Stop following " + t.name + "?", function (ok) { if (ok) go(); });
    else if (window.confirm("Stop following " + t.name + "?")) go();
  }
  function move(i, d) {
    tap();
    var teams = state.teams.slice(), j = i + d, x = teams[i];
    teams[i] = teams[j];
    teams[j] = x;
    state.teams = teams; // move now, confirm after
    render();
    change("order", { ids: teams.map(function (t) { return t.id; }) }, null);
  }
  function pickWindow(w) {
    if (w.start === state.window.start && w.end === state.window.end) return;
    tap();
    state.window = { start: w.start, end: w.end };
    render();
    change("window", w, null);
  }
  function toMin(t) { return Number(t.slice(0, 2)) * 60 + Number(t.slice(3)); }
  function saveWindow(start, end) {
    if (toMin(end) - toMin(start) < 60) { toast("Make it at least an hour, within one day"); haptic("error"); render(); return; }
    state.window = { start: start, end: end };
    render();
    change("window", { start: start, end: end }, null);
  }
  function setZone(body, msg) {
    tap();
    zonesOpen = false;
    change("tz", body, msg);
  }

  if (tg) {
    tg.MainButton.onClick(function () {
      tg.MainButton.showProgress();
      api("done", {}).then(function () { haptic("success"); tg.close(); })
        .catch(function (e) { tg.MainButton.hideProgress(); toast(e.message); });
    });
  }

  if (!tg || !tg.initData) {
    notice("Open in Telegram", "This page works inside the FutMorning bot: open the bot and tap Settings.");
    return;
  }
  api("state").then(function (s) { state = s; adding = s.status === "active" && !s.teams.length; render(); })
    .catch(function (e) { notice("Couldn’t load", e.message); });
})();
`;
