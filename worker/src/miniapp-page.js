// The Mini App's page (/app) and script (/app/app.js). Plain HTML, CSS and JS, no build
// step. Colours follow Telegram's theme (light or dark) with FutMorning's green and sun
// yellow as accents. (No backticks in the client code: it lives in a String.raw template.)

export const APP_CSP = "default-src 'none'; script-src 'self' https://telegram.org; style-src 'unsafe-inline'; " +
  "img-src https://images.fotmob.com data:; connect-src 'self'; form-action 'self'; base-uri 'none'";

export const APP_HTML = String.raw`<!doctype html>
<html lang="en"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>FutMorning</title>
<script src="https://telegram.org/js/telegram-web-app.js"></script>
<style>
:root{--bg:var(--tg-theme-secondary-bg-color,#f3f0e8);--card:var(--tg-theme-section-bg-color,var(--tg-theme-bg-color,#fffdf8));
--text:var(--tg-theme-text-color,#11170e);--hint:var(--tg-theme-hint-color,#6c7266);--line:var(--tg-theme-section-separator-color,rgba(120,120,110,.18));
--accent:#1f8948;--accent2:#30a25c;--sun:#f7c625;--danger:var(--tg-theme-destructive-text-color,#c8402c);--chip:rgba(120,120,110,.12)}
*{box-sizing:border-box;-webkit-tap-highlight-color:transparent}
body{margin:0;background:var(--bg);color:var(--text);font:16px/1.4 -apple-system,BlinkMacSystemFont,"SF Pro Text",Inter,Roboto,"Segoe UI",sans-serif;padding-bottom:calc(24px + env(safe-area-inset-bottom))}
.hero{background:repeating-linear-gradient(90deg,#1f8948 0 44px,#30a25c 44px 88px);color:#fff;padding:20px 18px 18px;display:flex;align-items:center;gap:12px;position:relative;overflow:hidden}
.hero:after{content:"";position:absolute;right:-30px;top:-38px;width:120px;height:120px;border-radius:50%;background:#f7c625;box-shadow:0 0 0 10px rgba(247,198,37,.35);opacity:.95}
.hero h1{margin:0;font-size:22px;font-weight:800;letter-spacing:-.02em}.hero p{margin:2px 0 0;font-size:13px;opacity:.9}.hero svg{flex:none;position:relative;z-index:1}.hero div{position:relative;z-index:1}
main{padding:12px}
.card{background:var(--card);border-radius:14px;padding:14px 14px 12px;margin-bottom:12px}
.card h2{margin:0 0 2px;font-size:13px;font-weight:600;text-transform:uppercase;letter-spacing:.04em;color:var(--hint)}
.card .sub{font-size:13px;color:var(--hint);margin:0 0 10px}
.team{display:flex;align-items:center;gap:10px;padding:9px 0;border-top:1px solid var(--line)}.team:first-of-type{border-top:0}
.team img,.res img{width:28px;height:28px;object-fit:contain;flex:none}
.team .n{flex:1;font-weight:600;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.team .lead{font-size:11px;color:var(--accent);font-weight:700;margin-left:6px}
.ib{border:0;background:var(--chip);color:var(--text);width:34px;height:34px;border-radius:10px;font-size:16px;display:grid;place-items:center;cursor:pointer}
.ib:disabled{opacity:.3}.ib.x{color:var(--danger)}
input[type=search],select{width:100%;font:inherit;color:var(--text);background:var(--chip);border:0;border-radius:10px;padding:10px 12px;outline:none;-webkit-appearance:none;appearance:none}
input[type=search]:focus{box-shadow:0 0 0 2px var(--accent)}
.chips{display:flex;flex-wrap:wrap;gap:6px;margin-top:10px}
.chip{border:0;background:var(--chip);color:var(--text);border-radius:99px;padding:7px 12px;font:inherit;font-size:14px;cursor:pointer;display:inline-flex;align-items:center;gap:6px}
.chip img{width:18px;height:18px;object-fit:contain}.chip.on{background:var(--accent);color:#fff}.chip small{opacity:.7}
.res{display:flex;align-items:center;gap:10px;width:100%;text-align:left;border:0;background:none;color:var(--text);font:inherit;padding:9px 2px;border-top:1px solid var(--line);cursor:pointer}
.res:first-child{border-top:0}.res .n{font-weight:600}.res .l{font-size:13px;color:var(--hint)}.res .plus{margin-left:auto;color:var(--accent);font-weight:700;font-size:20px}
.row{display:flex;gap:8px;align-items:center}.row>*{flex:1}
.big{font-size:20px;font-weight:700;letter-spacing:-.01em}.muted{color:var(--hint);font-size:13px}
.btn{display:block;width:100%;border:0;border-radius:12px;padding:12px;font:inherit;font-weight:600;cursor:pointer;background:var(--chip);color:var(--text);margin-top:10px}
.btn.primary{background:var(--accent);color:#fff}
.preview{margin-top:10px;padding:10px 12px;border-radius:10px;background:rgba(247,198,37,.16);font-size:14px}
.preview b{color:var(--text)}
.empty{color:var(--hint);font-size:14px;padding:6px 0}
.toast{position:fixed;left:12px;right:12px;bottom:calc(16px + env(safe-area-inset-bottom));background:#11170e;color:#fff;border-radius:12px;padding:11px 14px;font-size:14px;opacity:0;transform:translateY(10px);transition:.2s;pointer-events:none;z-index:9}
.toast.show{opacity:1;transform:none}
.spin{width:22px;height:22px;border:3px solid var(--chip);border-top-color:var(--accent);border-radius:50%;animation:s 0.8s linear infinite;margin:40px auto}@keyframes s{to{transform:rotate(360deg)}}
[hidden]{display:none!important}
</style></head>
<body>
<div class="hero">
<svg viewBox="0 0 40 40" width="38" height="38" aria-hidden="true"><circle cx="20" cy="20" r="18" fill="#fff" stroke="#11170e" stroke-width="3.4"/><polygon points="20,13.5 26.2,18 23.8,25.3 16.2,25.3 13.8,18" fill="#11170e"/><g stroke="#11170e" stroke-width="2.4"><line x1="20" y1="13.5" x2="20" y2="3.5"/><line x1="26.2" y1="18" x2="35.6" y2="15"/><line x1="23.8" y1="25.3" x2="29.7" y2="33.4"/><line x1="16.2" y1="25.3" x2="10.3" y2="33.4"/><line x1="13.8" y1="18" x2="4.4" y2="15"/></g></svg>
<div><h1>FutMorning</h1><p>Your football, delivered by breakfast.</p></div>
</div>
<main id="app"><div class="spin"></div></main>
<div class="toast" id="toast"></div>
<script src="/app/app.js"></script>
</body></html>`;

export const APP_JS = String.raw`(function () {
  "use strict";
  var tg = window.Telegram && window.Telegram.WebApp;
  var app = document.getElementById("app");
  var state = null, searchTimer = null, searchSeq = 0, adding = false;

  if (tg) {
    tg.ready();
    tg.expand();
    try { tg.setHeaderColor("#1f8948"); tg.setBackgroundColor(tg.themeParams.secondary_bg_color || "#f3f0e8"); } catch (e) {}
  }
  function haptic(kind) { try { tg.HapticFeedback.notificationOccurred(kind); } catch (e) {} }
  function tap() { try { tg.HapticFeedback.selectionChanged(); } catch (e) {} }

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
  function img(src) {
    var i = el("img", { src: src, alt: "", loading: "lazy" });
    i.onerror = function () { i.style.visibility = "hidden"; };
    return i;
  }

  var toastTimer;
  function toast(msg) {
    var t = document.getElementById("toast");
    t.textContent = msg;
    t.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.classList.remove("show"); }, 2600);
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
      .catch(function (e) { toast(e.message); haptic("error"); });
  }

  // ------------------------------------------------------------------ views --

  function joinView() {
    var s = state, card = el("div", { class: "card" });
    var msg = {
      none: s.mode === "closed" ? "FutMorning isn't taking new people right now." : "Match reports for your teams, waiting in this chat when you wake up.",
      pending: "You've asked to join. You'll get a message in the chat once you're approved.",
      declined: "Sorry, this bot isn't open to new users.",
    }[s.status] || "";
    card.appendChild(el("div", { class: "big", text: s.status === "pending" ? "Almost there" : "Welcome" }));
    card.appendChild(el("p", { class: "muted", text: msg }));
    if (s.status === "none" && s.mode !== "closed") {
      card.appendChild(el("button", { class: "btn primary", text: s.mode === "open" ? "Join FutMorning" : "Ask to join", on: { click: function () {
        change("join", {}, null);
      } } }));
    }
    return card;
  }

  function teamsCard() {
    var s = state, card = el("div", { class: "card" });
    var count = s.maxTeams ? (s.teams.length + " of " + s.maxTeams) : String(s.teams.length);
    card.appendChild(el("h2", { text: "Your teams · " + count }));
    card.appendChild(el("p", { class: "sub", text: "The first one leads your morning digest and tables." }));
    if (!s.teams.length) card.appendChild(el("div", { class: "empty", text: "No teams yet: add one below." }));
    s.teams.forEach(function (t, i) {
      card.appendChild(el("div", { class: "team" }, [
        img(t.crest),
        el("div", { class: "n" }, [t.name, i === 0 && s.teams.length > 1 ? el("span", { class: "lead", text: "LEADS" }) : null]),
        el("button", { class: "ib", "aria-label": "Move up", disabled: i === 0, text: "↑", on: { click: function () { move(i, -1); } } }),
        el("button", { class: "ib", "aria-label": "Move down", disabled: i === s.teams.length - 1, text: "↓", on: { click: function () { move(i, 1); } } }),
        el("button", { class: "ib x", "aria-label": "Stop following", text: "×", on: { click: function () { unfollow(t); } } }),
      ]));
    });
    var full = s.maxTeams && s.teams.length >= s.maxTeams;
    if (full) {
      card.appendChild(el("p", { class: "muted", text: "That's the most you can follow. Remove one to add another." }));
    } else if (!adding) {
      card.appendChild(el("button", { class: "btn", text: "+ Add a team", on: { click: function () { adding = true; render(); focusSearch(); } } }));
    } else {
      card.appendChild(searchBox());
    }
    return card;
  }

  function searchBox() {
    var wrap = el("div", { style: "margin-top:12px" });
    var input = el("input", { type: "search", id: "q", placeholder: "Search any team", autocomplete: "off", enterkeyhint: "search" });
    var results = el("div", { id: "results" });
    var mine = {};
    state.teams.forEach(function (t) { mine[t.id] = 1; });
    var chips = el("div", { class: "chips" }, state.popular.filter(function (p) { return !mine[p.id]; }).map(function (p) {
      return el("button", { class: "chip", on: { click: function () { follow(p); } } }, [img(p.crest), p.label]);
    }));
    input.addEventListener("input", function () {
      var q = input.value.trim();
      clearTimeout(searchTimer);
      chips.hidden = q.length > 0;
      if (q.length < 2) { results.textContent = ""; return; }
      searchTimer = setTimeout(function () {
        var seq = ++searchSeq;
        results.textContent = "";
        results.appendChild(el("div", { class: "spin", style: "margin:16px auto" }));
        api("search", { q: q }).then(function (r) {
          if (seq !== searchSeq) return;
          results.textContent = "";
          if (!r.teams.length) results.appendChild(el("div", { class: "empty", text: "No team called “" + q + "”." }));
          r.teams.forEach(function (t) {
            results.appendChild(el("button", { class: "res", disabled: !!mine[t.id], on: { click: function () { follow(t); } } }, [
              img(t.crest), el("div", {}, [el("div", { class: "n", text: t.name }), el("div", { class: "l", text: mine[t.id] ? "Following" : t.leagueName })]),
              mine[t.id] ? null : el("span", { class: "plus", text: "+" }),
            ]));
          });
        }).catch(function (e) { if (seq === searchSeq) { results.textContent = ""; toast(e.message); } });
      }, 300);
    });
    wrap.appendChild(input);
    wrap.appendChild(chips);
    wrap.appendChild(results);
    wrap.appendChild(el("button", { class: "btn", text: "Done adding", on: { click: function () { adding = false; render(); } } }));
    return wrap;
  }
  function focusSearch() { var q = document.getElementById("q"); if (q) q.focus(); }

  function tzCard() {
    var s = state, card = el("div", { class: "card" });
    card.appendChild(el("h2", { text: "Time zone" }));
    card.appendChild(el("div", { class: "big", text: s.tz.replace(/_/g, " ") }));
    card.appendChild(el("p", { class: "muted", text: "It's " + s.localTime + " there now." }));
    var device = null;
    try { device = Intl.DateTimeFormat().resolvedOptions().timeZone; } catch (e) {}
    if (device && device !== s.tz) {
      card.appendChild(el("button", { class: "btn primary", text: "Use this phone's zone (" + device.replace(/_/g, " ") + ")", on: { click: function () {
        change("tz", { tz: device }, "Time zone updated");
      } } }));
    }
    card.appendChild(el("div", { class: "chips" }, s.zones.map(function (z) {
      return el("button", { class: "chip" + (z.tz === s.tz ? " on" : ""), on: { click: function () { tap(); change("tz", { tz: z.tz }, "Time zone: " + z.city); } } },
        [z.city, el("small", { text: z.localTime })]);
    })));
    var other = el("input", { type: "search", placeholder: "Another city, e.g. Tokyo", enterkeyhint: "done", style: "margin-top:10px" });
    other.addEventListener("keydown", function (e) {
      if (e.key === "Enter" && other.value.trim()) { other.blur(); change("tz", { q: other.value.trim() }, "Time zone updated"); }
    });
    card.appendChild(other);
    return card;
  }

  function hours(selected, min) {
    var s = el("select", {});
    for (var h = 0; h < 24; h++) {
      var v = (h < 10 ? "0" : "") + h + ":00";
      if (min != null && h * 60 < min) continue;
      s.appendChild(el("option", { value: v, selected: v === selected, text: v }));
    }
    if (!Array.prototype.some.call(s.options, function (o) { return o.value === selected; })) {
      s.insertBefore(el("option", { value: selected, selected: true, text: selected }), s.firstChild);
    }
    return s;
  }
  function toMin(t) { return Number(t.slice(0, 2)) * 60 + Number(t.slice(3)); }

  function windowCard() {
    var s = state, card = el("div", { class: "card" });
    card.appendChild(el("h2", { text: "Morning window" }));
    card.appendChild(el("p", { class: "sub", text: "Which kickoffs (your time) go in your morning report." }));
    var cur = s.window.start + "-" + s.window.end;
    card.appendChild(el("div", { class: "chips" }, s.windows.map(function (w) {
      var key = w.start + "-" + w.end;
      return el("button", { class: "chip" + (key === cur ? " on" : ""), on: { click: function () { tap(); change("window", w, "Window " + w.start + "–" + w.end); } } },
        [w.start + "–" + w.end + (key === "01:00-08:00" ? " ★" : "")]);
    })));
    var from = hours(s.window.start), to = hours(s.window.end, 60);
    function save() {
      if (toMin(to.value) - toMin(from.value) < 60) { toast("At least an hour, within one day"); render(); return; }
      change("window", { start: from.value, end: to.value }, "Window " + from.value + "–" + to.value);
    }
    from.addEventListener("change", save);
    to.addEventListener("change", save);
    card.appendChild(el("div", { class: "row", style: "margin-top:10px" }, [
      el("label", {}, [el("div", { class: "muted", text: "From" }), from]),
      el("label", {}, [el("div", { class: "muted", text: "To" }), to]),
    ]));
    var lead = s.teams.length ? s.teams[0].name : "your team";
    card.appendChild(el("div", { class: "preview" }, [
      "If ", el("b", { text: lead }), " kicks off between " + s.window.start + " and " + s.window.end + ", the card, ratings and highlights are waiting by ",
      el("b", { text: s.window.end }), ".",
    ]));
    return card;
  }

  function adminCard() {
    var card = el("div", { class: "card" });
    card.appendChild(el("h2", { text: "Owner" }));
    card.appendChild(el("p", { class: "sub", text: "Users, sign-up, failed messages, the queue and quotas." }));
    card.appendChild(el("button", { class: "btn primary", text: "Open the admin dashboard", on: { click: function () {
      // signed in by this Telegram session: a form post, so the page opens here with its cookie
      var f = el("form", { method: "post", action: "/admin/tg" }, [el("input", { type: "hidden", name: "init_data", value: tg ? tg.initData : "" })]);
      document.body.appendChild(f);
      f.submit();
    } } }));
    return card;
  }

  function render() {
    var s = state;
    app.textContent = "";
    if (s.status !== "active") {
      app.appendChild(joinView());
      if (tg) tg.MainButton.hide();
      return;
    }
    app.appendChild(teamsCard());
    app.appendChild(tzCard());
    app.appendChild(windowCard());
    if (s.owner) app.appendChild(adminCard());
    if (tg) {
      tg.MainButton.setParams({ text: s.teams.length ? "Done" : "Pick a team first", color: "#1f8948", text_color: "#ffffff", is_active: s.teams.length > 0, is_visible: true });
    }
  }

  // --------------------------------------------------------------- actions --

  function follow(t) {
    tap();
    change("follow", { id: t.id, name: t.name, leagueName: t.leagueName || "" }, "Following " + t.name).then(function () {
      var q = document.getElementById("q");
      if (q) { q.value = ""; }
    });
  }
  function unfollow(t) {
    var go = function () { change("unfollow", { id: t.id }, "Stopped following " + t.name); };
    if (tg && tg.showConfirm) tg.showConfirm("Stop following " + t.name + "?", function (ok) { if (ok) go(); });
    else if (window.confirm("Stop following " + t.name + "?")) go();
  }
  function move(i, d) {
    tap();
    var ids = state.teams.map(function (t) { return t.id; });
    var j = i + d, x = ids[i];
    ids[i] = ids[j];
    ids[j] = x;
    change("order", { ids: ids }, null);
  }

  if (tg) {
    tg.MainButton.onClick(function () {
      tg.MainButton.showProgress();
      api("done", {}).then(function () { haptic("success"); tg.close(); })
        .catch(function (e) { tg.MainButton.hideProgress(); toast(e.message); });
    });
  }

  if (!tg || !tg.initData) {
    app.textContent = "";
    app.appendChild(el("div", { class: "card" }, [el("div", { class: "big", text: "Open in Telegram" }),
      el("p", { class: "muted", text: "This page works inside the FutMorning bot: open the bot and tap Settings." })]));
    return;
  }
  api("state").then(function (s) { state = s; adding = s.status === "active" && !s.teams.length; render(); })
    .catch(function (e) { app.textContent = ""; app.appendChild(el("div", { class: "card" }, [el("div", { class: "big", text: "Couldn't load" }), el("p", { class: "muted", text: e.message })])); });
})();
`;
