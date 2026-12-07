// A classic football as SVG: a central pentagon, five clipped outer pentagons, hexagon seams.
export function ball(cx, cy, r, id) {
  const P = (a, d) => [cx + r * d * Math.cos(a * Math.PI / 180), cy + r * d * Math.sin(a * Math.PI / 180)];
  const pent = (c, q, rot) => [0, 1, 2, 3, 4].map((j) => { const a = rot + 72 * j; return [c[0] + r * q * Math.cos(a * Math.PI / 180), c[1] + r * q * Math.sin(a * Math.PI / 180)]; });
  const pts = (ps) => ps.map((p) => p.map((v) => v.toFixed(2)).join(",")).join(" ");
  const p0 = 0.33, q = 0.30, d = 0.98;
  const core = pent([cx, cy], p0, -90);
  const outs = [0, 1, 2, 3, 4].map((k) => { const a = -90 + 72 * k; return pent(P(a, d), q, a + 180); });
  let seams = "";
  for (let k = 0; k < 5; k++) {
    const o = outs[k], n = outs[(k + 1) % 5];
    seams += `<line x1="${core[k][0]}" y1="${core[k][1]}" x2="${o[0][0]}" y2="${o[0][1]}"/>`;
    // pentagon k's vertex towards k+1 is index 4 (rotating from inward vertex); neighbour's towards k is index 1
    seams += `<line x1="${o[4][0]}" y1="${o[4][1]}" x2="${n[1][0]}" y2="${n[1][1]}"/>`;
  }
  const sw = r * 0.05;
  return `
  <defs>
    <clipPath id="${id}c"><circle cx="${cx}" cy="${cy}" r="${r}"/></clipPath>
    <radialGradient id="${id}s" cx="${cx - r * 0.35}" cy="${cy - r * 0.4}" r="${r * 1.55}" gradientUnits="userSpaceOnUse">
      <stop offset="0" stop-color="#fff" stop-opacity="0"/><stop offset=".55" stop-color="#e9e4d8" stop-opacity=".25"/><stop offset="1" stop-color="#8f876f" stop-opacity=".65"/>
    </radialGradient>
  </defs>
  <g clip-path="url(#${id}c)">
    <circle cx="${cx}" cy="${cy}" r="${r}" fill="#fffdf7"/>
    <circle cx="${cx}" cy="${cy}" r="${r}" fill="url(#${id}s)"/>
    <polygon points="${pts(core)}" fill="#14190f"/>
    ${outs.map((o) => `<polygon points="${pts(o)}" fill="#14190f"/>`).join("")}
    <g stroke="#14190f" stroke-width="${sw}" stroke-linecap="round">${seams}</g>
  </g>`;
}
