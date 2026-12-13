// The small chart at the top of the home screen: a coastline, a grid, and, once you have played, today's five places and your guesses.
// The coastline is public/world.svg (Natural Earth, public domain), where x is longitude and y is minus latitude.

import type { LatLng } from '../shared/game';
import { plotMark, svg } from './ui';

/** Where each map's chart is centred, and how many degrees of latitude it shows top to bottom. */
const VIEWS: Record<string, { lng: number; lat: number; span: number }> = {
  world: { lng: 10, lat: 12, span: 140 },
  europe: { lng: 12, lat: 53, span: 36 },
  americas: { lng: -85, lat: 10, span: 130 },
  asia: { lng: 95, lat: 28, span: 80 },
  africa: { lng: 20, lat: 2, span: 78 },
  oceania: { lng: 148, lat: -24, span: 56 },
  'british-isles': { lng: -4.5, lat: 54.6, span: 12 },
};

export interface ChartPoint {
  answer: LatLng;
  pin: LatLng | null;
}

export function drawChart(box: HTMLElement, mapId: string, plot: ChartPoint[] | null): void {
  const v = VIEWS[mapId] ?? VIEWS.world;
  const aspect = box.clientWidth && box.clientHeight ? box.clientWidth / box.clientHeight : 2.4;
  // A degree of longitude is narrower away from the equator, so the view takes in more of them.
  const width = Math.min(360, (v.span * aspect) / Math.cos((v.lat * Math.PI) / 180));
  const west = v.lng - width / 2;
  const north = v.lat + v.span / 2;
  /** The copy of a longitude that falls nearest the middle of the view. */
  const near = (lng: number, to = v.lng) => lng - 360 * Math.round((lng - to) / 360);

  const map = svg('svg', { class: 'chart-map', viewBox: `${west} ${-north} ${width} ${v.span}`, preserveAspectRatio: 'none', 'aria-hidden': 'true' });
  // The land, and a copy either side so a view that crosses the date line has no gap.
  for (const shift of [-360, 0, 360]) map.append(svg('use', { href: '/world.svg#land', x: shift }));
  const step = v.span > 100 ? 30 : v.span > 40 ? 20 : v.span > 15 ? 10 : 5;
  let grid = '';
  for (let lng = Math.ceil(west / step) * step; lng <= west + width; lng += step) grid += `M${lng} ${-north}v${v.span}`;
  for (let lat = Math.ceil((north - v.span) / step) * step; lat <= north; lat += step) grid += `M${west} ${-lat}h${width}`;
  map.append(svg('path', { class: 'chart-grid', d: grid }));

  const marks = document.createElement('div');
  marks.className = 'chart-marks';
  const place = (ll: LatLng, lng: number, kind: 'guess' | 'fix') => {
    const el = document.createElement('span');
    el.className = 'onmap';
    el.style.left = `${((lng - west) / width) * 100}%`;
    el.style.top = `${((north - ll[0]) / v.span) * 100}%`;
    const m = kind === 'fix' ? plotMark('fix', 4.5, 1.8) : plotMark('guess', 4, 1.5);
    m.style.color = kind === 'fix' ? 'var(--ink)' : 'var(--pin)';
    el.append(m);
    marks.append(el);
  };
  let legs = '';
  for (const p of plot ?? []) {
    const a = near(p.answer[1]);
    if (p.pin) {
      const g = near(p.pin[1], a); // the short way round from the real place
      legs += `M${g} ${-p.pin[0]}L${a} ${-p.answer[0]}`;
      place(p.pin, g, 'guess');
    }
    place(p.answer, a, 'fix');
  }
  if (legs) map.append(svg('path', { class: 'chart-legs', d: legs }));

  box.querySelector('.chart-map')?.remove();
  box.querySelector('.chart-marks')?.remove();
  box.prepend(map, marks);
}
