// Daily and challenge matches: one player against the clock, with the server keeping score.

import { GRACE_MS, type LatLng, type MatchSummary, type PlayState, type RoundResult } from '../shared/game';
import { ApiError, api, serverNow } from './api';
import * as G from './game';
import * as M from './maps';
import { $, fatal, fmt, h, km, mark, shareOrCopy, show } from './ui';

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
  G.setHud(`Round ${Math.min(s.rounds, doneRounds + (s.current ? 1 : 0)) || 1} of ${s.rounds}`, fmt(s.total));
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
      h('div', {}, h('span', { class: 'eyebrow' }, 'Points'), h('b', { class: 'pts' }, '+' + fmt(r.points))),
    ],
    answer: r.answer,
    pins: [{ ll: r.pin, color: M.COLORS.me }],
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
  $('#smTotal').textContent = `${fmt(s.total)} / ${fmt(s.rounds * 5000)}`;
  $('#smTable').replaceChildren(
    h(
      'table',
      {},
      h('thead', {}, h('tr', {}, h('th', {}, 'Round'), h('th', { class: 'num' }, 'Off by'), h('th', { class: 'num' }, 'Points'))),
      h(
        'tbody',
        {},
        ...s.results.map(r =>
          h('tr', {}, h('td', {}, `${r.round}. ${r.place}`), h('td', { class: 'num' }, km(r.km)), h('td', { class: 'num' }, fmt(r.points))),
        ),
      ),
    ),
  );
  const link = `${location.origin}/m/${encodeURIComponent(s.code)}`;
  // A live match can't be replayed, so its share has no "your turn" link.
  const text =
    `🌍 Dead Reckoning · ${s.kind === 'challenge' ? '' : KIND_NAMES[s.kind] + ' '}${s.code}${s.mapName !== 'World' ? ' · ' + s.mapName : ''}\n` +
    s.results.map(r => mark(r.points, r.timedOut, !!r.pin)).join('') +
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
