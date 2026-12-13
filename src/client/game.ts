// The in-game screen, shared by solo and live play: Street View, the clock, and the map panel.

import type { LatLng, RoundView } from '../shared/game';
import { serverNow } from './api';
import * as M from './maps';
import { $, clock, drawScale, show } from './ui';

export interface GameHandlers {
  onPin(ll: LatLng): void;
  onLock(ll: LatLng): void;
  onNext(): void;
  onTimeUp(): void;
}

export interface RevealPin {
  ll: LatLng | null;
  color: string;
  label?: string;
  /** Written along the line from this guess to the real place: the distance. */
  leg?: string;
}

type Mode = 'idle' | 'play' | 'locked' | 'reveal';

let handlers: GameHandlers | null = null;
let mode: Mode = 'idle';
let pin: LatLng | null = null;
let deadline: number | null = null;
let ticker = 0;
let timeUpFired = false;
let panelOpen = false;
let active = false;
let gamePath = '';
let rearm = 0;
let toastTimer = 0;
let ignoreNextPop = false;

const guessBtn = () => $<HTMLButtonElement>('#guessBtn');

function setPanel(state: '' | 'open' | 'reveal'): void {
  $('#panel').className = 'panel' + (state ? ' ' + state : '');
  panelOpen = state === 'open';
  $('#openMap').hidden = !!state || mode === 'idle';
  $('#restart').hidden = state === 'reveal';
  if (state) M.guessMap($('#gmap'));
}

export function enterGame(h: GameHandlers): void {
  handlers = h;
  active = true;
  gamePath = location.pathname;
  mode = 'idle';
  show('game');
  M.fitPano();
  setPanel('');
  $('#openMap').hidden = true;
  M.guessMap($('#gmap'));
  M.onMapClick(ll => {
    if (mode !== 'play') return;
    pin = ll;
    drawPin();
    const b = guessBtn();
    b.disabled = false;
    b.textContent = 'Lock in this guess';
    handlers?.onPin(ll);
  });
  // One extra history entry, so a stray back-swipe lands here instead of leaving the game.
  if (!history.state?.trap) history.pushState({ trap: true }, '', location.href);
}

export function leaveGame(): void {
  active = false;
  handlers = null;
  mode = 'idle';
  stopTimer();
  clearTimeout(rearm);
  M.onMapClick(null);
  setChips(null);
  setBanner(null);
}

/** Called before the router on every back/forward. Returns true if the game dealt with it. */
export function handlePop(): boolean {
  if (ignoreNextPop) {
    ignoreNextPop = false;
    return true;
  }
  if (!active || location.pathname !== gamePath) return false;
  if (panelOpen) {
    setPanel('');
    history.pushState({ trap: true }, '', location.href);
    return true;
  }
  toast('Your game is saved. Go back again to leave.');
  clearTimeout(rearm);
  rearm = window.setTimeout(() => {
    if (active && location.pathname === gamePath && !history.state?.trap) history.pushState({ trap: true }, '', location.href);
  }, 3000);
  return true;
}

/** Leaving the game screen for a summary on the same address: drop the trap entry quietly. */
export function dropTrap(): void {
  if (history.state?.trap) {
    ignoreNextPop = true;
    history.back();
  }
}

export function toast(text: string, ms = 3000): void {
  const t = $('#toast');
  t.textContent = text;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => (t.hidden = true), ms);
}

/** `done` rounds are finished out of `total`; `playing` means the next one is under way. */
export function setHud(round: string, score: string, total: number, done: number, playing: boolean): void {
  $('#hudRound').textContent = round;
  $('#hudScore').textContent = score;
  drawScale($('#hudScale'), total, done, playing);
  drawScale($('#rsScale'), total, done, playing);
}

export function setChips(chips: { name: string; color: string; locked: boolean; away: boolean }[] | null): void {
  const ul = $('#chips');
  ul.replaceChildren();
  ul.hidden = !chips;
  for (const c of chips ?? []) {
    const li = document.createElement('li');
    li.className = (c.locked ? 'locked ' : '') + (c.away ? 'away' : '');
    const sw = document.createElement('span');
    sw.className = 'swatch';
    sw.style.background = c.color;
    li.append(sw, c.name + (c.locked ? ' ✓' : c.away ? ' (away)' : ''));
    ul.append(li);
  }
}

export function setBanner(text: string | null): void {
  const b = $('#banner');
  b.hidden = !text;
  b.textContent = text ?? '';
}

/* ---------- Clock ---------- */

function stopTimer(): void {
  clearInterval(ticker);
  ticker = 0;
}

function showTime(): void {
  const el = $('#hudTime');
  if (deadline == null) {
    el.textContent = '';
    return;
  }
  const left = deadline - serverNow();
  el.textContent = clock(left);
  el.classList.toggle('low', left <= 30_000);
  if (left <= 0 && !timeUpFired && (mode === 'play' || mode === 'locked')) {
    timeUpFired = true;
    handlers?.onTimeUp();
  }
}

export function setDeadline(at: number | null): void {
  deadline = at;
  showTime();
  if (at != null && !ticker) ticker = window.setInterval(showTime, 250);
  if (at == null) stopTimer();
}

/* ---------- Rounds ---------- */

function drawPin(): void {
  M.clearMap();
  if (pin) M.addMark(pin, 'guess', M.COLORS.me);
}

export const currentPin = (): LatLng | null => pin;

/** Shows a round to play. `key` identifies the match, so re-showing the same round keeps the player's place in Street View. */
export async function playRound(view: RoundView, key: string): Promise<boolean> {
  const fresh = mode !== 'play' && mode !== 'locked';
  mode = 'play';
  if (fresh) timeUpFired = false;
  // A state update can arrive before the server has heard about the latest tap: keep the local pin.
  pin = fresh ? view.pin : (pin ?? view.pin);
  if (fresh) {
    setPanel('');
    $('#result').hidden = true;
    $('#closeMap').hidden = false;
    $('#loading').hidden = false;
  }
  $('#openMap').hidden = panelOpen;
  const b = guessBtn();
  b.disabled = !pin;
  b.textContent = pin ? 'Lock in this guess' : 'Tap the map to pin';
  drawPin();
  if (fresh) M.resetView();
  setDeadline(view.deadline);
  let ok = false;
  try {
    ok = await M.showRound($('#pano'), view, key);
  } finally {
    $('#loading').hidden = true;
  }
  return ok;
}

/** Live play: this player has locked a guess and waits for the others. */
export function showLocked(text: string): void {
  mode = 'locked';
  setPanel('open');
  const b = guessBtn();
  b.disabled = true;
  b.textContent = text;
}

export interface Reveal {
  title: string;
  place: string;
  stats: Node[];
  answer: LatLng;
  pins: RevealPin[];
  button: string;
  buttonEnabled: boolean;
  wait?: string;
}

export function showReveal(r: Reveal): void {
  mode = 'reveal';
  setDeadline(null);
  M.forgetRound();
  setPanel('reveal');
  $('#rsTitle').textContent = r.title;
  $('#rsPlace').textContent = r.place;
  $('#rsStats').replaceChildren(...r.stats);
  const w = $('#rsWait');
  w.hidden = !r.wait;
  w.textContent = r.wait ?? '';
  $('#result').hidden = false;
  $('#closeMap').hidden = true;
  const b = guessBtn();
  b.disabled = !r.buttonEnabled;
  b.textContent = r.button;
  M.clearMap();
  const pts: LatLng[] = [r.answer];
  for (const p of r.pins) {
    if (!p.ll) continue;
    M.addLine(p.ll, r.answer, p.leg);
    M.addMark(p.ll, 'guess', p.color, p.label);
    pts.push(p.ll);
  }
  M.addMark(r.answer, 'fix', M.COLORS.answer);
  M.fitTo(pts);
}

export function setRevealButton(text: string, enabled: boolean, wait?: string): void {
  const b = guessBtn();
  b.textContent = text;
  b.disabled = !enabled;
  const w = $('#rsWait');
  w.hidden = !wait;
  w.textContent = wait ?? '';
}

/* ---------- Compass strip ---------- */

const POINTS = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
let marks: { el: HTMLElement; deg: number }[] | null = null;

function tapeMarks(): { el: HTMLElement; deg: number }[] {
  if (marks) return marks;
  const box = $('#tapeMarks');
  marks = [];
  for (let deg = 0; deg < 360; deg += 5) {
    const tick = document.createElement('i');
    if (deg % 15 === 0) tick.className = 'major';
    box.append(tick);
    marks.push({ el: tick, deg });
    if (deg % 15 === 0) {
      // Letters every 45°, small degree numbers in between.
      const label = document.createElement('b');
      label.textContent = deg % 45 === 0 ? POINTS[deg / 45] : String(deg);
      label.className = deg === 0 ? 'n' : deg % 45 ? 'deg' : deg % 90 ? 'mid' : '';
      box.append(label);
      marks.push({ el: label, deg });
    }
  }
  return marks;
}

/** Puts each mark where its direction appears on screen, so E sits over whatever faces east. */
function drawTape(v: M.ViewInfo): void {
  const tape = $('#compass');
  const half = tape.clientWidth / 2;
  for (const m of tapeMarks()) {
    const d = ((((m.deg - v.heading) % 360) + 540) % 360) - 180; // -180..180, right is positive
    const x = Math.abs(d) < 85 ? half + v.focal * Math.tan((d * Math.PI) / 180) : -100;
    const show = x > -30 && x < tape.clientWidth + 30;
    m.el.style.display = show ? '' : 'none';
    if (show) m.el.style.transform = `translateX(${x.toFixed(1)}px)`;
  }
}

/* ---------- Wiring (once) ---------- */

export function wireGame(): void {
  $('#openMap').addEventListener('click', () => setPanel('open'));
  $('#closeMap').addEventListener('click', () => setPanel(''));
  $('#restart').addEventListener('click', () => M.backToStart());
  M.onView(drawTape);
  $('#compass').addEventListener('click', () => M.faceNorth());
  guessBtn().addEventListener('click', () => {
    if (!handlers) return;
    if (mode === 'play' && pin) {
      const b = guessBtn();
      b.disabled = true;
      handlers.onLock(pin);
    } else if (mode === 'reveal') {
      handlers.onNext();
    }
  });
}
