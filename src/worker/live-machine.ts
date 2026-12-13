// The rules of a live match, as plain functions over plain data so they can be tested without the Workers runtime.
// The LiveMatch Durable Object stores this state and calls these functions.

import {
  LIVE_COUNTDOWN_SECONDS,
  haversineKm,
  scoreFor,
  type LatLng,
  type LivePhase,
  type LiveRevealEntry,
  type LiveState,
} from '../shared/game';

export const MAX_PLAYERS = 8;
/** After a reveal, the next round starts by itself this long after the last player was ready, or after this long anyway. */
export const AUTO_NEXT_MS = 45_000;

export interface LivePlace {
  pano: string | null;
  lat: number;
  lng: number;
  heading: number;
  place: string;
}

export interface LiveInit {
  matchId: string;
  code: string;
  map: string;
  mapName: string;
  scaleKm: number;
  scoring: number;
  roundSeconds: number;
  places: LivePlace[];
  host: { id: string; name: string; picture: string | null };
}

interface Guess {
  pin: LatLng | null;
  lockedAt: number | null;
}

export interface Live {
  matchId: string;
  code: string;
  map: string;
  mapName: string;
  scaleKm: number;
  /** Missing on a match that was already running when scoring rules were first recorded: that means rules 1. */
  scoring?: number;
  roundSeconds: number;
  places: LivePlace[];
  hostId: string;
  players: { id: string; name: string; picture: string | null; total: number }[];
  phase: LivePhase;
  round: number;
  roundStartedAt: number;
  deadline: number;
  countdownFrom: number | null;
  guesses: Record<string, Guess>;
  nextVotes: string[];
  autoNextAt: number | null;
  history: { round: number; place: string; answer: LatLng; startedAt: number; deadline: number; entries: LiveRevealEntry[] }[];
  /** Set once the results are in D1. */
  saved: boolean;
}

export type Outcome = { ok: true; changed: boolean } | { ok: false; error: string };
const ok = (changed = true): Outcome => ({ ok: true, changed });
const err = (error: string): Outcome => ({ ok: false, error });

export function createLive(init: LiveInit): Live {
  return {
    matchId: init.matchId,
    code: init.code,
    map: init.map,
    mapName: init.mapName,
    scaleKm: init.scaleKm,
    scoring: init.scoring,
    roundSeconds: init.roundSeconds,
    places: init.places,
    hostId: init.host.id,
    players: [{ ...init.host, total: 0 }],
    phase: 'lobby',
    round: 0,
    roundStartedAt: 0,
    deadline: 0,
    countdownFrom: null,
    guesses: {},
    nextVotes: [],
    autoNextAt: null,
    history: [],
    saved: false,
  };
}

export function join(s: Live, who: { id: string; name: string; picture: string | null }): Outcome {
  const p = s.players.find(x => x.id === who.id);
  if (p) {
    const changed = p.name !== who.name || p.picture !== who.picture;
    p.name = who.name;
    p.picture = who.picture;
    return ok(changed);
  }
  if (s.phase !== 'lobby') return err('This match has already started.');
  if (s.players.length >= MAX_PLAYERS) return err('This match is full.');
  s.players.push({ ...who, total: 0 });
  return ok();
}

export function start(s: Live, playerId: string, now: number): Outcome {
  if (s.phase !== 'lobby') return ok(false);
  if (playerId !== s.hostId) return err('Only the player who made the match can start it.');
  if (s.players.length < 2) return err('Wait for someone to join first.');
  beginRound(s, now);
  return ok();
}

function beginRound(s: Live, now: number): void {
  s.phase = 'round';
  s.round += 1;
  s.roundStartedAt = now;
  s.deadline = now + s.roundSeconds * 1000;
  s.countdownFrom = null;
  s.guesses = Object.fromEntries(s.players.map(p => [p.id, { pin: null, lockedAt: null }]));
  s.nextVotes = [];
  s.autoNextAt = null;
}

const isPlayer = (s: Live, id: string) => s.players.some(p => p.id === id);

export function pin(s: Live, playerId: string, round: number, at: LatLng, now: number): Outcome {
  if (s.phase !== 'round' || round !== s.round || now > s.deadline || !isPlayer(s, playerId)) return ok(false);
  const g = s.guesses[playerId];
  if (!g || g.lockedAt != null) return ok(false);
  g.pin = at;
  return ok(false); // pins are private until the reveal: nobody needs telling
}

export function lockGuess(s: Live, playerId: string, round: number, at: LatLng, now: number): Outcome {
  if (s.phase !== 'round' || round !== s.round || !isPlayer(s, playerId)) return ok(false);
  const g = s.guesses[playerId];
  if (!g || g.lockedAt != null) return ok(false);
  if (now > s.deadline) return tick(s, now);
  g.pin = at;
  g.lockedAt = now;
  if (s.countdownFrom == null) {
    s.countdownFrom = now;
    s.deadline = Math.min(s.deadline, now + LIVE_COUNTDOWN_SECONDS * 1000);
  }
  if (s.players.every(p => s.guesses[p.id]?.lockedAt != null)) reveal(s, now);
  return ok();
}

function reveal(s: Live, now: number): void {
  const place = s.places[s.round - 1];
  const answer: LatLng = [place.lat, place.lng];
  const entries: LiveRevealEntry[] = s.players.map(p => {
    const g = s.guesses[p.id] ?? { pin: null, lockedAt: null };
    const km = g.pin ? haversineKm(g.pin, answer) : null;
    const points = km == null ? 0 : scoreFor(km, s.scaleKm, s.scoring ?? 1);
    p.total += points;
    return { playerId: p.id, pin: g.pin, km: km == null ? null : Math.round(km * 1000) / 1000, points, timedOut: g.lockedAt == null };
  });
  s.history.push({ round: s.round, place: place.place, answer, startedAt: s.roundStartedAt, deadline: s.deadline, entries });
  s.phase = 'reveal';
  s.nextVotes = [];
  s.autoNextAt = now + AUTO_NEXT_MS;
}

/** A player is ready for the next round. When everyone connected is ready, it starts. */
export function next(s: Live, playerId: string, connected: Set<string>, now: number): Outcome {
  if (s.phase !== 'reveal' || !isPlayer(s, playerId)) return ok(false);
  if (!s.nextVotes.includes(playerId)) s.nextVotes.push(playerId);
  const waiting = s.players.filter(p => connected.has(p.id) && !s.nextVotes.includes(p.id));
  if (!waiting.length) advance(s, now);
  return ok();
}

function advance(s: Live, now: number): void {
  if (s.round >= s.places.length) {
    s.phase = 'done';
    s.autoNextAt = null;
  } else {
    beginRound(s, now);
  }
}

/** Time has moved on: end a round whose clock ran out, or start the next round after a long reveal. */
export function tick(s: Live, now: number): Outcome {
  if (s.phase === 'round' && now >= s.deadline) {
    reveal(s, now);
    return ok();
  }
  if (s.phase === 'reveal' && s.autoNextAt != null && now >= s.autoNextAt) {
    advance(s, now);
    return ok();
  }
  return ok(false);
}

/** When the Durable Object should next wake up by itself. */
export function wakeAt(s: Live): number | null {
  if (s.phase === 'round') return s.deadline;
  if (s.phase === 'reveal') return s.autoNextAt;
  return null;
}

/** What one player is allowed to see. Other players' pins stay hidden until the reveal. */
export function viewFor(s: Live, playerId: string, connected: Set<string>, now: number): LiveState {
  const place = s.round > 0 ? s.places[s.round - 1] : null;
  const mine = s.guesses[playerId];
  const last = s.history[s.history.length - 1];
  return {
    code: s.code,
    map: s.map,
    mapName: s.mapName,
    rounds: s.places.length,
    phase: s.phase,
    hostId: s.hostId,
    players: s.players.map(p => ({
      id: p.id,
      name: p.name,
      picture: p.picture,
      connected: connected.has(p.id),
      ready: s.nextVotes.includes(p.id),
      total: p.total,
      locked: s.phase === 'round' ? s.guesses[p.id]?.lockedAt != null : false,
    })),
    round: s.round,
    current:
      s.phase === 'round' && place
        ? {
            round: s.round,
            pano: place.pano,
            hint: place.pano ? null : [place.lat, place.lng],
            heading: place.heading,
            startedAt: s.roundStartedAt,
            deadline: s.deadline,
            pin: mine?.pin ?? null,
          }
        : null,
    countdownFrom: s.phase === 'round' ? s.countdownFrom : null,
    reveal: s.phase === 'reveal' && last ? { place: last.place, answer: last.answer, entries: last.entries } : null,
    history: s.history.map(h => ({ round: h.round, place: h.place, answer: h.answer, entries: h.entries })),
    autoNextAt: s.phase === 'reveal' ? s.autoNextAt : null,
    serverNow: now,
  };
}
