// Builds public/world.svg from Natural Earth's 50m land (public domain): the coastline for the chart on the home screen.
// Usage: node scripts/chart/world-svg.mjs path/to/ne_50m_land.geojson
// (from https://github.com/nvkelso/natural-earth-vector, geojson/ne_50m_land.geojson)
import { readFileSync, writeFileSync } from 'node:fs';
const TOLERANCE = 0.15; // degrees
const MIN_AREA = 0.4; // square degrees: smaller islands are dropped
const g = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const dist = (p, a, b) => {
  const dx = b[0] - a[0], dy = b[1] - a[1], l = dx * dx + dy * dy;
  const t = l ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l)) : 0;
  return Math.hypot(p[0] - a[0] - t * dx, p[1] - a[1] - t * dy);
};
const simplify = pts => {
  const keep = new Uint8Array(pts.length); keep[0] = keep[pts.length - 1] = 1;
  const stack = [[0, pts.length - 1]];
  while (stack.length) {
    const [i, j] = stack.pop(); let worst = 0, at = -1;
    for (let k = i + 1; k < j; k++) { const d = dist(pts[k], pts[i], pts[j]); if (d > worst) { worst = d; at = k; } }
    if (worst > TOLERANCE) { keep[at] = 1; stack.push([i, at], [at, j]); }
  }
  return pts.filter((_, k) => keep[k]);
};
const area = r => Math.abs(r.reduce((a, p, i) => a + p[0] * r[(i + 1) % r.length][1] - r[(i + 1) % r.length][0] * p[1], 0) / 2);
const n = v => String(Math.round(v * 10) / 10);
let d = '', rings = 0, points = 0;
for (const f of g.features) {
  const polys = f.geometry.type === 'Polygon' ? [f.geometry.coordinates] : f.geometry.coordinates;
  for (const poly of polys) for (const ring of poly) {
    if (area(ring) < MIN_AREA) continue;
    const s = simplify(ring);
    if (s.length < 4) continue;
    rings++; points += s.length;
    d += 'M' + s.slice(0, -1).map(p => `${n(p[0])} ${n(-p[1])}`).join('L') + 'Z';
  }
}
// x is longitude, y is minus latitude. Used with <use href="/world.svg#land">, which takes its fill from the page.
writeFileSync(new URL('../../public/world.svg', import.meta.url), `<svg xmlns="http://www.w3.org/2000/svg" viewBox="-180 -90 360 180"><path id="land" d="${d}"/></svg>\n`);
console.log(rings, 'rings', points, 'points');
