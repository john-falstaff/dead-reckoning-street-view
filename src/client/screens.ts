import { POOLS, matchName, type DailyCard, type HistoryItem, type MatchSummary, type MeResponse, type PlayState, type PoolId } from '../shared/game';
import { ApiError, api, serverNow } from './api';
import { drawChart } from './chart';
import { forgetLive, lastLive } from './live';
import { renderStandings, showSummary } from './solo';
import { $, avatar, clock, fmt, h, icon, show } from './ui';

type Nav = (path: string, replace?: boolean) => void;

const remembered = (key: string, fallback: string): string => {
  try {
    return localStorage.getItem(key) || fallback;
  } catch {
    return fallback;
  }
};
const remember = (key: string, value: string): void => {
  try {
    localStorage.setItem(key, value);
  } catch {
    // private mode
  }
};

const SIGNIN_MESSAGES: Record<string, string> = {
  'not-invited': 'That Google account has not been invited yet. Ask for an invite link, then open it on this device.',
  'not-configured': 'Google sign-in is not set up on the server yet.',
  cancelled: 'Sign-in was cancelled.',
  expired: 'That sign-in took too long. Try again.',
  failed: 'Sign-in did not work. Try again.',
};

export function renderSignin(): void {
  show('signin');
  const params = new URLSearchParams(location.search);
  const invite = params.get('invite');
  const why = params.get('signin');
  const msg = $('#signinMsg');
  const next = location.pathname === '/' ? '/' : location.pathname;
  const q = new URLSearchParams({ next });
  if (invite && invite !== 'invalid') q.set('invite', invite);
  $<HTMLAnchorElement>('#googleBtn').href = '/auth/login?' + q.toString();
  if (invite === 'invalid') {
    msg.textContent = 'That invite link has already been used or has expired. Ask for a new one.';
    msg.hidden = false;
  } else if (invite) {
    msg.textContent = 'You have been invited. Sign in with Google to join.';
    msg.className = 'note';
    msg.hidden = false;
  } else if (why && SIGNIN_MESSAGES[why]) {
    msg.textContent = SIGNIN_MESSAGES[why];
    msg.hidden = false;
  } else msg.hidden = true;
  const local = location.hostname === 'localhost' || location.hostname === '127.0.0.1';
  const dev = $<HTMLFormElement>('#devForm');
  dev.hidden = !local;
  dev.onsubmit = e => {
    e.preventDefault();
    const name = $<HTMLInputElement>('#devName').value.trim() || 'Tester';
    location.href = '/auth/dev?' + new URLSearchParams({ name, email: `${name.toLowerCase().replace(/\W+/g, '.')}@example.com`, next }).toString();
  };
}

export function renderHome(me: MeResponse, nav: Nav): void {
  show('home');

  // The menu opens from the player's picture.
  const menu = $<HTMLDialogElement>('#menu');
  $('#menuBtn').replaceChildren(avatar(me.me.name, me.me.picture));
  $('#menuAvatar').replaceChildren(avatar(me.me.name, me.me.picture));
  $('#menuName').textContent = me.me.name;
  $('#menuBtn').onclick = () => menu.showModal();
  $('#menuClose').onclick = () => menu.close();
  menu.onclick = e => {
    // A tap on the dimmed page behind, or on a link that goes somewhere, closes it.
    if (e.target === menu || (e.target as Element).closest('a[data-link]')) menu.close();
  };
  clearInterval(dailyTimer);
  myName = me.me.name;
  myPicture = me.me.picture;
  const params = new URLSearchParams(location.search);
  const homeMsg = $('#homeMsg');
  homeMsg.hidden = !params.get('invite');
  if (params.get('invite')) homeMsg.textContent = 'You are already signed in, so that invite link was not needed.';

  // Map and pool choice, remembered between visits. A map with too few places in the chosen pool is greyed out.
  const sel = $<HTMLSelectElement>('#mapSel');
  const poolSel = $<HTMLSelectElement>('#poolSel');
  poolSel.replaceChildren(...POOLS.map(p => h('option', { value: p.id }, p.name)));
  poolSel.value = POOLS.some(p => p.id === remembered('dr-pool', 'anywhere')) ? remembered('dr-pool', 'anywhere') : 'anywhere';
  const fillMaps = () => {
    const pool = poolSel.value as PoolId;
    const want = sel.value || remembered('dr-map', 'world');
    sel.replaceChildren(
      ...me.maps.map(m => {
        const o = h('option', { value: m.id }, m.name);
        if ((m.places[pool] ?? 0) < 5) o.disabled = true;
        return o;
      }),
    );
    const usable = me.maps.filter(m => (m.places[pool] ?? 0) >= 5);
    sel.value = usable.some(m => m.id === want) ? want : (usable[0]?.id ?? 'world');
    $('#mapNote').textContent = usable.length ? '' : 'These places are still being loaded. Try Anywhere for now.';
  };
  fillMaps();
  sel.onchange = () => {
    remember('dr-map', sel.value);
    showOther();
  };
  poolSel.onchange = () => {
    remember('dr-pool', poolSel.value);
    fillMaps();
    showOther();
  };
  const choice = () => ({ map: sel.value, pool: poolSel.value });

  // Unfinished games: one line each, the three most recent. Older ones are still in History.
  const resume = $('#resume');
  const syncResume = () => {
    $('#resumeBox').hidden = !resume.children.length;
  };
  const line = (ico: string, title: string, sub: string, href: string, go: string, drop: (el: HTMLElement) => void): HTMLElement => {
    const el = h(
      'div',
      { class: 'row-item' },
      icon(ico),
      h('div', { class: 'row-text' }, h('b', {}, title), h('span', {}, sub)),
      h('a', { class: 'btn small', href, 'data-link': true }, go),
      h('button', { class: 'ico-btn', type: 'button', 'aria-label': `Remove: ${title}`, onclick: () => drop(el) }, icon('x')),
    );
    return el;
  };
  /** Asks before giving a game up, in place of its line. */
  const askGiveUp = (el: HTMLElement, a: MeResponse['active'][number]) => {
    const before = [...el.childNodes];
    const back = () => {
      el.classList.remove('asking');
      el.replaceChildren(...before);
    };
    const yes = h('button', { class: 'btn small primary', type: 'button' }, 'Give up');
    yes.onclick = async () => {
      yes.disabled = true;
      try {
        await api(`/api/plays/${a.playId}/give-up`, {});
        el.remove();
        syncResume();
      } catch (e) {
        back();
        homeMsg.textContent = (e as Error).message;
        homeMsg.hidden = false;
      }
    };
    el.classList.add('asking');
    el.replaceChildren(
      h('div', { class: 'row-text' }, h('b', {}, 'Give up this game?'), h('span', {}, a.roundsDone ? 'It ends with the points you have so far.' : 'It ends with no points.')),
      yes,
      h('button', { class: 'btn small', type: 'button', onclick: back }, 'Keep'),
    );
  };
  resume.replaceChildren();
  for (const a of me.active.slice(0, 3)) {
    const left = a.deadline ? a.deadline - serverNow() : null;
    const status = left != null && left > 0 ? `round ${a.roundsDone + 1} · ${clock(left)} left` : `${a.roundsDone} of 5 rounds played`;
    const el = line(a.kind === 'daily' ? 'day' : 'flag', a.kind === 'daily' ? 'Daily match' : 'Challenge', `${a.mapName} · ${status}`, `/play/${a.playId}`, 'Carry on', row => askGiveUp(row, a));
    el.dataset.play = a.playId;
    resume.append(el);
  }
  // A live match this browser was in a short while ago. It is dropped once it turns out to be over.
  const live = lastLive();
  if (live) {
    const dropLive = (el: HTMLElement) => {
      forgetLive();
      el.remove();
      syncResume();
    };
    const el = line('live', 'Live match', `Code ${live} · rejoin if it is still going`, `/live/${live}`, 'Rejoin', dropLive);
    resume.append(el);
    api<MatchSummary>(`/api/matches/${encodeURIComponent(live)}`).then(
      m => m.myFinished && dropLive(el),
      e => e instanceof ApiError && e.status === 404 && dropLive(el),
    );
  }
  syncResume();

  const busy = (b: HTMLButtonElement, fn: () => Promise<void>) => async () => {
    if (b.disabled) return;
    b.disabled = true;
    try {
      await fn();
    } catch (e) {
      homeMsg.textContent = (e as Error).message;
      homeMsg.hidden = false;
    } finally {
      b.disabled = false;
    }
  };
  // Today's match. Until the card has loaded, the button plays the daily for the map chosen below.
  let card: DailyCard | null = null;
  const daily = $<HTMLButtonElement>('#dailyBtn');
  daily.onclick = busy(daily, async () => {
    if (card?.mine?.finished && card.code) return nav(`/m/${encodeURIComponent(card.code)}`);
    if (card?.mine) return nav(`/play/${card.mine.playId}`);
    const r = await api<{ playId: string }>('/api/daily', card ? { map: card.map, pool: card.pool } : choice());
    nav(`/play/${r.playId}`);
  });
  // The daily on another map is still there, as a quiet link under the other ways to play.
  const other = $<HTMLButtonElement>('#otherDaily');
  const showOther = () => {
    const c = choice();
    other.hidden = !card || (c.map === card.map && c.pool === card.pool);
    other.textContent = `Today's match on ${matchName(c.map, c.pool)} instead`;
  };
  other.onclick = busy(other, async () => {
    const r = await api<{ playId: string }>('/api/daily', choice());
    nav(`/play/${r.playId}`);
  });
  const loadDaily = async () => {
    try {
      card = await api<DailyCard>('/api/daily');
    } catch {
      return; // the card is a bonus: the plain button still works
    }
    if ($('#home').hidden) return;
    showDaily(card);
    showOther();
    // A daily in progress is on the card, so it doesn't need a line of its own below.
    resume.querySelector(`[data-play="${card.mine?.playId ?? ''}"]`)?.remove();
    syncResume();
  };
  resetDaily();
  showOther();
  void loadDaily();
  dailyTimer = window.setInterval(() => {
    if ($('#home').hidden) return clearInterval(dailyTimer);
    if (!card) return;
    if (serverNow() >= card.nextAt) {
      card = null;
      void loadDaily(); // midnight UTC: a new match
    } else showDailyClock(card);
  }, 20_000);
  const liveBtn = $<HTMLButtonElement>('#liveBtn');
  liveBtn.onclick = busy(liveBtn, async () => {
    const r = await api<{ code: string }>('/api/matches', { kind: 'live', ...choice() });
    nav(`/live/${r.code}`);
  });
  const challenge = $<HTMLButtonElement>('#challengeBtn');
  challenge.onclick = busy(challenge, async () => {
    const r = await api<{ playId: string }>('/api/matches', { kind: 'challenge', ...choice() });
    nav(`/play/${r.playId}`);
  });
  $<HTMLFormElement>('#joinForm').onsubmit = async e => {
    e.preventDefault();
    const code = $<HTMLInputElement>('#joinCode').value.trim().toUpperCase().replace(/\s+/g, '');
    if (code) nav(`/m/${encodeURIComponent(code)}`);
  };

  // Invites (admin)
  const inviteBtn = $<HTMLButtonElement>('#inviteBtn');
  inviteBtn.hidden = !me.me.isAdmin;
  inviteBtn.onclick = async () => {
    const r = await api<{ url: string }>('/api/invites', {});
    $('#inviteBox').hidden = false;
    $<HTMLInputElement>('#inviteUrl').value = r.url;
  };
  const inviteCopy = $<HTMLButtonElement>('#inviteCopy');
  inviteCopy.onclick = async () => {
    await navigator.clipboard.writeText($<HTMLInputElement>('#inviteUrl').value).catch(() => {});
    inviteCopy.textContent = 'Copied';
  };
  $('#signoutBtn').onclick = async () => {
    await api('/auth/logout', {});
    location.href = '/';
  };
}

/* ---------- Today's match, on the home screen ---------- */

let dailyTimer = 0;
/** The signed-in player, for their own line on the card before they have played. */
let myName = '';
let myPicture: string | null = null;

/** The card before its details arrive. */
function resetDaily(): void {
  $('#dyDate').textContent = "Today's match";
  $('#dyName').textContent = "Today's match";
  $('#dyNote').hidden = true;
  $('#dyWho').hidden = true;
  $('#dyStats').hidden = true;
  $('#dailyBtn').className = 'btn primary big-btn';
  $('#dailyBtn').replaceChildren("Play today's match", h('small', {}, 'Same five places for everyone today'));
  drawChart($('#dyChart'), 'world', null);
}

const dayText = (day: string): string =>
  new Date(day + 'T00:00:00Z').toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });

/** "5h 12m", "42m", or "under a minute". */
function span(ms: number): string {
  const mins = Math.floor(Math.max(0, ms) / 60_000);
  if (mins < 1) return 'under 1m';
  return mins >= 60 ? `${Math.floor(mins / 60)}h ${mins % 60}m` : `${mins}m`;
}

function showDaily(c: DailyCard): void {
  $('#dyDate').textContent = `Today's match · ${dayText(c.day)}`;
  $('#dyName').textContent = c.mapName;
  // The chart is bare until you have played; then it shows the five places and where you put them.
  drawChart($('#dyChart'), c.map, c.plot);
  const note = $('#dyNote');
  note.hidden = !!c.plot;
  note.textContent = `${c.rounds === 5 ? 'Five' : c.rounds} places, somewhere on this chart.`;

  // Who has played. You are always on the list; scores appear once you have finished.
  const row = (name: string, picture: string | null, me: boolean, state: string, rank?: number) =>
    h(
      'li',
      { class: (me ? 'me ' : '') + (rank ? 'done' : '') },
      rank ? h('span', { class: 'rank' }, String(rank)) : null,
      avatar(name, picture),
      h('span', { class: 'name' }, me ? 'You' : name),
      h('span', { class: 'state' }, state),
    );
  const rows = c.players.map((p, i) => {
    if (p.total != null) return row(p.name, p.picture, p.me, fmt(p.total), i + 1);
    const state = p.finished ? 'played' : p.me ? `round ${Math.min(c.rounds, (c.mine?.roundsDone ?? 0) + 1)} of ${c.rounds}` : 'playing';
    return row(p.name, p.picture, p.me, state);
  });
  if (!c.mine) rows.push(row(myName, myPicture, true, 'not yet'));
  const who = $('#dyWho');
  who.replaceChildren(...rows);
  who.hidden = false;

  const btn = $('#dailyBtn');
  if (c.mine?.finished) {
    btn.className = 'btn big-btn';
    btn.replaceChildren('See the results', h('small', {}, `You scored ${fmt(c.mine.total)}`));
  } else if (c.mine) {
    btn.className = 'btn primary big-btn';
    btn.replaceChildren('Carry on', h('small', {}, 'The clock keeps running while you are away'));
  } else {
    btn.className = 'btn primary big-btn';
    btn.replaceChildren("Play today's match", h('small', {}, c.players.length ? 'Same five places they played' : 'Nobody has played yet: be the first'));
  }
  showDailyClock(c);
}

/** The three figures under the button. Redrawn as the clock runs down. */
function showDailyClock(c: DailyCard): void {
  const done = !!c.mine?.finished;
  const stat = (label: string, value: string, extra: Node | string | null = null) =>
    h('div', {}, h('span', { class: 'eyebrow' }, label), h('b', {}, value), typeof extra === 'string' ? h('small', {}, extra) : extra);
  // The last seven days as dots; today's is ringed in the accent until it is played.
  const pips = h('span', { class: 'pips', role: 'img', 'aria-label': `Played ${c.week.filter(Boolean).length} of the last 7 days` });
  c.week.forEach((on, i) => pips.append(h('i', { class: on ? 'on' : i === c.week.length - 1 ? 'today' : '' })));
  const y = c.yesterday;
  const stats = $('#dyStats');
  stats.replaceChildren(
    stat('Streak', `${c.streak} ${c.streak === 1 ? 'day' : 'days'}`, pips),
    stat('Yesterday', y ? fmt(y.total) : '–', !y ? 'Nobody played' : y.names.length > 1 ? `${y.names.join(' and ')} tied` : y.me ? 'You came top' : `${y.names[0]} came top`),
    stat(done ? 'Next match in' : 'Ends in', span(c.nextAt - serverNow())),
  );
  stats.hidden = false;
}

export async function renderMatch(code: string, nav: Nav, meId: string): Promise<void> {
  const m = await api<MatchSummary>(`/api/matches/${encodeURIComponent(code)}`);
  if (m.kind === 'live') {
    if (!m.myFinished) return nav(`/live/${m.code}`, true);
  }
  // Finished: show your own results, the standings and the share button.
  if (m.myFinished && m.myPlayId) {
    return showSummary(await api<PlayState>(`/api/plays/${m.myPlayId}`), meId, m);
  }
  show('match');
  $('#mtCode').textContent = `${m.kind === 'daily' ? 'Daily' : m.kind === 'live' ? 'Live' : 'Challenge'} · ${m.mapName} · ${m.code}`;
  const play = $<HTMLButtonElement>('#mtPlay');
  play.hidden = true;
  if (m.myPlayId) {
    $('#mtTitle').textContent = 'In progress';
    $('#mtText').textContent = 'You have started this match. The clock kept running while you were away.';
    play.hidden = false;
    play.textContent = 'Carry on';
    play.onclick = () => nav(`/play/${m.myPlayId}`);
  } else {
    $('#mtTitle').textContent = m.kind === 'daily' ? "Today's match" : 'A challenge';
    $('#mtText').textContent =
      `${m.rounds} rounds, three minutes each, on ${m.mapName}.` +
      (m.playerCount ? ` ${m.playerCount} ${m.playerCount === 1 ? 'person has' : 'people have'} played it. You see their scores when you finish.` : '');
    play.hidden = false;
    play.textContent = 'Play';
    play.onclick = async () => {
      play.disabled = true;
      try {
        const r = await api<{ playId: string }>(`/api/matches/${encodeURIComponent(m.code)}/play`, {});
        nav(`/play/${r.playId}`);
      } finally {
        play.disabled = false;
      }
    };
  }
  renderStandings($('#mtStandings'), m, meId);
}

export async function renderHistory(): Promise<void> {
  show('history');
  const list = $('#hsList');
  list.replaceChildren(h('p', { class: 'note' }, 'Loading…'));
  const items = await api<HistoryItem[]>('/api/history');
  if (!items.length) {
    list.replaceChildren(h('p', { class: 'note' }, 'No games yet.'));
    return;
  }
  list.replaceChildren(
    h(
      'div',
      { class: 'hist' },
      ...items.map(i => {
        const best = i.others.filter(o => o.finished)[0];
        const vs = i.others.length
          ? i.others.map(o => `${o.name} ${fmt(o.total)}${o.finished ? '' : '…'}`).join(' · ')
          : i.kind === 'daily'
            ? 'Daily'
            : 'Nobody else yet';
        const won = i.finished && (!best || i.total > best.total) && i.others.length > 0;
        return h(
          'a',
          { href: `/m/${encodeURIComponent(i.code)}`, 'data-link': true },
          h(
            'span',
            {},
            h('b', {}, `${i.kind === 'live' ? 'Live' : i.kind === 'daily' ? 'Daily' : 'Challenge'} · ${i.mapName}`),
            h('br'),
            h('span', { class: 'vs' }, `${new Date(i.playedAt).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })} · ${vs}`),
          ),
          h('b', { class: 'mono' + (won ? ' win' : '') }, i.finished ? fmt(i.total) : 'unfinished'),
        );
      }),
    ),
  );
}
