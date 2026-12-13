import './style.css';
import type { MeResponse } from '../shared/game';
import { ApiError, api } from './api';
import * as G from './game';
import { runLive, stopLive } from './live';
import { onMapsAuthFailure } from './maps';
import { renderHistory, renderHome, renderMatch, renderSignin } from './screens';
import { runSolo, stopSolo } from './solo';
import { setThemeChoice, themeChoice, type ThemeChoice } from './theme';
import { fatal } from './ui';

let me: MeResponse | null = null;

async function loadMe(): Promise<MeResponse | null> {
  try {
    me = await api<MeResponse>('/api/me');
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) me = null;
    else throw e;
  }
  return me;
}

function nav(path: string, replace = false): void {
  if (replace) history.replaceState({}, '', path);
  else history.pushState({}, '', path);
  void render();
}

let rendering = 0;

async function render(): Promise<void> {
  const n = ++rendering;
  const path = location.pathname;
  stopSolo();
  stopLive();
  G.leaveGame();
  try {
    if (!me && !(await loadMe())) {
      if (n === rendering) renderSignin();
      return;
    }
    if (n !== rendering) return;
    let m: RegExpMatchArray | null;
    if ((m = path.match(/^\/play\/([\w-]+)$/))) return await runSolo(m[1], me!.mapsKey, me!.me.id);
    if ((m = path.match(/^\/live\/([\w-]+)$/))) return await runLive(decodeURIComponent(m[1]), me!.me.id, me!.mapsKey);
    if ((m = path.match(/^\/m\/([\w-]+)$/))) return await renderMatch(decodeURIComponent(m[1]), nav, me!.me.id);
    if (path === '/history') return await renderHistory();
    // Home: refresh the list of games in progress each time.
    await loadMe();
    if (n === rendering && me) renderHome(me, nav);
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) {
      me = null;
      renderSignin();
    } else fatal((e as Error).message);
  }
}

window.addEventListener('popstate', () => {
  if (G.handlePop()) return;
  void render();
});

document.addEventListener('click', e => {
  const a = (e.target as Element).closest?.('a[data-link]') as HTMLAnchorElement | null;
  if (!a || e.metaKey || e.ctrlKey || e.shiftKey || a.target) return;
  e.preventDefault();
  nav(a.getAttribute('href') || '/');
});

/** Light or dark: the three buttons on the home screen. */
function wireTheme(): void {
  const buttons = [...document.querySelectorAll<HTMLButtonElement>('[data-theme-choice]')];
  const showChoice = () => {
    for (const b of buttons) b.setAttribute('aria-pressed', String(b.dataset.themeChoice === themeChoice()));
  };
  for (const b of buttons) {
    b.addEventListener('click', () => {
      setThemeChoice(b.dataset.themeChoice as ThemeChoice);
      showChoice();
    });
  }
  window.addEventListener('storage', showChoice); // changed in another tab
  showChoice();
}

onMapsAuthFailure(msg => fatal(msg));
wireTheme();
G.wireGame();
void render();
