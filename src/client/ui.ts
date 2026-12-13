export const $ = <T extends HTMLElement = HTMLElement>(sel: string): T => {
  const el = document.querySelector(sel);
  if (!el) throw new Error('missing element ' + sel);
  return el as T;
};

const SCREENS = ['boot', 'signin', 'home', 'match', 'lobby', 'game', 'summary', 'history', 'fatal'] as const;
export type Screen = (typeof SCREENS)[number];

export function show(id: Screen): void {
  for (const s of SCREENS) $('#' + s).hidden = s !== id;
  if (id !== 'game') window.scrollTo(0, 0);
}

export const fmt = (n: number): string => Math.round(n).toLocaleString('en-GB');

export const km = (n: number | null): string => (n == null ? 'No guess' : n < 1 ? `${fmt(n * 1000)} m` : `${fmt(n)} km`);

export function clock(ms: number): string {
  const t = Math.max(0, Math.ceil(ms / 1000));
  return Math.floor(t / 60) + ':' + String(t % 60).padStart(2, '0');
}

/** Builds DOM without innerHTML, so names and places can never inject markup. */
export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Record<string, string | boolean | ((e: Event) => void)> = {},
  ...children: (Node | string | null | false | undefined)[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (typeof v === 'function') el.addEventListener(k.replace(/^on/, ''), v);
    else if (typeof v === 'boolean') {
      if (v) el.setAttribute(k, '');
    } else if (k === 'class') el.className = v;
    else el.setAttribute(k, v);
  }
  for (const c of children) if (c != null && c !== false) el.append(c);
  return el;
}

const SVG_NS = 'http://www.w3.org/2000/svg';

/** Builds SVG the same way `h` builds HTML. */
export function svg(tag: string, attrs: Record<string, string | number> = {}, ...children: (Node | string)[]): SVGElement {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
  el.append(...children);
  return el;
}

/**
 * A plotting mark, centred on its own middle and drawn in the current text colour:
 * 'dr' is a dead-reckoning position (a half-circle, used for guesses), 'fix' is a fix (a full circle, the real place).
 * The paper-coloured backing keeps it readable over roads and labels.
 */
export function plotMark(kind: 'dr' | 'fix', r = 9, w = 2.5): SVGElement {
  const size = r * 2 + 10;
  const arc = `M${-r} 0A${r} ${r} 0 0 1 ${r} 0`;
  const shape = (cls: string, width?: number) =>
    kind === 'dr'
      ? svg('path', { class: cls, d: cls === 'bk' ? arc + 'Z' : arc, 'stroke-linecap': 'round', ...(width ? { 'stroke-width': width } : {}) })
      : svg('circle', { class: cls, r, ...(width ? { 'stroke-width': width } : {}) });
  return svg(
    'svg',
    // x and y centre it when it is placed inside another drawing.
    { class: 'mark', x: -size / 2, y: -size / 2, width: size, height: size, viewBox: `${-size / 2} ${-size / 2} ${size} ${size}`, 'aria-hidden': 'true' },
    shape('bk'),
    shape('h', w + 3.5),
    shape('s', w),
    svg('circle', { class: 'd', r: (w * 1.15).toFixed(2), 'stroke-width': 1.5 }),
  );
}

/** The rounds of a match as a chart's graduated border: played ones filled in, the one in play in the accent colour. */
export function drawScale(el: HTMLElement, total: number, done: number, playing = false): void {
  el.replaceChildren(
    ...Array.from({ length: total }, (_, i) => {
      const seg = document.createElement('i');
      if (i < done) seg.className = 'on';
      else if (playing && i === done) seg.className = 'now';
      return seg;
    }),
  );
}

/** The big total at the end of a match. */
export function showTotal(total: number, max: number): void {
  $('#smTotal').replaceChildren(h('b', {}, fmt(total)), h('span', {}, `/ ${fmt(max)}`));
}

export async function shareOrCopy(text: string, button: HTMLButtonElement, url?: string): Promise<void> {
  const nav = navigator as Navigator & { share?: (d: ShareData) => Promise<void> };
  if (nav.share && matchMedia('(pointer: coarse)').matches) {
    try {
      await nav.share(url ? { text, url } : { text });
      return;
    } catch {
      // cancelled: fall through to copying
    }
  }
  try {
    await navigator.clipboard.writeText(url && !text.includes(url) ? `${text}\n${url}` : text);
    const was = button.textContent;
    button.textContent = 'Copied';
    setTimeout(() => (button.textContent = was), 2000);
  } catch {
    button.textContent = 'Select and copy it';
  }
}

export function fatal(msg: string): void {
  $('#fatalMsg').textContent = msg;
  show('fatal');
}
