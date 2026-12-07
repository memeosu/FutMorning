// The Mini App's page (/app), script (/app/app.js) and Motion (/app/motion.js). Plain HTML, CSS
// and JS, no build step.
//
// It takes after iOS settings: large titles that hand over to a frosted bar as you scroll, inset
// grouped lists on Telegram's own theme (light or dark), system type, one green accent. Adding a
// team and picking a time zone are pages pushed from the right and closed with Telegram's Back
// button. Teams are removed with a swipe (or Edit), with Undo rather than a confirm dialog, and
// reordered by dragging their handle. Everything you touch tracks the finger 1:1 and settles on a
// critically damped spring (Motion) that starts from where it is, so any motion can be caught and
// redirected; a flick keeps its speed. Reduced motion swaps movement for fades; reduced
// transparency makes the frosted surfaces solid.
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
  --bg:var(--tg-theme-secondary-bg-color,#f2f2f7);
  --card:var(--tg-theme-section-bg-color,var(--tg-theme-bg-color,#fff));
  --text:var(--tg-theme-text-color,#000);
  --hint:var(--tg-theme-hint-color,#8a8a8e);
  --line:var(--tg-theme-section-separator-color,rgba(60,60,67,.18));
  --chrome:rgba(249,249,249,.78);
  --fill:rgba(118,118,128,.12);
  --thumb:#fff;
  --press:rgba(118,118,128,.16);
  --accent:#1f8948;
  --accent-text:#1a7a3f;
  --red:#ff3b30;
  --r:10px;
}
html[data-scheme=dark]{--bg:var(--tg-theme-secondary-bg-color,#000);--card:var(--tg-theme-section-bg-color,#1c1c1e);--text:var(--tg-theme-text-color,#fff);
  --chrome:rgba(22,22,24,.78);--fill:rgba(118,118,128,.24);--thumb:#636366;--press:rgba(255,255,255,.08);--accent-text:#4cc47c;--red:#ff453a}
*{box-sizing:border-box;-webkit-tap-highlight-color:transparent}
html,body{height:100%;overflow:hidden;background:var(--bg)}
body{margin:0;color:var(--text);font:17px/22px -apple-system,BlinkMacSystemFont,"SF Pro Text",system-ui,Roboto,"Segoe UI",sans-serif;letter-spacing:-.022em;
  -webkit-font-smoothing:antialiased;caret-color:var(--accent)}
::selection{background:rgba(31,137,72,.22)}
button,select,input{font:inherit;color:inherit;letter-spacing:inherit}
button{cursor:pointer;-webkit-user-select:none;user-select:none}
:focus{outline:none}
:focus-visible{outline:2px solid var(--accent);outline-offset:2px;border-radius:8px}
.num{font-variant-numeric:tabular-nums}
svg.i{width:20px;height:20px;flex:none;fill:none;stroke:currentColor;stroke-width:2;stroke-linecap:round;stroke-linejoin:round}

#app{position:fixed;inset:0;overflow:hidden}
.screen{position:absolute;inset:0;overflow-y:auto;overflow-x:hidden;overscroll-behavior-y:contain;background:var(--bg);padding-bottom:calc(40px + env(safe-area-inset-bottom))}
.screen.pushed{box-shadow:-10px 0 30px rgba(0,0,0,.10)}
.screen[inert]{overflow:hidden}

.bar{position:sticky;top:0;z-index:5;height:44px;display:grid;place-items:center;font-weight:600;pointer-events:none}
.bar:before{content:"";position:absolute;inset:0;background:var(--chrome);-webkit-backdrop-filter:blur(20px) saturate(180%);backdrop-filter:blur(20px) saturate(180%);
  border-bottom:.5px solid var(--line);opacity:var(--p,0)}
.bar span{position:relative;opacity:var(--p,0);transform:translateY(calc((1 - var(--p,0)) * 4px))}
.large{padding:0 20px 6px;margin-top:-6px}
.large h1{margin:0;font-size:34px;line-height:41px;font-weight:700;letter-spacing:-.025em}
.large p{margin:4px 0 0;font-size:15px;line-height:20px;color:var(--hint);letter-spacing:-.016em;text-wrap:pretty}
.large p b{color:var(--text);font-weight:600}

.content{max-width:600px;margin:0 auto;padding:0 16px}
.sect{margin-top:24px}
.head{display:flex;justify-content:space-between;align-items:flex-end;padding:0 16px 7px;min-height:22px}
.head h2{margin:0;font-size:13px;line-height:18px;font-weight:400;letter-spacing:-.006em;color:var(--hint);text-transform:uppercase}
.head .txt{margin:-10px -8px -6px 0}
.group{background:var(--card);border-radius:var(--r);overflow:hidden;position:relative}
.foot{padding:7px 16px 0;font-size:13px;line-height:18px;letter-spacing:-.006em;color:var(--hint);text-wrap:pretty}
.foot b{font-weight:600;color:var(--text)}

.row{position:relative;display:flex;align-items:center;gap:12px;min-height:44px;padding:11px 16px;width:100%;border:0;background:var(--card);text-align:left}
.group>*+*:before{content:"";position:absolute;z-index:3;top:0;left:16px;right:0;border-top:.5px solid var(--line);pointer-events:none}
.group>.icon+*:before,.group>.team+*:before{left:60px}
button.row:active,.press:active{background:var(--press)}
button.row:disabled{cursor:default}
button.row:disabled:active{background:var(--card)}
.row .body{flex:1;min-width:0}
.row .t{display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.row .s{display:block;font-size:13px;line-height:18px;letter-spacing:-.006em;color:var(--hint);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.row .v{color:var(--hint);white-space:nowrap}
.chev{color:var(--hint);opacity:.55;width:14px!important;height:14px!important;stroke-width:3!important;margin-right:-2px}
.check{color:var(--accent-text)}
.crest{width:32px;height:32px;object-fit:contain;flex:none}
.lead{color:var(--accent-text)!important}
.accent{color:var(--accent-text)}
.add{width:24px;height:24px;border-radius:50%;background:var(--accent);color:#fff;display:grid;place-items:center;flex:none}
.add svg.i{width:14px;height:14px;stroke-width:3}
.icon>.add,.icon>svg.i{margin:0 4px}
.txt{border:0;background:none;color:var(--accent-text);padding:10px 8px;border-radius:8px;font-size:17px}
.txt:active{opacity:.5}

.team{padding:0;overflow:hidden;background:var(--red);min-height:56px;touch-action:pan-y}
.team .slide{position:relative;z-index:1;display:flex;align-items:center;gap:12px;width:100%;min-height:56px;padding:8px 16px;background:var(--card)}
.team.lifted{overflow:visible;z-index:4;background:none}
.team.lifted .slide{box-shadow:0 8px 24px rgba(0,0,0,.16),0 1px 3px rgba(0,0,0,.08);border-radius:var(--r)}
.team .del{position:absolute;inset:0;border:0;background:var(--red);color:#fff;display:flex;align-items:center;justify-content:flex-end;padding:0 22px;font-weight:600}
.minus{flex:none;width:30px;height:44px;margin:0 -4px 0 -6px;border:0;background:none;display:grid;place-items:center}
.minus span{width:22px;height:22px;border-radius:50%;background:var(--red);display:grid;place-items:center}
.minus span:after{content:"";width:11px;height:2.5px;border-radius:2px;background:#fff}
.grab{flex:none;width:44px;height:44px;margin:-6px -12px -6px 0;border:0;background:none;color:var(--hint);display:grid;place-items:center;touch-action:none;cursor:grab}
.grab:active{cursor:grabbing}

.seg{position:relative;display:grid;grid-template-columns:repeat(4,1fr);background:var(--fill);border-radius:9px;padding:2px;margin:10px 16px;touch-action:pan-y}
.seg .thumb{position:absolute;top:2px;bottom:2px;left:2px;width:calc((100% - 4px)/4);border-radius:7px;background:var(--thumb);box-shadow:0 3px 8px rgba(0,0,0,.12),0 3px 1px rgba(0,0,0,.04)}
.seg button{position:relative;border:0;background:none;padding:6px 0 5px;font-size:15px;line-height:19px;font-weight:500;border-radius:7px}
.seg button small{display:block;font-size:11px;line-height:13px;font-weight:400;letter-spacing:.006em;color:var(--hint)}
.pick select{position:absolute;inset:0;opacity:0;width:100%;-webkit-appearance:none;appearance:none;cursor:pointer}
.pick:has(select:active){background:var(--press)}
.pick:has(select:focus-visible){outline:2px solid var(--accent);outline-offset:-2px}

.search{display:flex;align-items:center;gap:6px;height:36px;margin:8px 16px 0;padding:0 8px;border-radius:10px;background:var(--fill);color:var(--hint)}
.search svg.i{width:17px;height:17px}
.search input{flex:1;min-width:0;border:0;background:none;color:var(--text);outline:none;-webkit-appearance:none;appearance:none;padding:0}
.search input::placeholder{color:var(--hint)}
.search input::-webkit-search-cancel-button{display:none}
.empty{padding:12px 16px;color:var(--hint);text-align:center;font-size:15px}

.center{min-height:100%;display:flex;flex-direction:column;align-items:center;justify-content:center;text-align:center;padding:24px 24px 15vh}
.center .mark{width:64px;height:64px}
.center h1{margin:18px 0 6px;font-size:28px;line-height:34px;letter-spacing:-.025em}
.center p{margin:0;max-width:30ch;color:var(--hint);font-size:17px;text-wrap:balance}
.cta{width:100%;max-width:340px;margin-top:32px;border:0;border-radius:14px;padding:15px;font-weight:600;background:var(--accent);color:#fff}
.cta:active{opacity:.85}

.toast{position:fixed;left:12px;right:12px;bottom:calc(14px + env(safe-area-inset-bottom));max-width:440px;margin:0 auto;display:flex;align-items:center;gap:12px;
  padding:12px 8px 12px 16px;min-height:48px;border-radius:14px;background:var(--chrome);-webkit-backdrop-filter:blur(24px) saturate(180%);backdrop-filter:blur(24px) saturate(180%);
  box-shadow:0 10px 30px rgba(0,0,0,.14),0 0 0 .5px var(--line);font-size:15px;line-height:20px;z-index:9;visibility:hidden}
.toast span{flex:1;min-width:0}
.toast button{border:0;background:none;color:var(--accent-text);font-weight:600;padding:4px 8px;border-radius:8px}
@media (prefers-reduced-transparency:reduce){:root{--chrome:var(--card)}html[data-scheme=dark]{--chrome:#1c1c1e}}
@media (prefers-contrast:more){:root{--line:var(--hint)}}
.tiles{display:grid;grid-template-columns:repeat(3,1fr);gap:10px;margin-top:14px}
.tile{position:relative;border:0;background:var(--card);border-radius:14px;padding:16px 6px 12px;display:flex;flex-direction:column;align-items:center;gap:8px;
  font-size:13px;line-height:16px;font-weight:500;letter-spacing:-.006em;transition:transform .16s cubic-bezier(.23,1,.32,1),box-shadow .15s ease}
.tile:active{transform:scale(.96)}
.tile img{width:44px;height:44px;object-fit:contain}
.tile span{max-width:100%;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.tile.on{box-shadow:inset 0 0 0 2px var(--accent)}
.tick{position:absolute;top:7px;right:7px;width:20px;height:20px;border-radius:50%;background:var(--accent);color:#fff;display:grid;place-items:center;
  opacity:0;transform:scale(.6);transition:opacity .15s ease,transform .22s cubic-bezier(.23,1,.32,1)}
.on .tick{opacity:1;transform:none}
.tick svg.i{width:12px;height:12px;stroke-width:3.4}
.sel{position:relative;flex:none;width:24px;height:24px;border-radius:50%;box-shadow:inset 0 0 0 1.5px var(--hint)}
.sel .tick{top:2px;right:2px}
.on .sel{box-shadow:none}
.note{margin:18px 16px 0;font-size:13px;line-height:18px;letter-spacing:-.006em;color:var(--hint);text-align:center;text-wrap:balance}
.note b{color:var(--text);font-weight:600}
.donemark{width:76px;height:76px}
.center .txt{margin-top:14px}
[hidden]{display:none!important}
</style></head>
<body>
<main id="app"></main>
<div class="toast" id="toast" role="status" aria-live="polite"></div>
<script src="/app/motion.js?v=1"></script>
<script src="/app/app.js"></script>
</body></html>`;

export const APP_JS = String.raw`(function () {
  "use strict";
  var tg = window.Telegram && window.Telegram.WebApp;
  var M = window.Motion || null;
  var app = document.getElementById("app");
  var reduce = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  var state = null, editing = false, editToggled = false, openRow = null, dragging = false, thumbX = null;
  var stack = []; // pages: home first, pushed pages after

  if (tg) {
    tg.ready();
    tg.expand();
    if (tg.colorScheme === "dark") document.documentElement.setAttribute("data-scheme", "dark");
    try { tg.setHeaderColor("secondary_bg_color"); tg.setBackgroundColor("secondary_bg_color"); } catch (e) {}
    try { if (tg.disableVerticalSwipes) tg.disableVerticalSwipes(); } catch (e) {}
  }
  function hf() { try { return tg.HapticFeedback; } catch (e) { return null; } }
  function haptic(kind) { try { hf().notificationOccurred(kind); } catch (e) {} }
  function tick() { try { hf().selectionChanged(); } catch (e) {} }
  function bump(style) { try { hf().impactOccurred(style || "light"); } catch (e) {} }

  // ---------------------------------------------------------------- motion --
  // Springs are critically damped (no bounce) unless a flick hands them its speed.

  var SPRING = { type: "spring", bounce: 0, visualDuration: 0.35 };
  var PUSH = { type: "spring", bounce: 0, visualDuration: 0.42 };
  var NOW = { duration: 0 };
  var EASE = [0.23, 1, 0.32, 1];
  function anim(node, keyframes, opts) {
    if (!node) return null;
    if (!M || reduce) {
      // no movement: jump to the end, keep fades
      var end = {}, fade = null;
      Object.keys(keyframes).forEach(function (k) {
        var v = keyframes[k];
        if (k === "opacity" && Array.isArray(v)) fade = v; else end[k] = Array.isArray(v) ? v[v.length - 1] : v;
      });
      if (M) {
        M.animate(node, end, NOW);
        if (fade) return M.animate(node, { opacity: fade }, { duration: 0.2 });
        return null;
      }
      if (fade) node.style.opacity = String(fade[fade.length - 1]);
      return null;
    }
    try { return M.animate(node, keyframes, opts || SPRING); } catch (e) { return null; }
  }
  function done(a, fn) { if (a && a.finished) a.finished.then(fn, fn); else fn(); }
  function rubber(over, dim) { var c = 0.55; return (over * dim * c) / (dim + c * Math.abs(over)); }
  function project(v) { var d = 0.998; return (v / 1000) * d / (1 - d); }
  function velocity(hist) {
    if (hist.length < 2) return 0;
    var a = hist[0], b = hist[hist.length - 1], dt = b[0] - a[0];
    return dt > 0 ? (b[1] - a[1]) / dt * 1000 : 0;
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
    plus: "M12 5v14M5 12h14", check: "M20 6L9 17l-5-5", right: "M9 5l7 7-7 7", updown: "M8 9l4-4 4 4M8 15l4 4 4-4",
    grip: "M4 8h16M4 12h16M4 16h16", search: "M11 4a7 7 0 1 0 0 14a7 7 0 1 0 0-14M20 20l-4-4",
    locate: "M12 3v3M12 18v3M3 12h3M18 12h3M12 8a4 4 0 1 0 0 8a4 4 0 1 0 0-8", clock: "M12 3a9 9 0 1 0 0 18a9 9 0 1 0 0-18M12 7v5l3 2",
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
  function crest(src) {
    var i = el("img", { src: src, alt: "", class: "crest", loading: "lazy", decoding: "async", draggable: "false" });
    i.onerror = function () { i.style.visibility = "hidden"; };
    return i;
  }
  function city(tz) { return String(tz).split("/").pop().replace(/_/g, " "); }
  function deviceZone() { try { return Intl.DateTimeFormat().resolvedOptions().timeZone; } catch (e) { return null; } }

  // a page: frosted bar that takes over from the large title as it scrolls away
  function screen(title, sub) {
    var bar = el("div", { class: "bar", "aria-hidden": "true" }, [el("span", { text: title })]);
    var large = el("header", { class: "large" }, [el("h1", { text: title }), sub ? el("p", {}, sub) : null]);
    var body = el("div", { class: "content" });
    var s = el("div", { class: "screen" }, [bar, large, body]);
    s.addEventListener("scroll", function () {
      var p = Math.min(1, Math.max(0, (s.scrollTop - 10) / 26));
      s.style.setProperty("--p", p.toFixed(3));
    }, { passive: true });
    return { el: s, body: body, large: large };
  }
  function section(title, aside, kids, foot) {
    return el("section", { class: "sect" }, [
      el("div", { class: "head" }, [el("h2", { text: title }), aside]),
      el("div", { class: "group" }, kids),
      foot ? el("div", { class: "foot" }, foot) : null,
    ]);
  }

  // ----------------------------------------------------------------- toast --

  var toastTimer, toastShown = false;
  function toast(msg, action) {
    var t = document.getElementById("toast");
    t.replaceChildren(el("span", { text: msg }), action ? el("button", { text: action.label, on: { click: function () { hideToast(); action.run(); } } }) : null);
    t.style.visibility = "visible";
    clearTimeout(toastTimer);
    // materialises from below and leaves the same way
    anim(t, { y: toastShown ? [0, 0] : [24, 0], scale: [0.96, 1], opacity: [0, 1], filter: ["blur(6px)", "blur(0px)"] }, SPRING);
    toastShown = true;
    toastTimer = setTimeout(hideToast, action ? 4500 : 2400);
  }
  function hideToast() {
    var t = document.getElementById("toast");
    clearTimeout(toastTimer);
    if (!toastShown) return;
    toastShown = false;
    done(anim(t, { y: 24, opacity: [1, 0], filter: "blur(6px)" }, { duration: 0.2, ease: EASE }), function () { if (!toastShown) t.style.visibility = "hidden"; });
  }

  // ------------------------------------------------------------------- api --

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
    return api(action, body).then(function (s) { state = s; render(); if (okMsg) toast(okMsg); return s; })
      .catch(function (e) { toast(e.message); haptic("error"); return reload(); });
  }
  function reload() { return api("state").then(function (s) { state = s; render(); }).catch(function () {}); }

  // ------------------------------------------------------------ navigation --

  function push(page) {
    var under = stack[stack.length - 1];
    stack.push(page);
    page.el.classList.add("pushed");
    app.appendChild(page.el);
    under.el.setAttribute("inert", "");
    var w = app.clientWidth;
    if (reduce) anim(page.el, { opacity: [0, 1] });
    else { done(anim(page.el, { x: [w, 0] }, PUSH), function () { if (stack.indexOf(page) > 0) page.el.classList.remove("pushed"); }); anim(under.el, { x: -w * 0.3 }, PUSH); }
    chrome();
  }
  function pop() {
    if (stack.length < 2) return;
    var page = stack.pop(), under = stack[stack.length - 1], w = app.clientWidth;
    under.el.removeAttribute("inert");
    page.el.setAttribute("inert", "");
    page.el.classList.add("pushed");
    done(reduce ? anim(page.el, { opacity: [1, 0] }) : anim(page.el, { x: w }, PUSH), function () { page.el.remove(); });
    anim(under.el, { x: 0 }, PUSH);
    render();
  }
  function chrome() {
    if (!tg) return;
    var top = stack[stack.length - 1];
    try { if (stack.length > 1) tg.BackButton.show(); else tg.BackButton.hide(); } catch (e) {}
    if (!state || state.status !== "active" || top !== stack[0]) { tg.MainButton.hide(); return; }
    mainAction = finish;
    tg.MainButton.setParams({ text: state.teams.length ? "Done" : "Pick a team first", color: "#1f8948", text_color: "#ffffff", is_active: state.teams.length > 0, is_visible: true });
  }

  // ------------------------------------------------------------------ home --

  function summary() {
    var s = state, names = s.teams.map(function (t) { return t.name; }), who;
    if (!names.length) return ["Pick a team and its matches will be waiting here each morning."];
    if (names.length === 1) who = names[0];
    else if (names.length === 2) who = names[0] + " and " + names[1];
    else who = names[0] + ", " + names[1] + " and " + (names.length - 2) + " more";
    return ["Reports on ", el("b", { text: who }), " by ", el("b", { class: "num", text: s.window.end }), ", " + city(s.tz) + " time."];
  }

  function homePage() {
    var p = screen("FutMorning", []);
    p.refresh = function () {
      var before = positions(p.body);
      p.large.querySelector("p").replaceChildren.apply(p.large.querySelector("p"), summary());
      var kids = [teamsSection(), deliverySection()];
      if (state.owner) kids.push(ownerSection());
      p.body.replaceChildren.apply(p.body, kids);
      settle(p.body, before);
    };
    return p;
  }

  function teamsSection() {
    var s = state, kids = [];
    var full = s.maxTeams && s.teams.length >= s.maxTeams;
    s.teams.forEach(function (t, i) { kids.push(teamRow(t, i)); });
    if (!full) {
      kids.push(el("button", { class: "row icon accent", "data-key": "add", on: { click: function () { tick(); closeOpen(); push(addPage()); } } },
        [el("span", { class: "add" }, [icon("plus")]), el("span", { class: "body t", text: "Add a team" })]));
    }
    var foot = [];
    if (s.teams.length > 1) foot.push("The first team leads your morning digest. ");
    if (s.teams.length) foot.push(editing ? "Drag the handles to reorder." : "Swipe left on a team to remove it.");
    if (full) foot.push(" That’s the most you can follow.");
    var edit = s.teams.length ? el("button", { class: "txt", text: editing ? "Done" : "Edit", on: { click: function () { tick(); closeOpen(); editing = !editing; editToggled = true; render(); } } }) : null;
    return section("Teams" + (s.maxTeams ? " · " + s.teams.length + " of " + s.maxTeams : ""), edit, kids, foot.length ? foot : null);
  }

  function teamRow(t, i) {
    var s = state, lead = i === 0 && s.teams.length > 1;
    var slide = el("div", { class: "slide" }, [
      editing ? el("button", { class: "minus", "aria-label": "Remove " + t.name, on: { click: function () { remove(t, row); } } }, [el("span")]) : null,
      crest(t.crest),
      el("div", { class: "body" }, [el("span", { class: "t", text: t.name }), lead ? el("span", { class: "s lead", text: "Leads your digest" }) : null]),
      editing ? el("button", { class: "grab", "aria-label": "Reorder " + t.name + " (arrow keys)", on: {
        pointerdown: function (e) { dragRow(e, row, i); },
        keydown: function (e) { if (e.key === "ArrowUp" && i > 0) { e.preventDefault(); reorder(i, i - 1); } if (e.key === "ArrowDown" && i < s.teams.length - 1) { e.preventDefault(); reorder(i, i + 1); } },
      } }, [icon("grip")]) : null,
    ]);
    var row = el("div", { class: "row team", "data-key": "team-" + t.id, "data-id": String(t.id) }, [
      el("button", { class: "del", tabindex: "-1", text: "Remove", on: { click: function () { remove(t, row); } } }),
      slide,
    ]);
    if (!editing) swipeable(row, slide, t);
    return row;
  }

  function deliverySection() {
    var s = state, kids = [];
    var cur = s.window.start + "-" + s.window.end, at = -1;
    var seg = el("div", { class: "seg", role: "radiogroup", "aria-label": "Morning window" }, [el("span", { class: "thumb", "aria-hidden": "true" })]);
    s.windows.forEach(function (w, i) {
      var key = w.start + "-" + w.end;
      if (key === cur) at = i;
      seg.appendChild(el("button", { role: "radio", "aria-checked": key === cur ? "true" : "false", "aria-label": w.start + " to " + w.end,
        on: { click: function () { if (!seg._dragged) pickWindow(w); } } },
        [el("span", { class: "num", text: w.start.slice(0, 2) + "–" + w.end.slice(0, 2) }), el("small", { text: key === "01:00-08:00" ? "default" : "\u00a0" })]));
    });
    seg.setAttribute("data-at", String(at));
    segDrag(seg, at);
    kids.push(seg);
    kids.push(pickRow("Kickoffs from", s.window.start, 0, function (v) { saveWindow(v, s.window.end); }));
    kids.push(pickRow("Report ready by", s.window.end, 60, function (v) { saveWindow(s.window.start, v); }));
    kids.push(el("button", { class: "row", "data-key": "tz", on: { click: function () { tick(); push(zonePage()); } } }, [
      el("span", { class: "body t", text: "Time zone" }),
      el("span", { class: "v num", text: city(s.tz) + " · " + s.localTime }),
      icon("right", "chev"),
    ]));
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

  // ---------------------------------------------------------- pushed pages --

  function teamList(list, mine, full, onPick) {
    return list.map(function (t) {
      var have = !!mine[t.id];
      return el("button", { class: "row icon", disabled: have || full, on: { click: function () { onPick(t); } } }, [
        crest(t.crest),
        el("div", { class: "body" }, [el("span", { class: "t", text: t.name }), el("span", { class: "s", text: have ? "Following" : (t.leagueName || "") })]),
        have ? icon("check", "check") : (full ? null : el("span", { class: "add" }, [icon("plus")])),
      ]);
    });
  }

  function addPage() {
    var p = screen("Add a team");
    var input = el("input", { type: "search", id: "q", placeholder: "Search any team", autocomplete: "off", autocapitalize: "words", enterkeyhint: "search", "aria-label": "Search for a team" });
    var list = el("div");
    var query = "", results = null, timer = null, seq = 0, searching = false;
    p.large.appendChild(el("label", { class: "search" }, [icon("search"), input]));
    p.body.appendChild(list);
    p.refresh = function () {
      var mine = {}, full = state.maxTeams && state.teams.length >= state.maxTeams;
      state.teams.forEach(function (t) { mine[t.id] = 1; });
      var kids = [];
      if (query.length >= 2) {
        if (searching && !results) kids.push(el("div", { class: "empty", text: "Searching…" }));
        else if (results && !results.length) kids.push(el("div", { class: "empty", text: "No team called “" + query + "”." }));
        else if (results) kids.push(section("Results", null, teamList(results, mine, full, follow)));
      } else {
        kids.push(section("Popular", null, teamList(state.popular.map(function (x) { return { id: x.id, name: x.name, leagueName: x.leagueName, crest: x.crest }; }), mine, full, follow),
          full ? ["You’re following as many teams as you can. Remove one to add another."] : null));
      }
      list.replaceChildren.apply(list, kids);
    };
    input.addEventListener("input", function () {
      query = input.value.trim();
      clearTimeout(timer);
      results = null;
      if (query.length < 2) { searching = false; p.refresh(); return; }
      searching = true;
      timer = setTimeout(function () {
        var mine = ++seq;
        p.refresh();
        api("search", { q: query }).then(function (r) {
          if (mine !== seq) return;
          results = r.teams;
          searching = false;
          p.refresh();
          Array.prototype.forEach.call(list.querySelectorAll(".row"), function (n, i) {
            anim(n, { opacity: [0, 1], y: [6, 0] }, { duration: 0.24, delay: i * 0.03, ease: EASE });
          });
        }).catch(function (e) { if (mine === seq) { searching = false; toast(e.message); } });
      }, 250);
    });
    p.refresh();
    return p;
  }

  function zonePage() {
    var p = screen("Time zone", ["Kickoff times and the morning window follow this zone."]);
    var input = el("input", { type: "search", placeholder: "Search for a city", enterkeyhint: "done", "aria-label": "Search for a city" });
    input.addEventListener("keydown", function (e) {
      if (e.key === "Enter" && input.value.trim()) { input.blur(); setZone({ q: input.value.trim() }, "Time zone updated"); }
    });
    p.large.appendChild(el("label", { class: "search" }, [icon("search"), input]));
    p.refresh = function () {
      var s = state, device = deviceZone(), kids = [];
      if (device && device !== s.tz) {
        kids.push(section("This phone", null, [el("button", { class: "row icon accent", on: { click: function () { setZone({ tz: device }, "Time zone: " + city(device)); } } },
          [icon("locate"), el("span", { class: "body t", text: "Use " + city(device) })])]));
      }
      kids.push(section("Cities", null, s.zones.map(function (z) {
        var on = z.tz === s.tz;
        return el("button", { class: "row", role: "radio", "aria-checked": on ? "true" : "false", on: { click: function () { pickZone(z, p); } } }, [
          el("span", { class: "body t", text: z.city }), el("span", { class: "v num", text: z.localTime }),
          el("span", { style: "width:20px;flex:none;display:grid" }, [on ? icon("check", "check") : null]),
        ]);
      }), s.zones.some(function (z) { return z.tz === s.tz; }) ? null : ["Now: " + city(s.tz) + ", " + s.localTime + "."]));
      p.body.replaceChildren.apply(p.body, kids);
    };
    p.refresh();
    return p;
  }
  function pickZone(z, page) {
    if (z.tz === state.tz) { pop(); return; }
    tick();
    state.tz = z.tz;
    state.localTime = z.localTime;
    page.refresh(); // the check moves at once, then the page closes
    setTimeout(pop, 220);
    change("tz", { tz: z.tz }, null);
  }
  function setZone(body, msg) {
    tick();
    change("tz", body, msg).then(function (s) { if (s && stack.length > 1) pop(); });
  }

  // ------------------------------------------------------------- rendering --

  function positions(root) {
    var m = {};
    Array.prototype.forEach.call(root.querySelectorAll("[data-key]"), function (n) { m[n.getAttribute("data-key")] = n.getBoundingClientRect().top; });
    return m;
  }

  // what moved since the last render slides from where it was; what's new fades in
  function settle(root, before) {
    var first = !Object.keys(before).length;
    if (!first) {
      Array.prototype.forEach.call(root.querySelectorAll("[data-key]"), function (n) {
        var k = n.getAttribute("data-key"), was = before[k];
        if (was == null) { anim(n, { opacity: [0, 1] }, { duration: 0.22, ease: EASE }); return; }
        var dy = was - n.getBoundingClientRect().top;
        if (Math.abs(dy) > 1) anim(n, { y: [dy, 0] });
      });
    }
    if (editToggled) {
      root.querySelectorAll(".minus, .grab").forEach(function (n) { anim(n, { opacity: [0, 1], scale: [0.6, 1] }); });
      editToggled = false;
    }
    var seg = root.querySelector(".seg"), thumb = seg && seg.querySelector(".thumb");
    if (thumb) {
      var at = Number(seg.getAttribute("data-at")), w = (seg.clientWidth - 4) / 4, to = Math.max(at, 0) * w;
      thumb.style.visibility = at < 0 ? "hidden" : "visible";
      if (at >= 0 && thumbX != null && Math.abs(thumbX - to) > 0.5) { if (M) M.animate(thumb, { x: thumbX }, NOW); anim(thumb, { x: to }); }
      else if (M) M.animate(thumb, { x: to }, NOW);
      else thumb.style.transform = "translateX(" + to + "px)";
      if (at >= 0) thumbX = to;
    }
  }

  // ------------------------------------------------------------- first run --
  // One screen: tap your teams, tap Start. Joining, the phone's time zone and the default
  // window all happen in that one step.

  var setupMode = false, picks = [], mainAction = null;
  function needsSetup(s) { return (s.status === "none" && s.mode === "open") || (s.status === "active" && !s.teams.length); }
  function picked(id) { return picks.some(function (t) { return t.id === id; }); }

  function setupView() {
    stack = [];
    var zone = (state.status === "active" ? state.tz : deviceZone()) || state.tz;
    var p = screen("Pick your teams", ["Tap one or more. Their match reports arrive here every morning."]);
    var input = el("input", { type: "search", id: "q", placeholder: "Search any team", autocomplete: "off", autocapitalize: "words", enterkeyhint: "search", "aria-label": "Search for a team" });
    var list = el("div"), query = "", results = null, timer = null, seq = 0;
    p.large.appendChild(el("label", { class: "search" }, [icon("search"), input]));
    p.body.appendChild(list);
    p.body.appendChild(el("p", { class: "note" }, ["Reports by ", el("b", { class: "num", text: state.window.end }), ", " + city(zone) + " time. You can change teams and times later."]));

    function tile(t) {
      return el("button", { class: "tile" + (picked(t.id) ? " on" : ""), "data-pick": String(t.id), "aria-pressed": picked(t.id) ? "true" : "false", on: { click: function () { toggle(t); } } },
        [crest(t.crest), el("span", { text: t.label || t.name }), el("i", { class: "tick" }, [icon("check")])]);
    }
    function resultRow(t) {
      return el("button", { class: "row icon" + (picked(t.id) ? " on" : ""), "data-pick": String(t.id), "aria-pressed": picked(t.id) ? "true" : "false", on: { click: function () { toggle(t); } } }, [
        crest(t.crest),
        el("div", { class: "body" }, [el("span", { class: "t", text: t.name }), el("span", { class: "s", text: t.leagueName || "" })]),
        el("span", { class: "sel" }, [el("i", { class: "tick" }, [icon("check")])]),
      ]);
    }
    p.refresh = function () {
      if (query.length >= 2) {
        if (!results) list.replaceChildren(el("div", { class: "empty", text: "Searching…" }));
        else if (!results.length) list.replaceChildren(el("div", { class: "empty", text: "No team called “" + query + "”." }));
        else list.replaceChildren(section("Results", null, results.map(resultRow)));
        return;
      }
      var shown = {}, tiles = [];
      picks.forEach(function (t) { if (!state.popular.some(function (x) { return x.id === t.id; })) { tiles.push(tile(t)); shown[t.id] = 1; } });
      state.popular.forEach(function (t) { tiles.push(tile(t)); });
      list.replaceChildren(el("div", { class: "tiles" }, tiles));
    };
    function toggle(t) {
      if (picked(t.id)) picks = picks.filter(function (x) { return x.id !== t.id; });
      else if (state.maxTeams && picks.length >= state.maxTeams) { toast("Up to " + state.maxTeams + " teams for now"); haptic("warning"); return; }
      else { picks.push({ id: t.id, name: t.name, leagueName: t.leagueName || "", crest: t.crest, label: t.label }); }
      tick();
      var on = picked(t.id);
      Array.prototype.forEach.call(document.querySelectorAll('[data-pick="' + t.id + '"]'), function (n) {
        n.classList.toggle("on", on);
        n.setAttribute("aria-pressed", on ? "true" : "false");
        if (on) anim(n.querySelector("img"), { scale: [0.82, 1] }, { type: "spring", bounce: 0.35, visualDuration: 0.3 });
      });
      setupButton();
    }
    input.addEventListener("input", function () {
      query = input.value.trim();
      clearTimeout(timer);
      results = null;
      if (query.length < 2) { p.refresh(); return; }
      timer = setTimeout(function () {
        var mine = ++seq;
        p.refresh();
        api("search", { q: query }).then(function (r) {
          if (mine !== seq) return;
          results = r.teams;
          p.refresh();
          Array.prototype.forEach.call(list.querySelectorAll(".row"), function (n, i) {
            anim(n, { opacity: [0, 1], y: [6, 0] }, { duration: 0.24, delay: i * 0.03, ease: EASE });
          });
        }).catch(function (e) { if (mine === seq) toast(e.message); });
      }, 250);
    });
    p.refresh();
    app.replaceChildren(p.el);
    mainAction = function () { start(zone); };
    setupButton();
  }

  function setupButton() {
    if (!tg) return;
    try { tg.BackButton.hide(); } catch (e) {}
    var n = picks.length;
    tg.MainButton.setParams({
      text: !n ? "Pick a team" : n === 1 ? "Start with " + picks[0].name : "Start with " + n + " teams",
      color: "#1f8948", text_color: "#ffffff", is_active: n > 0, is_visible: true,
    });
  }

  function start(zone) {
    if (!picks.length) return;
    tg.MainButton.showProgress();
    api("setup", { teams: picks, tz: zone }).then(function (s) {
      tg.MainButton.hideProgress();
      state = s;
      if (s.status !== "active") { setupMode = false; render(); return; }
      if (s.error) toast(s.error);
      haptic("success");
      doneView();
    }).catch(function (e) { tg.MainButton.hideProgress(); toast(e.message); haptic("error"); });
  }

  function doneView() {
    var s = state, lead = s.teams.length ? s.teams[0].name : "your team";
    var m = svg("svg", { viewBox: "0 0 76 76", class: "donemark", "aria-hidden": "true" });
    var disc = svg("circle", { cx: 38, cy: 38, r: 38, fill: "#1f8948" });
    var check = svg("path", { d: "M23 39l10 10 20-22", fill: "none", stroke: "#fff", "stroke-width": 6, "stroke-linecap": "round", "stroke-linejoin": "round", pathLength: 1, "stroke-dasharray": 1, "stroke-dashoffset": reduce ? 0 : 1 });
    m.appendChild(disc);
    m.appendChild(check);
    var more = el("button", { class: "txt", text: "Change times or teams", on: { click: function () { tick(); setupMode = false; stack = []; render(); } } });
    stack = [];
    app.replaceChildren(el("div", { class: "screen" }, [el("div", { class: "center" }, [m, el("h1", { text: "You’re all set" }),
      el("p", { text: "Your first report on " + lead + " lands here by " + s.window.end + ", " + city(s.tz) + " time." }), more])]));
    anim(m, { scale: [0.6, 1], opacity: [0, 1] }, { type: "spring", bounce: 0.3, visualDuration: 0.4 });
    if (M && !reduce) M.animate(check, { strokeDashoffset: [1, 0] }, { duration: 0.35, delay: 0.18, ease: EASE });
    mainAction = function () { tg.close(); };
    tg.MainButton.setParams({ text: "Close", color: "#1f8948", text_color: "#ffffff", is_active: true, is_visible: true });
  }

  function render() {
    var s = state;
    if (setupMode) return;
    if (s.status !== "active") { joinView(); chrome(); return; }
    if (!stack.length) {
      app.replaceChildren();
      stack.push(homePage());
      app.appendChild(stack[0].el);
    }
    if (!dragging) stack.forEach(function (p) { p.refresh(); });
    chrome();
  }

  function centerView(title, text, button) {
    stack = [];
    var s = el("div", { class: "screen" }, [el("div", { class: "center" }, [mark("mark"), el("h1", { text: title }), el("p", { text: text }), button])]);
    app.replaceChildren(s);
  }
  function joinView() {
    var s = state;
    var copy = {
      none: s.mode === "closed" ? ["Closed for now", "FutMorning isn’t taking new people right now."] : ["FutMorning", "Match reports for your teams, waiting in this chat when you wake up."],
      pending: ["Almost there", "You’ve asked to join. You’ll get a message in the chat once you’re approved."],
      declined: ["Not available", "Sorry, this bot isn’t open to new users."],
    }[s.status] || ["FutMorning", ""];
    var button = s.status === "none" && s.mode !== "closed"
      ? el("button", { class: "cta", text: s.mode === "open" ? "Join FutMorning" : "Ask to join", on: { click: function () { bump(); change("join", {}, null); } } }) : null;
    centerView(copy[0], copy[1], button);
  }

  // -------------------------------------------------------------- gestures --

  // swipe left to reveal Remove; a long or fast swipe removes outright
  function swipeable(row, slide, t) {
    var OPEN = -88;
    slide.addEventListener("pointerdown", function (e) {
      if (e.button > 0 || dragging) return;
      if (openRow && openRow.row !== row) closeOpen();
      var x0 = e.clientX, y0 = e.clientY, base = row._x || 0, mode = null, hist = [], x = base, armed = false, w = row.offsetWidth;
      function move(ev) {
        var dx = ev.clientX - x0, dy = ev.clientY - y0;
        if (!mode) {
          if (Math.abs(dx) < 10 && Math.abs(dy) < 10) return;
          mode = Math.abs(dx) > Math.abs(dy) ? "x" : "y";
          if (mode === "x") { try { slide.setPointerCapture(ev.pointerId); } catch (err) {} }
        }
        if (mode !== "x") return;
        x = base + dx;
        if (x > 0) x = rubber(x, w);
        if (M) M.animate(slide, { x: x }, NOW);
        hist.push([ev.timeStamp, x]);
        if (hist.length > 6) hist.shift();
        var nowArmed = x < -w * 0.6;
        if (nowArmed !== armed) { armed = nowArmed; bump("medium"); }
      }
      function up() {
        slide.removeEventListener("pointermove", move);
        slide.removeEventListener("pointerup", up);
        slide.removeEventListener("pointercancel", up);
        if (mode !== "x") { if (!mode && base) closeOpen(); return; }
        var v = velocity(hist), end = x + project(v);
        if (x < -w * 0.6) { anim(slide, { x: -w }, { type: "spring", bounce: 0, visualDuration: 0.25, velocity: v }); remove(t, row, true); return; }
        var to = end < OPEN / 2 ? OPEN : 0;
        row._x = to;
        openRow = to ? { row: row, slide: slide } : null;
        anim(slide, { x: to }, { type: "spring", bounce: v && Math.abs(v) > 600 ? 0.12 : 0, visualDuration: 0.35, velocity: v });
      }
      slide.addEventListener("pointermove", move);
      slide.addEventListener("pointerup", up);
      slide.addEventListener("pointercancel", up);
    });
  }
  function closeOpen() {
    if (!openRow) return;
    openRow.row._x = 0;
    anim(openRow.slide, { x: 0 });
    openRow = null;
  }
  document.addEventListener("pointerdown", function (e) { if (openRow && !openRow.row.contains(e.target)) closeOpen(); }, true);

  // drag a row by its handle; the others make room; it lands where it was dropped
  function dragRow(e, row, from) {
    if (e.button > 0) return;
    e.preventDefault();
    var handle = e.currentTarget;
    try { handle.setPointerCapture(e.pointerId); } catch (err) {}
    var rows = Array.prototype.slice.call(row.parentNode.querySelectorAll(".team"));
    var tops = rows.map(function (r) { return r.getBoundingClientRect().top; });
    var h = row.offsetHeight, y0 = e.clientY, to = from, lo = tops[0] - tops[from], hi = tops[rows.length - 1] - tops[from];
    var offs = rows.map(function () { return 0; });
    dragging = true;
    row.classList.add("lifted");
    anim(row, { scale: 1.03 });
    bump("light");
    function move(ev) {
      var dy = ev.clientY - y0;
      if (dy < lo) dy = lo - rubber(lo - dy, h);
      if (dy > hi) dy = hi + rubber(dy - hi, h);
      if (M) M.animate(row, { y: dy }, NOW); else row.style.transform = "translateY(" + dy + "px)";
      var t = Math.max(0, Math.min(rows.length - 1, Math.round(from + dy / h)));
      if (t === to) return;
      to = t;
      tick();
      rows.forEach(function (r, j) {
        if (j === from) return;
        var off = (from < to && j > from && j <= to) ? -h : (from > to && j >= to && j < from) ? h : 0;
        if (off !== offs[j]) { offs[j] = off; anim(r, { y: off }); }
      });
    }
    function up() {
      handle.removeEventListener("pointermove", move);
      handle.removeEventListener("pointerup", up);
      handle.removeEventListener("pointercancel", up);
      done(anim(row, { y: tops[to] - tops[from], scale: 1 }), function () {
        row.classList.remove("lifted");
        dragging = false;
        if (to !== from) reorder(from, to, true); else render();
      });
    }
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", up);
    handle.addEventListener("pointercancel", up);
  }

  // the window selector's thumb can be dragged, like iOS's segmented control
  function segDrag(seg, at) {
    seg.addEventListener("pointerdown", function (e) {
      var btn = e.target.closest("button");
      var buttons = Array.prototype.slice.call(seg.querySelectorAll("button"));
      if (!btn || at < 0 || buttons.indexOf(btn) !== at || e.button > 0) return;
      var thumb = seg.querySelector(".thumb"), w = (seg.clientWidth - 4) / 4, x0 = e.clientX, base = at * w, idx = at, moved = false;
      seg._dragged = false;
      try { seg.setPointerCapture(e.pointerId); } catch (err) {}
      anim(thumb, { scale: 0.95 });
      function move(ev) {
        var dx = ev.clientX - x0;
        if (!moved && Math.abs(dx) < 4) return;
        moved = seg._dragged = true;
        var x = base + dx, max = 3 * w;
        if (x < 0) x = -rubber(-x, w);
        if (x > max) x = max + rubber(x - max, w);
        if (M) M.animate(thumb, { x: x }, NOW);
        thumbX = x;
        var i = Math.max(0, Math.min(3, Math.round(x / w)));
        if (i !== idx) { idx = i; tick(); }
      }
      function up() {
        seg.removeEventListener("pointermove", move);
        seg.removeEventListener("pointerup", up);
        seg.removeEventListener("pointercancel", up);
        anim(thumb, { scale: 1, x: idx * w });
        thumbX = idx * w;
        if (moved && idx !== at) pickWindow(state.windows[idx], true);
        setTimeout(function () { seg._dragged = false; }, 0);
      }
      seg.addEventListener("pointermove", move);
      seg.addEventListener("pointerup", up);
      seg.addEventListener("pointercancel", up);
    });
  }

  // --------------------------------------------------------------- actions --

  function follow(t) {
    tick();
    change("follow", { id: t.id, name: t.name, leagueName: t.leagueName || "" }, "Following " + t.name).then(function (s) { if (s) haptic("success"); });
  }
  function remove(t, row, swiped) {
    var prev = state.teams.map(function (x) { return x.id; });
    if (openRow && openRow.row === row) openRow = null;
    if (!swiped) bump("medium");
    row.removeAttribute("data-key");
    row.style.minHeight = "0px";
    done(anim(row, { height: [row.offsetHeight, 0], opacity: [1, 0] }, { duration: 0.26, ease: EASE }), function () {
      state.teams = state.teams.filter(function (x) { return x.id !== t.id; });
      if (!state.teams.length) editing = false;
      render();
      api("unfollow", { id: t.id }).then(function (s) { state = s; render(); }).catch(function (e) { toast(e.message); reload(); });
      toast("Stopped following " + t.name, { label: "Undo", run: function () { undo(t, prev); } });
    });
  }
  function undo(t, prev) {
    tick();
    api("follow", { id: t.id, name: t.name, leagueName: t.leagueName || "" })
      .then(function () { return api("order", { ids: prev }); })
      .then(function (s) { state = s; render(); })
      .catch(function (e) { toast(e.message); reload(); });
  }
  function reorder(from, to, settled) {
    var teams = state.teams.slice(), x = teams.splice(from, 1)[0];
    teams.splice(to, 0, x);
    state.teams = teams; // move now, confirm after
    if (!settled) tick();
    render();
    if (!settled) {
      var b = stack[0] && stack[0].el.querySelector('[data-id="' + x.id + '"] .grab');
      if (b) b.focus();
    }
    change("order", { ids: teams.map(function (t) { return t.id; }) }, null);
  }
  function pickWindow(w, dragged) {
    if (w.start === state.window.start && w.end === state.window.end) return;
    if (!dragged) tick();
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

  function finish() {
    tg.MainButton.showProgress();
    api("done", {}).then(function () { haptic("success"); tg.close(); })
      .catch(function (e) { tg.MainButton.hideProgress(); toast(e.message); });
  }

  if (tg) {
    tg.MainButton.onClick(function () { if (mainAction) mainAction(); });
    try { tg.BackButton.onClick(pop); } catch (e) {}
  }
  document.addEventListener("keydown", function (e) { if (e.key === "Escape" && stack.length > 1) pop(); });

  if (!tg || !tg.initData) {
    centerView("Open in Telegram", "This page works inside the FutMorning bot: open the bot and tap Settings.", null);
    return;
  }
  api("state").then(function (s) {
    state = s;
    setupMode = needsSetup(s);
    if (setupMode) setupView(); else render();
  }).catch(function (e) { centerView("Couldn’t load", e.message, null); });
})();
`;
