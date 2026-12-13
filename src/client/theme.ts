// Light or dark. By default the app follows the device's setting; the player can pin one on the home screen.
// index.html sets the theme before the first paint with the same rule, so there is no flash.

export type Theme = 'light' | 'dark';
export type ThemeChoice = 'auto' | Theme;

const KEY = 'dr-theme';
/** Matches --paper in style.css: the colour of the browser's own bars. */
const PAPER: Record<Theme, string> = { light: '#F2EAD3', dark: '#10151C' };

const prefersDark = window.matchMedia('(prefers-color-scheme: dark)');
const listeners: ((t: Theme) => void)[] = [];

/** The choice, when the browser won't store it (private mode). */
let unsaved: ThemeChoice | null = null;

export function themeChoice(): ThemeChoice {
  if (unsaved) return unsaved;
  try {
    const v = localStorage.getItem(KEY);
    return v === 'light' || v === 'dark' ? v : 'auto';
  } catch {
    return 'auto';
  }
}

export function theme(): Theme {
  const c = themeChoice();
  return c === 'auto' ? (prefersDark.matches ? 'dark' : 'light') : c;
}

function apply(): void {
  const t = theme();
  const changed = document.documentElement.dataset.theme !== t;
  document.documentElement.dataset.theme = t;
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', PAPER[t]);
  if (changed) for (const fn of listeners) fn(t);
}

export function setThemeChoice(c: ThemeChoice): void {
  try {
    if (c === 'auto') localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, c);
    unsaved = null;
  } catch {
    unsaved = c;
  }
  apply();
}

/** Called when the theme changes, for the parts CSS can't reach (the map). */
export function onTheme(fn: (t: Theme) => void): void {
  listeners.push(fn);
}

prefersDark.addEventListener('change', apply);
// Another tab changed the setting.
window.addEventListener('storage', e => {
  if (e.key === KEY) apply();
});
apply();
