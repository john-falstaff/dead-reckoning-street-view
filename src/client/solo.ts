// Daily and challenge matches: one player against the clock, with the server keeping score.

import { GRACE_MS, MAX_POINTS, bearingDeg, missArrow, resultMark, type LatLng, type MatchSummary, type PlayState, type RoundResult } from '../shared/game';
import { ApiError, api, serverNow } from './api';
import * as G from './game';
import * as M from './maps';
import { $, fatal, fmt, h, km, plotMark, shareOrCopy, show, showTotal, svg } from './ui';

let playId = '';
let meId = '';
let state: PlayState | null = null;
let pinTimer = 0;
let busy = false;

export async function runSolo(id: string, mapsKey: string, me: string): Promise<void> {
  playId = id;
  meId = me;
  state = null;
  try {
    await M.loadGoogle(mapsKey);
  } catch (e) {
    fatal((e as Error).message);
    return;
  }
  G.enterGame({
    onPin(ll) {
      clearTimeout(pinTimer);
      const round = state?.current?.round;
      if (!round) return;
      pinTimer = window.setTimeout(() => {
        api(`/api/plays/${playId}/pin`, { round, lat: ll[0], lng: ll[1] }).catch(() => {});
      }, 400);
    },
    async onLock(ll) {
      await lock(ll);
    },
    async onNext() {
      if (!state || busy) return;
      if (state.finished) return summary(state);
      busy = true;
      try {
        apply(await api<PlayState>(`/api/plays/${playId}/next`, {}));
      } catch (e) {
        G.toast((e as Error).message);
      } finally {
        busy = false;
      }
    },
    onTimeUp() {
      const pin = G.currentPin();
      if (pin) void lock(pin);
      else setTimeout(() => void refresh(), GRACE_MS + 600);
    },
  });
  await refresh(true);
}

export function stopSolo(): void {
  clearTimeout(pinTimer);
  playId = '';
}

async function refresh(first = false): Promise<void> {
  const id = playId;
  try {
    const s = await api<PlayState>(`/api/plays/${id}`);
    if (id !== playId) return;
    if (first && !s.current && !s.results.length && !s.finished) {
      apply(await api<PlayState>(`/api/plays/${id}/next`, {}));
    } else if (first && s.finished) {
      summary(s);
    } else {
      apply(s);
    }
  } catch (e) {
    if (e instanceof ApiError && (e.status === 0 || e.status >= 500)) {
      // No signal, or the server is in trouble: say so and keep trying.
      G.toast(e.message, 8000);
      setTimeout(() => {
        if (id === playId) void refresh(first);
      }, 15000);
    } else fatal((e as Error).message);
  }
}

async function lock(ll: LatLng): Promise<void> {
  if (!state?.current || busy) return;
  busy = true;
  clearTimeout(pinTimer);
  try {
    apply(await api<PlayState>(`/api/plays/${playId}/guess`, { round: state.current.round, lat: ll[0], lng: ll[1] }));
  } catch (e) {
    G.toast((e as Error).message, 8000);
    const b = $<HTMLButtonElement>('#guessBtn');
    b.disabled = false;
    b.textContent = 'Try again';
    // If the clock has run out, keep asking the server until it has settled the round.
    if (state?.current && serverNow() > state.current.deadline) setTimeout(() => void refresh(), 5000);
  } finally {
    busy = false;
  }
}

function apply(s: PlayState): void {
  if (s.id !== playId) return;
  state = s;
  const doneRounds = s.results.length;
  G.setHud(`Round ${Math.min(s.rounds, doneRounds + (s.current ? 1 : 0)) || 1} of ${s.rounds}`, fmt(s.total), s.rounds, doneRounds, !!s.current);
  if (s.current) {
    // The clock ran out but the server had not settled the round yet: ask again shortly.
    if (serverNow() > s.current.deadline + GRACE_MS) setTimeout(() => void refresh(), 3000);
    void G.playRound(s.current, s.code).then(ok => {
      if (!ok) G.toast('Street View could not load this place. Pin your best guess anyway.', 6000);
    });
    return;
  }
  const last = s.results[s.results.length - 1];
  if (!last) return;
  revealResult(s, last);
}

function revealResult(s: PlayState, r: RoundResult): void {
  G.showReveal({
    title: `Round ${r.round} of ${s.rounds}` + (r.timedOut ? (r.pin ? ' · time ran out, pin locked in' : ' · time ran out') : ' · you were'),
    place: r.place,
    stats: [
      h('div', {}, h('span', { class: 'eyebrow' }, 'Off by'), h('b', {}, km(r.km))),
      h('div', {}, h('span', { class: 'eyebrow' }, 'Points'), h('b', { class: 'stamp' }, '+' + fmt(r.points))),
    ],
    answer: r.answer,
    pins: [{ ll: r.pin, color: M.COLORS.me, leg: r.km == null ? undefined : km(r.km) }],
    button: s.finished ? 'See final score' : 'Next round',
    buttonEnabled: true,
  });
}

async function summary(s: PlayState): Promise<void> {
  G.dropTrap();
  G.leaveGame();
  await showSummary(s, meId);
}

const KIND_NAMES = { daily: 'Daily', challenge: 'Challenge', live: 'Live' } as const;

/** Your results for a finished match, with standings and something to share. Used at the end of a game and from history. */
export async function showSummary(s: PlayState, me: string, known?: MatchSummary): Promise<void> {
  show('summary');
  $('#smCode').textContent = `${KIND_NAMES[s.kind]} · ${s.mapName} · ${s.code}`;
  $('#smTitle').textContent = 'Final score';
  showTotal(s.total, s.rounds * MAX_POINTS);
  $('#smTable').replaceChildren(
    h(
      'table',
      {},
      h('thead', {}, h('tr', {}, h('th', {}, 'Place'), h('th', { class: 'num' }, 'Off by'), h('th', { class: 'num' }, 'Points'))),
      h(
        'tbody',
        {},
        ...s.results.map(r =>
          h(
            'tr',
            {},
            h('td', { class: 'pl' }, h('span', {}, String(r.round)), r.place),
            // The arrow is which way the guess lay from the real place.
            h('td', { class: 'num' }, r.pin && r.km != null && r.km >= 0.025 ? `${missArrow(r.answer, r.pin)} ${km(r.km)}` : km(r.km)),
            h('td', { class: 'num' }, fmt(r.points)),
          ),
        ),
      ),
    ),
  );
  const plot = missPlot(s.results);
  $('#smPlot').replaceChildren(plot ?? '');
  $('#smMissed').hidden = !plot;
  const link = `${location.origin}/m/${encodeURIComponent(s.code)}`;
  // A live match can't be replayed, so its share has no "your turn" link.
  const text =
    `🌍 Dead Reckoning · ${s.kind === 'challenge' ? '' : KIND_NAMES[s.kind] + ' '}${s.code}${s.mapName !== 'World' ? ' · ' + s.mapName : ''}\n` +
    s.results.map(resultMark).join(' ') +
    `\n🏆 *${fmt(s.total)}* / ${fmt(s.rounds * 5000)}` +
    (s.kind === 'live' ? '' : `\n\nYour turn 👇\n${link}`);
  $<HTMLTextAreaElement>('#shareText').value = text;
  $('#smShareBox').hidden = false;
  const copy = $<HTMLButtonElement>('#copyBtn');
  copy.hidden = false;
  copy.textContent = 'Share result';
  copy.onclick = () => void shareOrCopy(text, copy);
  $('#smOthers').replaceChildren();
  try {
    const m = known ?? (await api<MatchSummary>(`/api/matches/${encodeURIComponent(s.code)}`));
    renderStandings($('#smOthers'), m, me);
  } catch {
    // standings are a bonus
  }
}

/**
 * Where you missed: the real place at the centre, and each round's guess in the direction it lay from there.
 * Distance from the centre is the points lost, so the picture means the same on every map.
 * Rounds within a whisker of the real place, or with no guess, have no mark. Returns null if nothing is left to plot.
 */
function missPlot(results: RoundResult[]): SVGElement | null {
  const misses = results.filter(r => r.pin && r.points < 4500);
  if (!misses.length) return null;
  const size = 168;
  const c = size / 2;
  const edge = c - 6;
  const reach = edge * 0.82; // a round worth no points sits inside the outer circle, with room for its number
  const at = (deg: number, d: number): [number, number] => [c + Math.sin((deg * Math.PI) / 180) * d, c - Math.cos((deg * Math.PI) / 180) * d];
  const out = svg('svg', { viewBox: `0 0 ${size} ${size}`, fill: 'none', stroke: 'currentColor', role: 'img', 'aria-label': 'Which way each guess missed' });
  for (const points of [3000, 1500, 500]) out.append(svg('circle', { cx: c, cy: c, r: (reach * (1 - points / MAX_POINTS)).toFixed(1), 'stroke-width': 0.75 }));
  out.append(svg('circle', { cx: c, cy: c, r: edge, 'stroke-width': 1.5 }));
  let ticks = '';
  for (let deg = 0; deg < 360; deg += 10) {
    const [x1, y1] = at(deg, edge);
    const [x2, y2] = at(deg, edge - (deg % 90 === 0 ? 7 : 4));
    ticks += `M${x1.toFixed(1)} ${y1.toFixed(1)}L${x2.toFixed(1)} ${y2.toFixed(1)}`;
  }
  out.append(svg('path', { d: ticks }), svg('path', { d: `M${c} ${c - edge}V${c + edge}M${c - edge} ${c}H${c + edge}`, 'stroke-width': 0.75, opacity: 0.5 }));
  const north = svg('text', { x: c, y: c - edge + 19, 'text-anchor': 'middle', stroke: 'none' }, 'N');
  north.setAttribute('style', 'fill:var(--pin);font:700 13px var(--f-display)');
  const fix = svg('g', { transform: `translate(${c} ${c})` }, plotMark('fix', 5, 2));
  out.append(north, fix);
  for (const r of misses) {
    const [x, y] = at(bearingDeg(r.answer, r.pin!), reach * (1 - r.points / MAX_POINTS));
    const mark = svg('g', { transform: `translate(${x.toFixed(1)} ${y.toFixed(1)})` }, plotMark('guess', 4.5, 1.6));
    mark.setAttribute('style', 'color:var(--pin)');
    const n = svg('text', { x: 9, y: 12, 'text-anchor': 'middle', stroke: 'none' }, String(r.round));
    n.setAttribute('style', 'fill:var(--ink);font:500 10px var(--f-mono)');
    mark.append(n);
    out.append(mark);
  }
  return out;
}

/** Everyone who has played this match, best first. */
export function renderStandings(into: HTMLElement, m: MatchSummary, meId?: string): void {
  if (!m.standings || m.standings.length < 2) {
    into.replaceChildren(m.standings ? h('p', { class: 'note' }, 'Nobody else has played this one yet. Send them the link.') : '');
    return;
  }
  const rounds = Array.from({ length: m.rounds }, (_, i) => i + 1);
  into.replaceChildren(
    h('h2', {}, 'Standings'),
    h(
      'table',
      {},
      h('thead', {}, h('tr', {}, h('th', {}, 'Player'), ...rounds.map(r => h('th', { class: 'num' }, String(r))), h('th', { class: 'num' }, 'Total'))),
      h(
        'tbody',
        {},
        ...m.standings.map((s, i) =>
          h(
            'tr',
            {},
            h('td', { class: i === 0 && s.finished ? 'win' : '' }, s.name + (s.playerId === meId ? ' (you)' : '') + (s.finished ? '' : ' · playing')),
            ...rounds.map(r => h('td', { class: 'num' }, fmt(s.rounds.find(x => x.round === r)?.points ?? 0))),
            h('td', { class: 'num' }, fmt(s.total)),
          ),
        ),
      ),
    ),
  );
}
