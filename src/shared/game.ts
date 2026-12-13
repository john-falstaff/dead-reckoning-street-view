// Rules and types shared by the Worker and the browser.

export const ROUNDS = 5;
export const ROUND_SECONDS = 180;
/** Live matches: once one player locks a guess, everyone else has at most this long. */
export const LIVE_COUNTDOWN_SECONDS = 30;
/** Grace for network latency when a guess arrives just after the deadline. */
export const GRACE_MS = 3000;

export type LatLng = [number, number];

export interface MapDef {
  id: string;
  name: string;
  /** Continents (Natural Earth names) included; empty means all. */
  continents: string[];
  /** ISO 3166-1 alpha-2 codes included; empty means all in the continents. */
  countries: string[];
  /** Distance scale for scoring: points fall to about 37% of the maximum at this distance. About a tenth of the distance across the map. */
  scaleKm: number;
}

export const MAPS: MapDef[] = [
  { id: 'world', name: 'World', continents: [], countries: [], scaleKm: 1500 },
  { id: 'europe', name: 'Europe', continents: ['Europe'], countries: [], scaleKm: 500 },
  { id: 'americas', name: 'Americas', continents: ['North America', 'South America'], countries: [], scaleKm: 1200 },
  { id: 'asia', name: 'Asia', continents: ['Asia'], countries: [], scaleKm: 1000 },
  { id: 'africa', name: 'Africa', continents: ['Africa'], countries: [], scaleKm: 900 },
  { id: 'oceania', name: 'Oceania', continents: ['Oceania'], countries: [], scaleKm: 700 },
  { id: 'british-isles', name: 'British Isles', continents: [], countries: ['GB', 'IE', 'IM', 'JE', 'GG'], scaleKm: 120 },
];

export const mapById = (id: string): MapDef | undefined => MAPS.find(m => m.id === id);

export type PoolId = 'anywhere' | 'cities';

/** Which places a match draws from. `source` is the locations.source the pool uses. */
export const POOLS: { id: PoolId; name: string; short: string; source: string }[] = [
  { id: 'anywhere', name: 'Anywhere', short: '', source: 'generated' },
  { id: 'cities', name: 'Towns and cities', short: 'Towns and cities', source: 'urban' },
];

export const poolById = (id: string | null | undefined): (typeof POOLS)[number] => POOLS.find(p => p.id === id) ?? POOLS[0];

/** What a match is called in headings: "World", or "Europe · Towns and cities". */
export function matchName(mapId: string, pool: string): string {
  const map = mapById(mapId) ?? MAPS[0];
  const p = poolById(pool);
  return p.short ? `${map.name} · ${p.short}` : map.name;
}

const rad = (d: number) => (d * Math.PI) / 180;

export function haversineKm(a: LatLng, b: LatLng): number {
  const dLa = rad(b[0] - a[0]);
  const dLo = rad(b[1] - a[1]);
  const x = Math.sin(dLa / 2) ** 2 + Math.cos(rad(a[0])) * Math.cos(rad(b[0])) * Math.sin(dLo / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.min(1, Math.sqrt(x)));
}

/** Compass bearing from `a` to `b` in degrees: 0 is north, 90 is east. */
export function bearingDeg(a: LatLng, b: LatLng): number {
  const dLo = rad(b[1] - a[1]);
  const y = Math.sin(dLo) * Math.cos(rad(b[0]));
  const x = Math.cos(rad(a[0])) * Math.sin(rad(b[0])) - Math.sin(rad(a[0])) * Math.cos(rad(b[0])) * Math.cos(dLo);
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}

const ARROWS = ['↑', '↗', '→', '↘', '↓', '↙', '←', '↖'];

/** Which way a guess missed: an arrow pointing from the real place towards the guess, so ↗ means the guess was to the north-east. */
export const missArrow = (answer: LatLng, guess: LatLng): string => ARROWS[Math.round(bearingDeg(answer, guess) / 45) % 8];

export const MAX_POINTS = 5000;
/** A guess this close always gets full marks, whatever the map. */
export const FULL_MARKS_KM = 0.025;
/** The scoring rules new matches use. A match keeps the rules it was created with (`matches.scoring`), so everyone who plays it is scored the same way. */
export const SCORING = 2;

/**
 * Up to 5,000 points, falling away exponentially with distance.
 * Rules 2: 5000 × e^(−km/scale), rounded, so every bit of distance costs points. Only a guess within 25 m,
 * or close enough to round up to 5,000 (150 m on the world map), gets full marks.
 * Rules 1 (matches made before December 2026): full marks anywhere inside scale/60 (25 km on the world map), then the same decay.
 */
export function scoreFor(km: number, scaleKm: number, scoring: number = SCORING): number {
  if (scoring === 1) {
    const full = scaleKm / 60;
    return km <= full ? MAX_POINTS : Math.round(MAX_POINTS * Math.exp(-(km - full) / scaleKm));
  }
  return km <= FULL_MARKS_KM ? MAX_POINTS : Math.round(MAX_POINTS * Math.exp(-km / scaleKm));
}

/**
 * One round in a shared result: a square for the points and an arrow for which way the guess missed.
 * A near-exact guess is just 🎯, and a round with no guess is ⏱️.
 */
export function resultMark(r: { points: number; timedOut: boolean; pin: LatLng | null; answer: LatLng }): string {
  if (!r.pin) return r.timedOut ? '⏱️' : '🔴';
  if (r.points >= 4500) return '🎯';
  const square = r.points >= 3000 ? '🟢' : r.points >= 1500 ? '🟡' : r.points >= 500 ? '🟠' : '🔴';
  return square + missArrow(r.answer, r.pin);
}

export const todayUtc = (now = Date.now()): string => new Date(now).toISOString().slice(0, 10);

/** The day before a `YYYY-MM-DD` day. */
export const dayBefore = (day: string): string => new Date(Date.parse(day + 'T00:00:00Z') - 86_400_000).toISOString().slice(0, 10);

/**
 * How many days in a row a player has finished a daily match, given the days they did.
 * Today counts if it is there; if it isn't yet, the run up to yesterday still stands.
 */
export function streakDays(days: Iterable<string>, today: string): number {
  const played = new Set(days);
  let day = played.has(today) ? today : dayBefore(today);
  let n = 0;
  while (played.has(day)) {
    n++;
    day = dayBefore(day);
  }
  return n;
}

/* ---------- API shapes ---------- */

export interface Me {
  id: string;
  name: string;
  picture: string | null;
  isAdmin: boolean;
}

export interface MapInfo {
  id: string;
  name: string;
  /** How many places each pool has on this map. */
  places: Record<PoolId, number>;
}

export interface ActivePlay {
  playId: string;
  code: string;
  kind: MatchKind;
  map: string;
  mapName: string;
  roundsDone: number;
  deadline: number | null;
}

export interface MeResponse {
  me: Me;
  mapsKey: string;
  maps: MapInfo[];
  active: ActivePlay[];
  serverNow: number;
}

export type MatchKind = 'daily' | 'challenge' | 'live';

/** Today's match, as the home screen shows it. */
export interface DailyCard {
  /** The UTC day, `YYYY-MM-DD`. */
  day: string;
  /** Which daily the card is about: the one most players have started today, or else the one played most recently. */
  map: string;
  pool: PoolId;
  mapName: string;
  /** Null until someone has started it. */
  code: string | null;
  rounds: number;
  mine: { playId: string; roundsDone: number; finished: boolean; total: number } | null;
  /** Once you have finished: each round's real place and your guess, for drawing on the home screen's chart. */
  plot: { answer: LatLng; pin: LatLng | null }[] | null;
  /** Everyone who has started it. Totals are only filled in once you have finished, so nobody sees scores early. */
  players: { name: string; picture: string | null; me: boolean; finished: boolean; total: number | null }[];
  /** Days in a row you have finished a daily match. */
  streak: number;
  /** The last seven days, oldest first and ending today: whether you finished a daily match on each. */
  week: boolean[];
  /** The top score on yesterday's match, and whose it was (more than one name if they tied). */
  yesterday: { names: string[]; me: boolean; total: number } | null;
  /** When tomorrow's match starts. */
  nextAt: number;
  serverNow: number;
}

/** What the client needs to show a round. `pano` is null for seed locations without a stored panorama: the client then looks for the nearest one to `hint`. */
export interface RoundView {
  round: number;
  pano: string | null;
  hint: LatLng | null;
  heading: number;
  startedAt: number;
  deadline: number;
  pin: LatLng | null;
}

export interface RoundResult {
  round: number;
  place: string;
  answer: LatLng;
  pin: LatLng | null;
  km: number | null;
  points: number;
  timedOut: boolean;
}

export interface PlayState {
  id: string;
  code: string;
  kind: MatchKind;
  map: string;
  pool: PoolId;
  mapName: string;
  rounds: number;
  roundSeconds: number;
  total: number;
  results: RoundResult[];
  current: RoundView | null;
  finished: boolean;
  serverNow: number;
}

export interface MatchSummary {
  code: string;
  kind: MatchKind;
  map: string;
  pool: PoolId;
  mapName: string;
  rounds: number;
  createdBy: string | null;
  createdAt: number;
  myPlayId: string | null;
  myFinished: boolean;
  /** Everyone's results; only filled in once you have finished, so nobody sees answers early. */
  standings: Standing[] | null;
  playerCount: number;
}

export interface Standing {
  playerId: string;
  name: string;
  picture: string | null;
  total: number;
  finished: boolean;
  rounds: { round: number; km: number | null; points: number; pin: LatLng | null }[];
}

export interface HistoryItem {
  code: string;
  kind: MatchKind;
  map: string;
  pool: PoolId;
  mapName: string;
  playedAt: number;
  total: number;
  finished: boolean;
  /** Other players' totals on the same match, best first. */
  others: { name: string; total: number; finished: boolean }[];
}

/* ---------- Live match protocol ---------- */

export type LivePhase = 'lobby' | 'round' | 'reveal' | 'done';

export interface LivePlayer {
  id: string;
  name: string;
  picture: string | null;
  connected: boolean;
  ready: boolean;
  total: number;
  /** In a round: whether this player has locked a guess. */
  locked: boolean;
}

export interface LiveRevealEntry {
  playerId: string;
  pin: LatLng | null;
  km: number | null;
  points: number;
  timedOut: boolean;
}

export interface LiveState {
  code: string;
  map: string;
  mapName: string;
  rounds: number;
  phase: LivePhase;
  hostId: string;
  players: LivePlayer[];
  round: number; // 1-based; 0 in the lobby
  current: RoundView | null; // the viewer's own round view
  /** Set once the first guess is in. */
  countdownFrom: number | null;
  reveal: { place: string; answer: LatLng; entries: LiveRevealEntry[] } | null;
  history: { round: number; place: string; answer: LatLng; entries: LiveRevealEntry[] }[];
  /** When the next round starts on its own during a reveal. */
  autoNextAt: number | null;
  serverNow: number;
}

export type LiveClientMessage =
  | { t: 'ready'; ready: boolean }
  | { t: 'start' }
  | { t: 'pin'; round: number; lat: number; lng: number }
  | { t: 'guess'; round: number; lat: number; lng: number }
  | { t: 'next' }
  | { t: 'ping' };

export type LiveServerMessage =
  | { t: 'state'; state: LiveState }
  | { t: 'error'; message: string }
  | { t: 'pong'; serverNow: number };
