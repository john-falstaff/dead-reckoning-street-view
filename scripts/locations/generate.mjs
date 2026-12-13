#!/usr/bin/env node
// Builds the pool of places to play.
//
// For each country: pick a random point inside it, ask Google's Street View metadata
// endpoint for the nearest official (car) panorama, keep it if it is inside the same
// country and not close to one we already have. Results are appended to
// out/locations.jsonl, so the script can be stopped and run again to carry on.
//
//   node scripts/locations/generate.mjs [--only GB,IE] [--scale 0.1] [--concurrency 16]
//   node scripts/locations/generate.mjs --sql      writes out/locations.sql from the JSONL
//
// With --urban it builds the separate "towns and cities" pool instead (out/urban.jsonl,
// out/urban.sql, source 'urban'): points are picked around populated places, weighted by
// population, and snapped to the nearest panorama within a few hundred metres.
//
// Needs the server key in the keyring (service dead-reckoning, key maps-server-key) or in
// MAPS_SERVER_KEY. Reads cache/ne_50m_admin_0_countries.geojson (Natural Earth, public
// domain) and cache/cities5000.txt (GeoNames, CC BY 4.0).

import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NAMES, TARGETS } from './countries.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const CACHE = join(here, 'cache');
const OUT = join(here, 'out');
mkdirSync(OUT, { recursive: true });

const args = process.argv.slice(2);
const flag = name => args.includes('--' + name);
const URBAN = flag('urban');
const NAME = URBAN ? 'urban' : 'locations';
const JSONL = join(OUT, NAME + '.jsonl');
const opt = (name, dflt) => {
  const i = args.indexOf('--' + name);
  return i >= 0 ? args[i + 1] : dflt;
};

/* ---------- Geometry ---------- */

const rad = d => (d * Math.PI) / 180;
function haversineKm(a, b) {
  const dLa = rad(b[0] - a[0]);
  const dLo = rad(b[1] - a[1]);
  const x = Math.sin(dLa / 2) ** 2 + Math.cos(rad(a[0])) * Math.cos(rad(b[0])) * Math.sin(dLo / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.min(1, Math.sqrt(x)));
}

function inRing(lng, lat, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    if (yi > lat !== yj > lat && lng < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

const inPolygon = (lng, lat, poly) => inRing(lng, lat, poly[0]) && !poly.slice(1).some(h => inRing(lng, lat, h));

function bbox(ring) {
  let [w, s, e, n] = [180, 90, -180, -90];
  for (const [x, y] of ring) {
    w = Math.min(w, x);
    e = Math.max(e, x);
    s = Math.min(s, y);
    n = Math.max(n, y);
  }
  return [w, s, e, n];
}

/** Rough area, good enough for choosing which polygon of a country to sample. */
function ringArea(ring) {
  let a = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) a += (ring[j][0] + ring[i][0]) * (ring[j][1] - ring[i][1]);
  const lat = ring.reduce((s, p) => s + p[1], 0) / ring.length;
  return Math.abs(a / 2) * Math.cos(rad(lat));
}

function loadCountries() {
  const g = JSON.parse(readFileSync(join(CACHE, 'ne_50m_admin_0_countries.geojson'), 'utf8'));
  const out = new Map();
  for (const f of g.features) {
    const iso = f.properties.ISO_A2_EH !== '-99' ? f.properties.ISO_A2_EH : f.properties.ISO_A2;
    if (!TARGETS[iso]) continue;
    const polys = f.geometry.type === 'Polygon' ? [f.geometry.coordinates] : f.geometry.coordinates;
    const entry = out.get(iso) ?? { iso, name: NAMES[iso] ?? f.properties.NAME, continent: f.properties.CONTINENT, polys: [] };
    for (const p of polys) entry.polys.push({ rings: p, box: bbox(p[0]), area: ringArea(p[0]) });
    out.set(iso, entry);
  }
  for (const c of out.values()) c.totalArea = c.polys.reduce((s, p) => s + p.area, 0);
  return out;
}

function randomPointIn(country) {
  for (let tries = 0; tries < 1000; tries++) {
    let r = Math.random() * country.totalArea;
    let poly = country.polys[0];
    for (const p of country.polys) if ((r -= p.area) <= 0) {
      poly = p;
      break;
    }
    const [w, s, e, n] = poly.box;
    const lat = s + Math.random() * (n - s);
    if (Math.random() > Math.cos(rad(lat))) continue; // equal-area sampling
    const lng = w + Math.random() * (e - w);
    if (inPolygon(lng, lat, poly.rings)) return [lat, lng];
  }
  return null;
}

const insideCountry = (country, lat, lng) => country.polys.some(p => {
  const [w, s, e, n] = p.box;
  return lng >= w - 0.01 && lng <= e + 0.01 && lat >= s - 0.01 && lat <= n + 0.01 && inPolygon(lng, lat, p.rings);
});

/* ---------- Place names ---------- */

// Neighbourhoods, historical, abandoned and destroyed places make poor names and anchors.
const SKIP_CODES = new Set(['PPLX', 'PPLH', 'PPLQ', 'PPLW', 'PPLCH']);

function loadCities() {
  const grid = new Map();
  const byCountry = new Map();
  for (const line of readFileSync(join(CACHE, 'cities5000.txt'), 'utf8').split('\n')) {
    const c = line.split('\t');
    if (c.length < 15 || SKIP_CODES.has(c[7])) continue;
    const city = { name: c[1] || c[2], lat: +c[4], lng: +c[5], pop: +c[14], country: c[8] };
    const key = `${Math.floor(city.lat)}:${Math.floor(city.lng)}`;
    (grid.get(key) ?? grid.set(key, []).get(key)).push(city);
    (byCountry.get(city.country) ?? byCountry.set(city.country, []).get(city.country)).push(city);
  }
  grid.byCountry = byCountry;
  return grid;
}

/** Towns and cities of a country to sample around, weighted towards bigger places. */
function anchorsFor(cities, iso) {
  const all = cities.byCountry.get(iso) ?? [];
  const big = all.filter(c => c.pop >= 10000);
  const list = (big.length ? big : all).map(c => ({ ...c, w: Math.pow(Math.max(c.pop, 1000), 0.6) }));
  const total = list.reduce((a, c) => a + c.w, 0);
  return { list, total };
}

function randomPointNear(anchors) {
  if (!anchors.list.length) return null;
  let r = Math.random() * anchors.total;
  let city = anchors.list[0];
  for (const c of anchors.list) if ((r -= c.w) <= 0) {
    city = c;
    break;
  }
  // Bigger places spread further: about 1 km for a small town, up to 6 km for a big city.
  const radiusKm = Math.min(6, 0.8 + Math.sqrt(city.pop) / 500);
  const d = radiusKm * Math.sqrt(Math.random());
  const a = Math.random() * 2 * Math.PI;
  const lat = city.lat + (d / 111.2) * Math.cos(a);
  const lng = city.lng + ((d / 111.2) * Math.sin(a)) / Math.max(0.2, Math.cos(rad(city.lat)));
  return [lat, lng];
}

function label(grid, country, lat, lng) {
  let best = null;
  for (let dy = -3; dy <= 3; dy++)
    for (let dx = -3; dx <= 3; dx++)
      for (const c of grid.get(`${Math.floor(lat) + dy}:${Math.floor(lng) + dx}`) ?? []) {
        const d = haversineKm([lat, lng], [c.lat, c.lng]);
        if (!best || d < best.d) best = { c, d };
      }
  if (!best || best.d > 300) return `Somewhere in ${country.name}`;
  if (best.d <= 20) return `Near ${best.c.name}, ${country.name}`;
  return `${Math.round(best.d)} km from ${best.c.name}, ${country.name}`;
}

/* ---------- Google ---------- */

function serverKey() {
  if (process.env.MAPS_SERVER_KEY) return process.env.MAPS_SERVER_KEY;
  try {
    return execFileSync('secret-tool', ['lookup', 'service', 'dead-reckoning', 'key', 'maps-server-key'], { encoding: 'utf8' }).trim();
  } catch {
    return '';
  }
}

let requests = 0;
async function metadata(key, lat, lng, radius) {
  const u = new URL('https://maps.googleapis.com/maps/api/streetview/metadata');
  u.search = new URLSearchParams({ location: `${lat.toFixed(6)},${lng.toFixed(6)}`, radius: String(radius), source: 'google', key }).toString();
  for (let attempt = 0; attempt < 4; attempt++) {
    requests++;
    try {
      const res = await fetch(u, { signal: AbortSignal.timeout(10000) });
      const data = await res.json();
      if (data.status === 'OVER_QUERY_LIMIT') {
        await new Promise(r => setTimeout(r, 2000 * (attempt + 1)));
        continue;
      }
      if (data.status === 'REQUEST_DENIED') throw new Error('Google refused the key: ' + (data.error_message || ''));
      return data;
    } catch (e) {
      if (String(e).includes('refused the key')) throw e;
      await new Promise(r => setTimeout(r, 1000 * (attempt + 1)));
    }
  }
  return { status: 'ERROR' };
}

/* ---------- Main ---------- */

function readExisting() {
  if (!existsSync(JSONL)) return [];
  return readFileSync(JSONL, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
}

async function generate() {
  const key = serverKey();
  if (!key) throw new Error('No server key: store it in the keyring or set MAPS_SERVER_KEY.');
  const countries = loadCountries();
  const cities = loadCities();
  const scale = Number(opt('scale', '1'));
  const only = opt('only', '')?.split(',').filter(Boolean);
  const concurrency = Number(opt('concurrency', '16'));
  const have = readExisting();
  const seen = new Set(have.map(l => l.pano));
  const byCountry = new Map();
  for (const l of have) (byCountry.get(l.country) ?? byCountry.set(l.country, []).get(l.country)).push(l);

  const missing = Object.keys(TARGETS).filter(iso => !countries.has(iso));
  if (missing.length) console.warn('No outline for:', missing.join(', '));

  const jobs = [...countries.values()].filter(c => !only?.length || only.includes(c.iso));
  const report = [];
  for (const country of jobs) {
    // The towns-and-cities pool is smaller: about 30% of each country's share, at most 600.
    const base = URBAN ? Math.min(600, Math.max(5, Math.round(TARGETS[country.iso] * 0.3))) : TARGETS[country.iso];
    const target = Math.max(1, Math.round(base * scale));
    const anchors = URBAN ? anchorsFor(cities, country.iso) : null;
    const mine = byCountry.get(country.iso) ?? [];
    let tries = 0;
    const maxTries = Math.max(60, target * 10);
    const started = mine.length;
    // Nearby duplicates make for repetitive games: keep places at least this far apart.
    const minGapKm = URBAN ? 0.3 : Math.min(5, Math.sqrt(country.totalArea * 12300 / target) / 4);
    const radii = URBAN ? [150, 400] : [2000, 20000];
    async function worker() {
      while (mine.length < target && tries < maxTries) {
        tries++;
        const p = URBAN ? randomPointNear(anchors) : randomPointIn(country);
        if (!p) break;
        let m = await metadata(key, p[0], p[1], radii[0]);
        if (m.status !== 'OK') m = await metadata(key, p[0], p[1], radii[1]);
        if (m.status !== 'OK' || !m.pano_id || !m.location) continue;
        if (!/Google/.test(m.copyright || '') || seen.has(m.pano_id)) continue;
        const { lat, lng } = m.location;
        if (!insideCountry(country, lat, lng)) continue;
        if (mine.some(o => haversineKm([o.lat, o.lng], [lat, lng]) < minGapKm)) continue;
        if (mine.length >= target) break;
        const loc = {
          pano: m.pano_id,
          lat: Math.round(lat * 1e6) / 1e6,
          lng: Math.round(lng * 1e6) / 1e6,
          heading: Math.floor(Math.random() * 360),
          country: country.iso,
          continent: country.continent,
          place: label(cities, country, lat, lng),
          date: m.date || null,
        };
        seen.add(loc.pano);
        mine.push(loc);
        appendFileSync(JSONL, JSON.stringify(loc) + '\n');
      }
    }
    await Promise.all(Array.from({ length: concurrency }, worker));
    byCountry.set(country.iso, mine);
    const line = `${country.iso} ${country.name}: ${mine.length}/${target} (+${mine.length - started}, ${tries} points tried)`;
    report.push(line);
    console.log(line, `· ${requests} requests so far`);
  }
  console.log(`\nDone. ${requests} metadata requests.`);
  const short = report.filter(l => {
    const [got, want] = l.split(': ')[1].split(' ')[0].split('/').map(Number);
    return got < want * 0.8;
  });
  if (short.length) console.log('Short of target:\n' + short.join('\n'));
}

function sql() {
  const rows = readExisting();
  const q = s => (s == null ? 'NULL' : "'" + String(s).replace(/'/g, "''") + "'");
  const now = Date.now();
  const parts = ['-- Generated by scripts/locations/generate.mjs --sql'];
  for (let i = 0; i < rows.length; i += 200) {
    const chunk = rows.slice(i, i + 200);
    parts.push(
      'INSERT OR IGNORE INTO locations (pano, lat, lng, heading, country, continent, place, source, added_at) VALUES\n' +
        chunk.map(l => `(${q(l.pano)},${l.lat},${l.lng},${l.heading},${q(l.country)},${q(l.continent)},${q(l.place)},'${URBAN ? 'urban' : 'generated'}',${now})`).join(',\n') +
        ';',
    );
  }
  writeFileSync(join(OUT, NAME + '.sql'), parts.join('\n') + '\n');
  const counts = {};
  for (const l of rows) counts[l.continent] = (counts[l.continent] ?? 0) + 1;
  console.log(`Wrote ${rows.length} places to out/${NAME}.sql`, counts);
}

function check() {
  const countries = loadCountries();
  const cities = loadCities();
  const total = Object.values(TARGETS).reduce((a, b) => a + b, 0);
  console.log(`${countries.size} countries, ${total} places wanted`);
  for (const iso of ['GB', 'FR', 'US', 'AU', 'MC', 'JP']) {
    const c = countries.get(iso);
    const p = randomPointIn(c);
    console.log(iso, c.name, c.continent, p.map(x => x.toFixed(3)).join(','), '→', label(cities, c, p[0], p[1]), insideCountry(c, p[0], p[1]));
  }
}

if (flag('sql')) sql();
else if (flag('check')) check();
else await generate();
