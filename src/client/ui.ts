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

export const mark = (points: number, timedOut: boolean, hadPin: boolean): string =>
  timedOut && !hadPin ? '⏱️' : points >= 4500 ? '🎯' : points >= 3000 ? '🟢' : points >= 1500 ? '🟡' : points >= 500 ? '🟠' : '🔴';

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
