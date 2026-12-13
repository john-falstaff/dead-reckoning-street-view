import type { LatLng, RoundView } from '../shared/game';
import { onTheme, theme, type Theme } from './theme';
import { plotMark } from './ui';

interface Libs {
  sv: google.maps.StreetViewLibrary;
  maps: google.maps.MapsLibrary;
  core: google.maps.CoreLibrary;
}

let libs: Libs | null = null;
let loading: Promise<Libs> | null = null;
let authFailed: ((msg: string) => void) | null = null;

export function onMapsAuthFailure(fn: (msg: string) => void): void {
  authFailed = fn;
}

export function loadGoogle(key: string): Promise<Libs> {
  if (libs) return Promise.resolve(libs);
  if (loading) return loading;
  if (!key) return Promise.reject(new Error('The Google Maps key is not set up on the server yet.'));
  loading = new Promise<Libs>((resolve, reject) => {
    const w = window as unknown as Record<string, unknown>;
    const timer = setTimeout(() => reject(new Error('Google Maps took too long to load.')), 20000);
    w.gm_authFailure = () => authFailed?.('Google rejected the Maps key. It may be restricted to a different address, or billing may be off.');
    w.__gmReady = async () => {
      try {
        const [sv, maps, core] = await Promise.all([
          google.maps.importLibrary('streetView') as Promise<google.maps.StreetViewLibrary>,
          google.maps.importLibrary('maps') as Promise<google.maps.MapsLibrary>,
          google.maps.importLibrary('core') as Promise<google.maps.CoreLibrary>,
        ]);
        clearTimeout(timer);
        libs = { sv, maps, core };
        resolve(libs);
      } catch (e) {
        clearTimeout(timer);
        reject(e);
      }
    };
    const s = document.createElement('script');
    s.src = `https://maps.googleapis.com/maps/api/js?key=${encodeURIComponent(key)}&v=weekly&language=en&loading=async&callback=__gmReady`;
    s.async = true;
    s.onerror = () => {
      clearTimeout(timer);
      reject(new Error('Google Maps did not load. Check your connection.'));
    };
    document.head.append(s);
  });
  loading.catch(() => {
    loading = null;
  });
  return loading;
}

/* ---------- Street View ---------- */

let pano: google.maps.StreetViewPanorama | null = null;
let current: { pano: string; heading: number } | null = null;
let shownKey = '';

async function findNear(L: Libs, hint: LatLng): Promise<string | null> {
  const service = new L.sv.StreetViewService();
  const source = L.sv.StreetViewSource.GOOGLE ?? L.sv.StreetViewSource.OUTDOOR;
  for (const [radius, pref] of [
    [1000, L.sv.StreetViewPreference.NEAREST],
    [5000, L.sv.StreetViewPreference.BEST],
  ] as const) {
    try {
      const r = await service.getPanorama({ location: { lat: hint[0], lng: hint[1] }, radius, preference: pref, sources: [source] });
      if (r.data.location?.pano) return r.data.location.pano;
    } catch {
      // nothing within this radius
    }
  }
  return null;
}

/**
 * Street View measures its box when it is created. Created in a hidden or zero-sized box, it
 * keeps a wrong size even after the box appears (seen on a Pixel 8 as a small square in the
 * corner). Tell it to measure again whenever the box might have changed.
 */
export function fitPano(): void {
  if (!pano || !libs) return;
  const p = pano;
  const L = libs;
  requestAnimationFrame(() => {
    L.core.event.trigger(p, 'resize');
    viewChanged();
  });
}

let watching = false;
function watchSize(el: HTMLElement): void {
  if (watching) return;
  watching = true;
  if ('ResizeObserver' in window) new ResizeObserver(() => fitPano()).observe(el);
  window.addEventListener('resize', fitPano);
  window.addEventListener('orientationchange', () => setTimeout(fitPano, 300));
  window.addEventListener('pageshow', fitPano);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      fitPano();
      setTimeout(fitPano, 500);
    }
  });
}

/** Waits until the element has a size, for at most about a second. */
async function sized(el: HTMLElement): Promise<void> {
  for (let i = 0; i < 60 && (el.clientWidth === 0 || el.clientHeight === 0); i++) {
    await new Promise(r => requestAnimationFrame(r));
  }
}

/** Shows a round's panorama. Returns false if there is no Street View there. Showing the same round twice keeps where the player has walked to. */
export async function showRound(el: HTMLElement, view: RoundView, key: string): Promise<boolean> {
  const id = `${key}:${view.round}`;
  if (id === shownKey && pano) {
    fitPano();
    return true;
  }
  const L = libs!;
  const panoId = view.pano ?? (view.hint ? await findNear(L, view.hint) : null);
  if (!panoId) return false;
  current = { pano: panoId, heading: view.heading };
  shownKey = id;
  const pov = { heading: view.heading, pitch: 0 };
  watchSize(el);
  panoEl = el;
  await sized(el);
  if (!pano) {
    pano = new L.sv.StreetViewPanorama(el, {
      pano: panoId,
      pov,
      zoom: 0,
      addressControl: false,
      showRoadLabels: false,
      fullscreenControl: false,
      motionTracking: false,
      motionTrackingControl: false,
      enableCloseButton: false,
      zoomControl: false,
      panControl: false,
      linksControl: true,
      clickToGo: true,
      imageDateControl: false,
    });
    const p = pano;
    p.addListener('pov_changed', () => viewChanged());
    p.addListener('zoom_changed', () => viewChanged());
  } else {
    pano.setPano(panoId);
    pano.setPov(pov);
    pano.setZoom(0);
  }
  viewChanged();
  fitPano();
  setTimeout(fitPano, 400);
  return true;
}

export interface ViewInfo {
  /** Compass heading of the centre of the view, degrees, 0 is north. */
  heading: number;
  /** Street View's focal length in CSS pixels: a direction d degrees right of centre is f·tan(d) pixels right of centre. */
  focal: number;
}

let viewHandler: ((v: ViewInfo) => void) | null = null;
let panoEl: HTMLElement | null = null;

/** Called whenever the view turns, zooms or changes size. */
export function onView(fn: (v: ViewInfo) => void): void {
  viewHandler = fn;
}

/**
 * How Street View frames a view, measured in Chrome: zoom z asks for 180/2^z degrees across,
 * but it never shows more than about 90 degrees top to bottom. On a portrait phone that second
 * limit wins at normal zoom, so about 50 degrees fit across the screen.
 */
function focalLength(w: number, h: number, zoom: number): number {
  const across = 180 / Math.pow(2, zoom);
  const fromWidth = across >= 179 ? 0 : w / 2 / Math.tan((across / 2) * (Math.PI / 180));
  const fromHeight = h / 2; // tan(45°) = 1
  return Math.max(fromWidth, fromHeight);
}

function viewChanged(): void {
  if (!pano || !viewHandler) return;
  const el = panoEl;
  if (!el) return;
  viewHandler({ heading: pano.getPov().heading ?? 0, focal: focalLength(el.clientWidth, el.clientHeight, pano.getZoom() ?? 0) });
}

/** Turn to face north, keeping the same tilt. */
export function faceNorth(): void {
  if (!pano) return;
  pano.setPov({ heading: 0, pitch: pano.getPov().pitch ?? 0 });
}

export function backToStart(): void {
  if (!pano || !current) return;
  pano.setPano(current.pano);
  pano.setPov({ heading: current.heading, pitch: 0 });
  pano.setZoom(0);
  fitPano();
}

export function forgetRound(): void {
  shownKey = '';
}

/* ---------- The guessing map ---------- */

/**
 * What the map leaves out. Roads, road names and place names are how players find the place:
 * the chart styles below change their colours, and must never hide them.
 */
const LEFT_OUT: google.maps.MapTypeStyle[] = [
  { featureType: 'poi', stylers: [{ visibility: 'off' }] },
  { featureType: 'transit', stylers: [{ visibility: 'off' }] },
  { featureType: 'road', elementType: 'labels.icon', stylers: [{ visibility: 'off' }] },
  { featureType: 'administrative.neighborhood', stylers: [{ visibility: 'off' }] },
  { featureType: 'administrative.land_parcel', stylers: [{ visibility: 'off' }] },
];

const fill = (featureType: string, color: string): google.maps.MapTypeStyle => ({ featureType, elementType: 'geometry.fill', stylers: [{ color }] });
const edge = (featureType: string, color: string): google.maps.MapTypeStyle => ({ featureType, elementType: 'geometry.stroke', stylers: [{ color }] });

/** A printed chart: buff land, pale blue water, main roads in orange and yellow, minor roads white with an inked edge. */
const LIGHT: google.maps.MapTypeStyle[] = [
  { elementType: 'geometry', stylers: [{ color: '#EDE0B8' }] },
  { elementType: 'labels.text.fill', stylers: [{ color: '#262C34' }] },
  { elementType: 'labels.text.stroke', stylers: [{ color: '#F7F0DC' }, { weight: 3 }] },
  { featureType: 'landscape.man_made', elementType: 'geometry', stylers: [{ color: '#E3D3A7' }] },
  { featureType: 'water', elementType: 'geometry', stylers: [{ color: '#CADFE8' }] },
  { featureType: 'water', elementType: 'labels.text.fill', stylers: [{ color: '#3A6A86' }] },
  { featureType: 'water', elementType: 'labels.text.stroke', stylers: [{ color: '#E2EEF2' }, { weight: 3 }] },
  edge('administrative', '#7B6A86'),
  fill('road', '#FFFCF0'),
  edge('road', '#8F856A'),
  fill('road.arterial', '#F3D88F'),
  edge('road.arterial', '#7E6E3F'),
  fill('road.highway', '#E3A050'),
  edge('road.highway', '#6B4A1E'),
  { featureType: 'road', elementType: 'labels.text.fill', stylers: [{ color: '#3A382F' }] },
  ...LEFT_OUT,
];
/** The same chart by lamplight. */
const DARK: google.maps.MapTypeStyle[] = [
  { elementType: 'geometry', stylers: [{ color: '#1C2530' }] },
  { elementType: 'labels.text.fill', stylers: [{ color: '#DDD2B8' }] },
  { elementType: 'labels.text.stroke', stylers: [{ color: '#10151C' }, { weight: 3 }] },
  { featureType: 'landscape.man_made', elementType: 'geometry', stylers: [{ color: '#232D39' }] },
  { featureType: 'water', elementType: 'geometry', stylers: [{ color: '#0B1016' }] },
  { featureType: 'water', elementType: 'labels.text.fill', stylers: [{ color: '#6F97AE' }] },
  { featureType: 'water', elementType: 'labels.text.stroke', stylers: [{ color: '#0B1016' }, { weight: 3 }] },
  edge('administrative', '#8E7C9A'),
  fill('road', '#465363'),
  edge('road', '#10151C'),
  fill('road.arterial', '#8C7A4C'),
  fill('road.highway', '#C08A45'),
  { featureType: 'road', elementType: 'labels.text.fill', stylers: [{ color: '#DDD2B8' }] },
  ...LEFT_OUT,
];
/**
 * Zoomed out, a minor road is a hairline, and a pale fill disappears into the land.
 * So below this zoom minor roads are drawn as a single line that stands out from it.
 */
const CLOSE_ZOOM = 15;
const LIGHT_FAR = [...LIGHT, fill('road.local', '#9A8B66'), edge('road.local', '#9A8B66')];
const DARK_FAR = [...DARK, fill('road.local', '#8391A3'), edge('road.local', '#8391A3')];

const stylesFor = (t: Theme, zoom: number): google.maps.MapTypeStyle[] =>
  t === 'dark' ? (zoom >= CLOSE_ZOOM ? DARK : DARK_FAR) : zoom >= CLOSE_ZOOM ? LIGHT : LIGHT_FAR;

/** Lines drawn on the map can't use CSS variables: these match --ink and --water in style.css. */
const INK: Record<Theme, string> = { light: '#1C2530', dark: '#EADFC6' };
const WATER: Record<Theme, string> = { light: '#CADFE8', dark: '#0B1016' };

/** Colours for marks, as CSS values so they follow the theme. */
export const COLORS = { me: 'var(--pin)', answer: 'var(--ink)', others: ['var(--p1)', 'var(--p2)', 'var(--p3)', 'var(--p4)', 'var(--p5)', 'var(--p6)', 'var(--p7)'] };

/** A guess is plotted as a crosshair, the real place as a fix (a full circle). */
export type MarkKind = 'guess' | 'fix';

let map: google.maps.Map | null = null;
let overlays: { setMap(m: google.maps.Map | null): void }[] = [];
let lines: google.maps.Polyline[] = [];
let grid: google.maps.Polyline[] = [];
let clickHandler: ((ll: LatLng) => void) | null = null;
let MarkClass: (new (ll: LatLng, kind: MarkKind, color: string, label?: string) => google.maps.OverlayView) | null = null;
let LegClass: (new (a: LatLng, b: LatLng, text: string) => google.maps.OverlayView) | null = null;

export function guessMap(el: HTMLElement): google.maps.Map {
  const L = libs!;
  if (map) return map;
  MarkClass = class extends L.maps.OverlayView {
    el: HTMLDivElement;
    constructor(public ll: LatLng, kind: MarkKind, color: string, label?: string) {
      super();
      this.el = document.createElement('div');
      this.el.className = 'onmap';
      const m = kind === 'guess' ? plotMark('guess', 10, 2) : plotMark('fix', 11, 3);
      m.style.color = color;
      this.el.append(m);
      if (label) {
        const t = document.createElement('span');
        t.textContent = label;
        this.el.append(t);
      }
    }
    onAdd() {
      this.getPanes()!.floatPane.appendChild(this.el);
    }
    draw() {
      const pr = this.getProjection();
      if (!pr) return;
      const p = pr.fromLatLngToDivPixel(new L.core.LatLng(this.ll[0], this.ll[1]));
      if (p) {
        this.el.style.left = p.x + 'px';
        this.el.style.top = p.y + 'px';
      }
    }
    onRemove() {
      this.el.remove();
    }
  };
  // The distance, written along the line between a guess and the real place.
  LegClass = class extends L.maps.OverlayView {
    el: HTMLDivElement;
    constructor(public a: LatLng, public b: LatLng, text: string) {
      super();
      this.el = document.createElement('div');
      this.el.className = 'leg';
      this.el.textContent = text;
    }
    onAdd() {
      this.getPanes()!.floatPane.appendChild(this.el);
    }
    draw() {
      const pr = this.getProjection();
      if (!pr) return;
      const p = pr.fromLatLngToDivPixel(new L.core.LatLng(this.a[0], this.a[1]));
      const q = pr.fromLatLngToDivPixel(new L.core.LatLng(this.b[0], this.b[1]));
      if (!p || !q) return;
      let turn = (Math.atan2(q.y - p.y, q.x - p.x) * 180) / Math.PI;
      if (turn > 90 || turn < -90) turn += 180; // never upside down
      // Too short a line to write along: leave the label off.
      this.el.style.display = Math.hypot(q.x - p.x, q.y - p.y) < 70 ? 'none' : '';
      this.el.style.left = (p.x + q.x) / 2 + 'px';
      this.el.style.top = (p.y + q.y) / 2 + 'px';
      this.el.style.transform = `translate(-50%, -50%) rotate(${turn.toFixed(1)}deg) translateY(-11px)`;
    }
    onRemove() {
      this.el.remove();
    }
  };
  const m = new L.maps.Map(el, {
    center: { lat: 25, lng: 0 },
    zoom: 1,
    minZoom: 1,
    disableDefaultUI: true,
    zoomControl: true,
    gestureHandling: 'greedy',
    clickableIcons: false,
    draggableCursor: 'crosshair',
    backgroundColor: WATER[theme()],
    styles: stylesFor(theme(), 1),
  });
  map = m;
  m.addListener('click', (e: google.maps.MapMouseEvent) => {
    if (e.latLng && clickHandler) clickHandler([e.latLng.lat(), e.latLng.lng()]);
  });
  let close = false;
  m.addListener('zoom_changed', () => {
    const now = (m.getZoom() ?? 1) >= CLOSE_ZOOM;
    if (now !== close) m.setOptions({ styles: stylesFor(theme(), m.getZoom() ?? 1) });
    close = now;
  });
  m.addListener('idle', drawGrid);
  onTheme(t => {
    m.setOptions({ styles: stylesFor(t, m.getZoom() ?? 1) });
    for (const l of [...lines, ...grid]) l.setOptions({ strokeColor: INK[t] });
  });
  return m;
}

/** Lines of latitude and longitude, spaced to suit the zoom. */
function drawGrid(): void {
  const m = map;
  const b = m?.getBounds();
  if (!m || !b || !libs) return;
  for (const l of grid) l.setMap(null);
  grid = [];
  const z = m.getZoom() ?? 1;
  const step = z < 3 ? 30 : z < 5 ? 10 : z < 7 ? 5 : z < 8 ? 2 : z < 10 ? 1 : z < 11 ? 0.5 : z < 13 ? 0.1 : z < 15 ? 0.05 : z < 17 ? 0.01 : 0.005;
  const south = Math.max(-85, b.getSouthWest().lat());
  const north = Math.min(85, b.getNorthEast().lat());
  const west = b.getSouthWest().lng();
  const span = (b.getNorthEast().lng() - west + 360) % 360 || 360;
  const line = (path: google.maps.LatLngLiteral[]) =>
    grid.push(new libs!.maps.Polyline({ map: m, path, strokeColor: INK[theme()], strokeOpacity: 0.22, strokeWeight: 1, clickable: false, zIndex: 1 }));
  // A line of latitude is drawn in quarters: one segment more than half-way round the world would take the short way back.
  for (let i = Math.ceil(south / step); i * step <= north; i++) line([0, 1, 2, 3, 4].map(k => ({ lat: i * step, lng: west + (span * k) / 4 })));
  for (let i = Math.ceil(west / step); i * step <= west + span; i++) line([{ lat: south, lng: i * step }, { lat: north, lng: i * step }]);
}

export function onMapClick(fn: ((ll: LatLng) => void) | null): void {
  clickHandler = fn;
}

export function clearMap(): void {
  for (const o of overlays) o.setMap(null);
  overlays = [];
  lines = [];
}

export function resetView(): void {
  if (!map) return;
  map.setCenter({ lat: 25, lng: 0 });
  map.setZoom(1);
}

export function addMark(ll: LatLng, kind: MarkKind, color: string, label?: string): void {
  if (!map || !MarkClass) return;
  const p = new MarkClass(ll, kind, color, label);
  p.setMap(map);
  overlays.push(p);
}

/** A pencil line from a guess to the real place, with the distance written along it if `label` is given. */
export function addLine(a: LatLng, b: LatLng, label?: string): void {
  if (!map) return;
  const L = libs!;
  const line = new L.maps.Polyline({
    path: [
      { lat: a[0], lng: a[1] },
      { lat: b[0], lng: b[1] },
    ],
    geodesic: true,
    strokeColor: INK[theme()],
    strokeOpacity: 0.9,
    strokeWeight: 2,
    clickable: false,
    zIndex: 5,
    map,
  });
  lines.push(line);
  overlays.push(line);
  if (label && LegClass) {
    const leg = new LegClass(a, b, label);
    leg.setMap(map);
    overlays.push(leg);
  }
}

/** Frames the answer and the guesses. */
export function fitTo(points: LatLng[]): void {
  if (!map || !points.length) return;
  const L = libs!;
  const m = map;
  setTimeout(() => {
    if (points.length === 1) {
      m.setCenter({ lat: points[0][0], lng: points[0][1] });
      m.setZoom(5);
      return;
    }
    const b = new L.core.LatLngBounds();
    for (const p of points) b.extend({ lat: p[0], lng: p[1] });
    L.core.event.addListenerOnce(m, 'idle', () => {
      if ((m.getZoom() ?? 0) > 12) m.setZoom(12);
    });
    m.fitBounds(b, 70);
  }, 200);
}
