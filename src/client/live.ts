// Live matches: everyone plays the same places at the same time over a WebSocket.

import type { LiveServerMessage, LiveState, LiveClientMessage, LivePlayer } from '../shared/game';
import { serverNow, syncClock } from './api';
import * as G from './game';
import * as M from './maps';
import { $, clock, fatal, fmt, h, km, shareOrCopy, show, showTotal } from './ui';

let code = '';
let meId = '';
let ws: WebSocket | null = null;
let state: LiveState | null = null;
let retry = 0;
let retryTimer = 0;
let pingTimer = 0;
let bannerTimer = 0;
let stopped = true;
let inGame = false;

const LAST_KEY = 'dr-live';
/** A live match lasts about twenty minutes; after this long, stop offering to rejoin it. */
const LAST_FOR_MS = 60 * 60_000;

/** The live match this browser was last in, if that was recent enough for it to still be going. */
export function lastLive(): string | null {
  try {
    const saved = JSON.parse(localStorage.getItem(LAST_KEY) ?? 'null') as { code?: string; at?: number } | null;
    if (saved?.code && typeof saved.at === 'number' && Date.now() - saved.at < LAST_FOR_MS) return saved.code;
  } catch {
    // private mode, or the plain code an older version stored
  }
  return null;
}
function rememberLive(c: string | null): void {
  try {
    if (c) localStorage.setItem(LAST_KEY, JSON.stringify({ code: c, at: Date.now() }));
    else localStorage.removeItem(LAST_KEY);
  } catch {
    // private mode
  }
}
export const forgetLive = (): void => rememberLive(null);

export async function runLive(c: string, me: string, mapsKey: string): Promise<void> {
  stopLive();
  code = c.toUpperCase();
  meId = me;
  stopped = false;
  state = null;
  inGame = false;
  rememberLive(code);
  try {
    await M.loadGoogle(mapsKey);
  } catch (e) {
    fatal((e as Error).message);
    return;
  }
  show('lobby');
  $('#lbCode').textContent = 'CODE ' + code;
  $('#lbMsg').textContent = 'Connecting…';
  $('#lbPlayers').replaceChildren();
  connect();
}

export function stopLive(): void {
  stopped = true;
  clearTimeout(retryTimer);
  clearInterval(pingTimer);
  clearInterval(bannerTimer);
  if (ws) {
    ws.onclose = null;
    ws.close(1000, 'left');
    ws = null;
  }
  if (inGame) G.leaveGame();
  inGame = false;
}

function connect(): void {
  if (stopped) return;
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const sock = new WebSocket(`${proto}//${location.host}/api/live/${encodeURIComponent(code)}/ws`);
  ws = sock;
  sock.onopen = () => {
    retry = 0;
    clearInterval(pingTimer);
    pingTimer = window.setInterval(() => send({ t: 'ping' }), 25_000);
  };
  sock.onmessage = ev => {
    let msg: LiveServerMessage;
    try {
      msg = JSON.parse(ev.data as string) as LiveServerMessage;
    } catch {
      return;
    }
    if (msg.t === 'state') render(msg.state);
    else if (msg.t === 'error') {
      if (inGame) G.toast(msg.message, 5000);
      else $('#lbMsg').textContent = msg.message;
    }
  };
  sock.onclose = ev => {
    clearInterval(pingTimer);
    if (ws !== sock || stopped) return;
    ws = null;
    if (ev.code === 4403 || ev.code === 4404) {
      rememberLive(null);
      return; // refused: the error message is already on screen
    }
    if (inGame) G.toast('Reconnecting…', 2500);
    else $('#lbMsg').textContent = 'Reconnecting…';
    retryTimer = window.setTimeout(connect, Math.min(10_000, 500 * 2 ** retry++));
  };
}

/** Phones drop sockets when the screen locks: reconnect as soon as the page is visible again. */
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && !stopped && !ws) {
    clearTimeout(retryTimer);
    connect();
  }
});

function send(msg: LiveClientMessage): void {
  if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
}

function colorOf(s: LiveState, id: string): string {
  if (id === meId) return M.COLORS.me;
  const others = s.players.filter(p => p.id !== meId);
  return M.COLORS.others[others.findIndex(p => p.id === id) % M.COLORS.others.length];
}

const nameOf = (s: LiveState, id: string): string => (id === meId ? 'You' : s.players.find(p => p.id === id)?.name ?? 'Someone');

function render(s: LiveState): void {
  syncClock(s.serverNow);
  const prev = state;
  state = s;
  if (s.phase === 'lobby') return renderLobby(s);
  if (s.phase === 'done') return renderDone(s);
  if (!inGame) {
    inGame = true;
    G.enterGame({
      onPin(ll) {
        if (state?.current) send({ t: 'pin', round: state.current.round, lat: ll[0], lng: ll[1] });
      },
      onLock(ll) {
        if (state?.current) send({ t: 'guess', round: state.current.round, lat: ll[0], lng: ll[1] });
      },
      onNext() {
        send({ t: 'next' });
        G.setRevealButton('Waiting…', false);
      },
      onTimeUp() {
        // The server ends the round; whatever pin is down counts.
      },
    });
  }
  const me = s.players.find(p => p.id === meId);
  G.setHud(`Round ${s.round} of ${s.rounds}`, fmt(me?.total ?? 0), s.rounds, s.phase === 'reveal' ? s.round : s.round - 1, s.phase === 'round');
  G.setChips(
    s.players.map(p => ({
      name: p.id === meId ? 'You' : p.name,
      color: colorOf(s, p.id),
      locked: p.locked,
      away: !p.connected,
    })),
  );
  if (s.phase === 'round' && s.current) {
    const round = s.current;
    void G.playRound(round, s.code).then(ok => {
      if (!ok) G.toast('Street View could not load this place. Pin your best guess anyway.', 6000);
    });
    if (me?.locked) G.showLocked(waitingText(s));
    updateBanner(s);
  } else if (s.phase === 'reveal' && s.reveal) {
    clearInterval(bannerTimer);
    G.setBanner(null);
    const r = s.reveal;
    const ranked = [...r.entries].sort((a, b) => b.points - a.points);
    const first = !prev || prev.phase !== 'reveal' || prev.round !== s.round;
    const stats = ranked.map(e =>
      h(
        'div',
        {},
        h('span', { class: 'eyebrow who' }, swatch(colorOf(s, e.playerId)), nameOf(s, e.playerId)),
        h('b', { class: 'pts' }, '+' + fmt(e.points)),
        h('span', { class: 'eyebrow' }, e.km == null ? 'no guess' : km(e.km)),
      ),
    );
    const last = s.round >= s.rounds;
    const iVoted = s.players.find(p => p.id === meId)?.ready;
    const waitingFor = s.players.filter(p => p.connected && !p.ready && p.id !== meId).map(p => p.name);
    const waitNow = () => [iVoted && waitingFor.length ? `Waiting for ${waitingFor.join(', ')}.` : '', autoText(s) ?? ''].filter(Boolean).join(' ');
    const wait = waitNow();
    bannerTimer = window.setInterval(() => {
      const w = $('#rsWait');
      w.textContent = waitNow() ?? '';
      w.hidden = !w.textContent;
    }, 1000);
    if (first) {
      G.showReveal({
        title: `Round ${s.round} of ${s.rounds}`,
        place: r.place,
        stats,
        answer: r.answer,
        pins: r.entries.map(e => ({ ll: e.pin, color: colorOf(s, e.playerId), label: nameOf(s, e.playerId) })),
        button: last ? 'See final score' : 'Next round',
        buttonEnabled: !iVoted,
        wait,
      });
    } else {
      G.setRevealButton(iVoted ? 'Waiting…' : last ? 'See final score' : 'Next round', !iVoted, wait);
    }
  }
}

function waitingText(s: LiveState): string {
  const waiting = s.players.filter(p => !p.locked && p.id !== meId);
  return waiting.length ? `Waiting for ${waiting.map(p => p.name).join(', ')}` : 'Waiting…';
}

function autoText(s: LiveState): string | undefined {
  if (!s.autoNextAt) return undefined;
  return `Next round starts by itself in ${clock(s.autoNextAt - serverNow())}`;
}

/** Once someone has guessed, everyone else sees the short countdown. */
function updateBanner(s: LiveState): void {
  clearInterval(bannerTimer);
  const me = s.players.find(p => p.id === meId);
  const locked = s.players.filter(p => p.locked && p.id !== meId);
  if (!s.countdownFrom || me?.locked || !locked.length) {
    G.setBanner(null);
    return;
  }
  const who = locked.length === 1 ? locked[0].name + ' has' : `${locked.length} players have`;
  const tick = () => {
    if (!state?.current) return;
    G.setBanner(`${who} guessed · ${clock(state.current.deadline - serverNow())} left`);
  };
  tick();
  bannerTimer = window.setInterval(tick, 250);
}

const swatch = (color: string) => {
  const s = h('span', { class: 'swatch' });
  s.style.background = color;
  return s;
};

function renderLobby(s: LiveState): void {
  if (inGame) {
    G.leaveGame();
    inGame = false;
  }
  show('lobby');
  $('#lbCode').textContent = 'CODE ' + s.code + ' · ' + s.mapName;
  const url = `${location.origin}/live/${encodeURIComponent(s.code)}`;
  $<HTMLInputElement>('#lbUrl').value = url;
  const shareBtn = $<HTMLButtonElement>('#lbShareBtn');
  shareBtn.onclick = () => void shareOrCopy(`🌍 Dead Reckoning live match: join me`, shareBtn, url);
  $('#lbPlayers').replaceChildren(
    ...s.players.map((p: LivePlayer) =>
      h('li', {}, h('span', { class: 'dot' + (p.connected ? ' on' : '') }), p.id === meId ? `${p.name} (you)` : p.name, p.id === s.hostId ? h('span', { class: 'eyebrow' }, ' · host') : ''),
    ),
  );
  const host = s.hostId === meId;
  const start = $<HTMLButtonElement>('#lbStart');
  start.hidden = !host;
  start.disabled = s.players.length < 2;
  start.onclick = () => send({ t: 'start' });
  $('#lbMsg').textContent = host
    ? s.players.length < 2
      ? 'Send the link. Start when they have joined.'
      : 'Everyone in? Start when ready. Each round is three minutes; once someone guesses, the rest have 30 seconds.'
    : `Waiting for ${s.players.find(p => p.id === s.hostId)?.name ?? 'the host'} to start.`;
}

function renderDone(s: LiveState): void {
  rememberLive(null);
  if (inGame) {
    G.dropTrap();
    G.leaveGame();
    inGame = false;
  }
  clearInterval(bannerTimer);
  show('summary');
  const ranked = [...s.players].sort((a, b) => b.total - a.total);
  const me = s.players.find(p => p.id === meId);
  const won = ranked[0]?.id === meId && (ranked.length < 2 || ranked[0].total > ranked[1].total);
  $('#smCode').textContent = `Live · ${s.mapName} · ${s.code}`;
  $('#smTitle').textContent = won ? 'You won' : ranked[0] && ranked.length > 1 && ranked[0].total === ranked[1].total ? 'A draw' : `${ranked[0]?.name} won`;
  showTotal(me?.total ?? 0, s.rounds * 5000);
  $('#smMissed').hidden = true;
  const rounds = s.history;
  $('#smTable').replaceChildren(
    h(
      'table',
      {},
      h('thead', {}, h('tr', {}, h('th', {}, 'Round'), ...ranked.map(p => h('th', { class: 'num' }, p.id === meId ? 'You' : p.name)))),
      h(
        'tbody',
        {},
        ...rounds.map(r => {
          const best = Math.max(...r.entries.map(e => e.points));
          return h(
            'tr',
            {},
            h('td', { class: 'pl' }, h('span', {}, String(r.round)), r.place),
            ...ranked.map(p => {
              const e = r.entries.find(x => x.playerId === p.id);
              return h('td', { class: 'num' + (e && e.points === best && best > 0 ? ' win' : '') }, e ? fmt(e.points) : '–');
            }),
          );
        }),
        h('tr', {}, h('td', {}, h('b', {}, 'Total')), ...ranked.map(p => h('td', { class: 'num' }, h('b', {}, fmt(p.total))))),
      ),
    ),
  );
  $('#smOthers').replaceChildren();
  const text =
    `🌍 Dead Reckoning · live · ${s.code}\n` + ranked.map((p, i) => `${i === 0 ? '🏆' : '·'} ${p.name}: *${fmt(p.total)}*`).join('\n');
  $<HTMLTextAreaElement>('#shareText').value = text;
  $('#smShareBox').hidden = false;
  const copy = $<HTMLButtonElement>('#copyBtn');
  copy.hidden = false;
  copy.textContent = 'Share result';
  copy.onclick = () => void shareOrCopy(text, copy);
  stopLive();
}
