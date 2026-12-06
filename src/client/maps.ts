import type { LatLng, RoundView } from '../shared/game';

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

const QUIET: google.maps.MapTypeStyle[] = [
  { featureType: 'poi', stylers: [{ visibility: 'off' }] },
  { featureType: 'transit', stylers: [{ visibility: 'off' }] },
  { featureType: 'road', elementType: 'labels.icon', stylers: [{ visibility: 'off' }] },
  { featureType: 'administrative.neighborhood', stylers: [{ visibility: 'off' }] },
  { featureType: 'administrative.land_parcel', stylers: [{ visibility: 'off' }] },
];

export const COLORS = { me: '#FF6B4A', answer: '#17794E', others: ['#4AA8FF', '#C77DFF', '#FFD24A', '#FF8FC7', '#7DE3E3', '#B0E06B', '#F5A15A'] };

let map: google.maps.Map | null = null;
let overlays: { setMap(m: google.maps.Map | null): void }[] = [];
let clickHandler: ((ll: LatLng) => void) | null = null;
let PinClass: (new (ll: LatLng, color: string, label?: string) => google.maps.OverlayView) | null = null;

export function guessMap(el: HTMLElement): google.maps.Map {
  const L = libs!;
  if (map) return map;
  PinClass = class extends L.maps.OverlayView {
    el: HTMLDivElement;
    constructor(public ll: LatLng, color: string, label?: string) {
      super();
      this.el = document.createElement('div');
      this.el.style.cssText = `position:absolute;width:22px;height:22px;margin:-11px 0 0 -11px;border-radius:50%;border:3px solid #fff;box-shadow:0 1px 5px rgba(0,0,0,.55);pointer-events:none;background:${color}`;
      if (label) {
        const t = document.createElement('span');
        t.textContent = label;
        t.style.cssText = 'position:absolute;left:24px;top:-2px;white-space:nowrap;font:600 12px/1 Barlow,system-ui,sans-serif;color:#0D1826;background:rgba(255,255,255,.9);padding:3px 5px;border-radius:4px';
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
  map = new L.maps.Map(el, {
    center: { lat: 25, lng: 0 },
    zoom: 1,
    minZoom: 1,
    disableDefaultUI: true,
    zoomControl: true,
    gestureHandling: 'greedy',
    clickableIcons: false,
    draggableCursor: 'crosshair',
    styles: QUIET,
  });
  map.addListener('click', (e: google.maps.MapMouseEvent) => {
    if (e.latLng && clickHandler) clickHandler([e.latLng.lat(), e.latLng.lng()]);
  });
  return map;
}

export function onMapClick(fn: ((ll: LatLng) => void) | null): void {
  clickHandler = fn;
}

export function clearMap(): void {
  for (const o of overlays) o.setMap(null);
  overlays = [];
}

export function resetView(): void {
  if (!map) return;
  map.setCenter({ lat: 25, lng: 0 });
  map.setZoom(1);
}

export function addPin(ll: LatLng, color: string, label?: string): void {
  if (!map || !PinClass) return;
  const p = new PinClass(ll, color, label);
  p.setMap(map);
  overlays.push(p);
}

export function addLine(a: LatLng, b: LatLng): void {
  if (!map) return;
  const L = libs!;
  overlays.push(
    new L.maps.Polyline({
      path: [
        { lat: a[0], lng: a[1] },
        { lat: b[0], lng: b[1] },
      ],
      geodesic: true,
      strokeColor: '#13243A',
      strokeOpacity: 0.9,
      strokeWeight: 2.5,
      map,
    }),
  );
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
