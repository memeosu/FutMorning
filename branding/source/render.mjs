import { chromium } from "playwright";
import { ball } from "./ball.mjs";

const sky = (id, h, hz) => `<linearGradient id="${id}" x1="0" y1="0" x2="0" y2="${hz}" gradientUnits="userSpaceOnUse">
  <stop offset="0" stop-color="#fff6e2"/><stop offset=".62" stop-color="#ffe3a3"/><stop offset="1" stop-color="#ffc85c"/></linearGradient>`;
function field(w, h, hz, vpY, n, id) {
  // mown stripes in perspective, converging on a point above the horizon
  let s = "";
  const span = w * 3, x0 = w / 2 - span / 2, step = span / n;
  for (let i = 0; i < n; i++) {
    const a = x0 + i * step, b = a + step;
    const t = (hz - vpY) / (h - vpY); // where the stripe meets the horizon
    const ax = w / 2 + (a - w / 2) * t, bx = w / 2 + (b - w / 2) * t;
    s += `<polygon points="${ax},${hz} ${bx},${hz} ${b},${h} ${a},${h}" fill="${i % 2 ? "#2a9d58" : "#1f8a4a"}"/>`;
  }
  return `<defs><linearGradient id="${id}f" x1="0" y1="${hz}" x2="0" y2="${h}" gradientUnits="userSpaceOnUse">
    <stop offset="0" stop-color="#ffd36e" stop-opacity=".35"/><stop offset=".25" stop-color="#000" stop-opacity="0"/><stop offset="1" stop-color="#0b3a1d" stop-opacity=".35"/></linearGradient></defs>
    <g>${s}</g><rect x="0" y="${hz}" width="${w}" height="${h - hz}" fill="url(#${id}f)"/>
    <rect x="0" y="${hz}" width="${w}" height="1.5" fill="#fff3c4" opacity=".7"/>`;
}

function icon(size = 640) {
  const hz = 432, cx = 320, cy = 318, r = 172;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 640 640">
  <defs>${sky("sky", 640, hz)}
    <radialGradient id="glow" cx="${cx}" cy="${cy}" r="300" gradientUnits="userSpaceOnUse">
      <stop offset="0" stop-color="#fff2b8" stop-opacity=".95"/><stop offset=".45" stop-color="#ffd877" stop-opacity=".55"/><stop offset="1" stop-color="#ffc85c" stop-opacity="0"/></radialGradient>
  </defs>
  <rect width="640" height="640" fill="url(#sky)"/>
  <circle cx="${cx}" cy="${cy}" r="300" fill="url(#glow)"/>
  ${ball(cx, cy, r, "b")}
  ${field(640, 640, hz, 120, 14, "i")}
  </svg>`;
}

function phone() {
  // a Telegram chat at 7am: the full-time card and the highlights, nothing else
  return `
  <div class="phone"><div class="screen">
    <div class="island"></div>
    <div class="status"><b>7:02</b></div>
    <div class="chathead">
      <div class="av">${icon(30).replace(/width="30" height="30"/, 'width="30" height="30"')}</div>
      <div><div class="nm">FutMorning</div><div class="sb">bot</div></div>
    </div>
    <div class="chat">
      <div class="day">Today</div>
      <div class="bubble card">
        <div class="mc">
          <div class="ft">Full time · LaLiga</div>
          <div class="sc"><span class="tm"><i style="background:#f5f2ea;box-shadow:inset 0 0 0 2px #d9b84a"></i>Real Madrid</span><b>2 – 1</b></div>
          <div class="sc dim"><span class="tm"><i style="background:linear-gradient(90deg,#a50044 50%,#004d98 50%)"></i>Barcelona</span><b></b></div>
          <div class="bars"><span style="width:62%"></span><span style="width:44%"></span></div>
        </div>
        <div class="meta">6:58</div>
      </div>
      <div class="bubble vid">
        <div class="thumb"><div class="play"></div><span>4:12</span></div>
        <div class="cap">Highlights</div>
        <div class="meta">6:58</div>
      </div>
    </div>
  </div></div>`;
}

function banner() {
  const hz = 318;
  return `<!doctype html><html><head><style>
  *{box-sizing:border-box;margin:0}
  body{width:640px;height:360px;overflow:hidden;font-family:Inter,sans-serif;color:#11170e;-webkit-font-smoothing:antialiased}
  .bg{position:absolute;inset:0}
  .copy{position:absolute;left:40px;top:0;bottom:30px;width:300px;display:flex;flex-direction:column;justify-content:center}
  .brand{display:flex;align-items:center;gap:12px}
  .brand .mk{width:48px;height:48px;border-radius:50%;overflow:hidden;box-shadow:0 2px 6px rgba(80,50,0,.18),0 0 0 1px rgba(255,255,255,.6)}
  h1{font-family:"Inter Display",Inter,sans-serif;font-size:38px;line-height:1;font-weight:700;letter-spacing:-.035em}
  p{margin-top:16px;font-size:17px;line-height:23px;letter-spacing:-.015em;color:#3b3a2c;max-width:250px}
  p b{color:#11170e;font-weight:600}
  .phone{position:absolute;left:372px;top:34px;width:228px;height:400px;border-radius:40px;background:#16170f;padding:7px;
    box-shadow:0 30px 60px -20px rgba(60,40,0,.45),0 10px 20px -10px rgba(60,40,0,.3),inset 0 0 0 1.5px #3a3a32}
  .screen{position:relative;height:100%;border-radius:33px;overflow:hidden;background:#d7e4c8}
  .island{position:absolute;top:8px;left:50%;width:64px;height:19px;margin-left:-32px;border-radius:12px;background:#000;z-index:3}
  .status{position:absolute;top:9px;left:22px;font-size:11px;z-index:3}
  .chathead{position:absolute;top:0;left:0;right:0;padding:36px 12px 8px;display:flex;align-items:center;gap:8px;background:rgba(250,250,247,.86);border-bottom:.5px solid rgba(0,0,0,.12);z-index:2}
  .av{width:30px;height:30px;border-radius:50%;overflow:hidden;flex:none}
  .nm{font-size:12.5px;font-weight:600;letter-spacing:-.01em}.sb{font-size:10.5px;color:#7b7d76}
  .chat{position:absolute;top:84px;left:0;right:0;padding:0 10px;display:flex;flex-direction:column;gap:7px}
  .day{align-self:center;font-size:10px;font-weight:600;color:#fff;background:rgba(60,90,50,.38);padding:2px 8px;border-radius:9px;margin-bottom:2px}
  .bubble{position:relative;background:#fff;border-radius:16px 16px 16px 5px;padding:4px;width:184px;box-shadow:0 1px 1px rgba(0,0,0,.08)}
  .mc{border-radius:12px;background:linear-gradient(160deg,#21804a,#165f36);color:#fff;padding:11px 11px 12px}
  .ft{font-size:9.5px;font-weight:600;letter-spacing:.02em;color:#bfe8cc;margin-bottom:9px}
  .sc{display:flex;justify-content:space-between;align-items:center;font-size:12.5px;font-weight:600;letter-spacing:-.01em}
  .sc b{font-size:17px;letter-spacing:-.02em;font-variant-numeric:tabular-nums;margin-top:12px}
  .sc.dim{margin-top:-6px;color:#e3f3e8}
  .tm{display:flex;align-items:center;gap:7px}.tm i{width:14px;height:14px;border-radius:50%;display:block}
  .sc:first-of-type{align-items:flex-start}
  .bars{margin-top:11px;display:flex;flex-direction:column;gap:5px}.bars span{height:4px;border-radius:3px;background:rgba(255,255,255,.28)}
  .meta{position:absolute;right:9px;bottom:6px;font-size:9px;color:#9a9c93}
  .card .meta{color:#cfe9d7;bottom:9px;right:11px}
  .thumb{position:relative;height:96px;border-radius:12px;overflow:hidden;background:
    repeating-linear-gradient(100deg,#2c9a57 0 22px,#238a4b 22px 44px)}
  .thumb:after{content:"";position:absolute;left:-10%;right:-10%;top:42%;height:60%;border:1.5px solid rgba(255,255,255,.45);border-radius:50%}
  .play{position:absolute;left:50%;top:50%;width:34px;height:34px;margin:-17px 0 0 -17px;border-radius:50%;background:rgba(0,0,0,.42);z-index:1;-webkit-backdrop-filter:blur(6px);backdrop-filter:blur(6px)}
  .play:after{content:"";position:absolute;left:13px;top:10px;border-left:11px solid #fff;border-top:7px solid transparent;border-bottom:7px solid transparent}
  .thumb span{position:absolute;left:7px;top:7px;font-size:9.5px;font-weight:600;color:#fff;background:rgba(0,0,0,.4);padding:1px 5px;border-radius:6px;z-index:1}
  .cap{font-size:12px;font-weight:600;padding:6px 6px 4px;letter-spacing:-.01em}
  </style></head><body>
  <svg class="bg" width="640" height="360" viewBox="0 0 640 360"><defs>${sky("sky2", 360, hz)}
    <radialGradient id="g2" cx="486" cy="${hz}" r="260" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="#fff1b0" stop-opacity=".9"/><stop offset="1" stop-color="#ffd877" stop-opacity="0"/></radialGradient></defs>
    <rect width="640" height="360" fill="url(#sky2)"/><circle cx="486" cy="${hz}" r="260" fill="url(#g2)"/>
    ${field(640, 360, hz, -900, 12, "d")}
  </svg>
  <div class="copy">
    <div class="brand"><div class="mk">${icon(48)}</div><h1>FutMorning</h1></div>
    <p>Your teams’ <b>match reports and highlights</b>, waiting in Telegram when you wake up.</p>
  </div>
  ${phone()}
  </body></html>`;
}

const b = await chromium.launch();
const p = await b.newPage({ viewport: { width: 640, height: 640 }, deviceScaleFactor: 2 });
await p.setContent(`<html><body style="margin:0">${icon(640)}</body></html>`);
await p.screenshot({ path: "icon@2x.png" /* resize to 640x640 */, clip: { x: 0, y: 0, width: 640, height: 640 } });
await p.setViewportSize({ width: 640, height: 360 });
await p.setContent(banner());
await p.waitForTimeout(300);
await p.screenshot({ path: "banner@2x.png" /* resize to 640x360 */, clip: { x: 0, y: 0, width: 640, height: 360 } });
await b.close();
