import type { Env } from './env';
import type { Player } from './auth';
import { HttpError, randomToken, shortCode } from './http';
import {
  GRACE_MS,
  MAPS,
  POOLS,
  matchName,
  poolById,
  ROUNDS,
  ROUND_SECONDS,
  dayBefore,
  haversineKm,
  mapById,
  SCORING,
  scoreFor,
  streakDays,
  todayUtc,
  type ActivePlay,
  type DailyCard,
  type HistoryItem,
  type LatLng,
  type MapDef,
  type MapInfo,
  type MatchKind,
  type MatchSummary,
  type PoolId,
  type PlayState,
  type RoundResult,
  type RoundView,
  type Standing,
} from '../shared/game';

/* ---------- The location pool ---------- */

interface CountryGroup {
  country: string;
  continent: string;
  source: string;
  n: number;
}

let groupCache: { at: number; groups: CountryGroup[] } | null = null;

async function countryGroups(env: Env): Promise<CountryGroup[]> {
  if (groupCache && Date.now() - groupCache.at < 10 * 60_000) return groupCache.groups;
  const { results } = await env.DB.prepare(
    'SELECT country, continent, source, count(*) AS n FROM locations WHERE active = 1 GROUP BY country, continent, source',
  ).all<CountryGroup>();
  groupCache = { at: Date.now(), groups: results };
  return results;
}

export const forgetPoolCache = (): void => {
  groupCache = null;
};

const inMap = (map: MapDef, g: CountryGroup): boolean =>
  map.countries.length ? map.countries.includes(g.country) : map.continents.length ? map.continents.includes(g.continent) : true;

/** The towns-and-cities pool uses only its own places. The anywhere pool uses generated places, or the starter towns until a map has any. */
function groupsFor(map: MapDef, pool: PoolId, groups: CountryGroup[]): CountryGroup[] {
  const mine = groups.filter(g => inMap(map, g));
  const source = poolById(pool).source;
  const own = mine.filter(g => g.source === source);
  if (own.length || pool !== 'anywhere') return own;
  return mine.filter(g => g.source === 'seed');
}

export async function mapInfo(env: Env): Promise<MapInfo[]> {
  const groups = await countryGroups(env);
  const count = (m: MapDef, pool: PoolId) => groupsFor(m, pool, groups).reduce((a, g) => a + g.n, 0);
  return MAPS.map(m => ({
    id: m.id,
    name: m.name,
    places: Object.fromEntries(POOLS.map(p => [p.id, count(m, p.id)])) as Record<PoolId, number>,
  }));
}

interface LocationRow {
  id: number;
  pano: string | null;
  lat: number;
  lng: number;
  heading: number;
  place: string;
}

/** Picks distinct places, spread across countries in proportion to how many places each country has in the pool. */
export async function pickLocations(env: Env, map: MapDef, poolId: PoolId, count: number): Promise<LocationRow[]> {
  const pool = groupsFor(map, poolId, await countryGroups(env));
  if (!pool.length) throw new HttpError(503, `There are no places for ${matchName(map.id, poolId)} yet.`);
  const picked: LocationRow[] = [];
  let available = pool.slice();
  for (let attempts = 0; picked.length < count && attempts < count * 6; attempts++) {
    if (!available.length) available = pool.slice(); // fewer countries than rounds: allow repeats
    const total = available.reduce((a, g) => a + g.n, 0);
    let r = Math.random() * total;
    let gi = 0;
    while (gi < available.length - 1 && (r -= available[gi].n) > 0) gi++;
    const g = available[gi];
    available.splice(gi, 1);
    const row = await env.DB.prepare(
      'SELECT id, pano, lat, lng, heading, place FROM locations WHERE active = 1 AND country = ? AND source = ? LIMIT 1 OFFSET ?',
    )
      .bind(g.country, g.source, Math.floor(Math.random() * g.n))
      .first<LocationRow>();
    if (!row || picked.some(p => p.id === row.id)) continue;
    if (row.pano && !(await panoStillThere(env, row))) continue;
    picked.push(row);
  }
  if (picked.length < count) throw new HttpError(503, 'Could not find enough places. Try again.');
  return picked;
}

/** Google sometimes retires panoramas. With a server key, check each one when a match is made and retire it from the pool if it has gone. */
async function panoStillThere(env: Env, row: LocationRow): Promise<boolean> {
  if (!env.MAPS_SERVER_KEY || !row.pano) return true;
  try {
    const u = new URL('https://maps.googleapis.com/maps/api/streetview/metadata');
    u.search = new URLSearchParams({ pano: row.pano, key: env.MAPS_SERVER_KEY }).toString();
    const res = await fetch(u, { signal: AbortSignal.timeout(4000) });
    const data = (await res.json()) as { status: string; location?: { lat: number; lng: number } };
    if (data.status === 'OK' && data.location) {
      row.lat = data.location.lat;
      row.lng = data.location.lng;
      return true;
    }
    if (data.status === 'ZERO_RESULTS' || data.status === 'NOT_FOUND') {
      await env.DB.prepare('UPDATE locations SET active = 0 WHERE id = ?').bind(row.id).run();
      return false;
    }
    return true; // quota or key trouble: don't punish the location
  } catch {
    return true;
  }
}

/* ---------- Matches ---------- */

export interface MatchRow {
  id: string;
  code: string;
  kind: MatchKind;
  map: string;
  pool: PoolId;
  rounds: number;
  round_seconds: number;
  scoring: number;
  created_by: string | null;
  created_at: number;
}

export interface MatchRound {
  round: number;
  pano: string | null;
  lat: number;
  lng: number;
  heading: number;
  place: string;
}

export async function createMatch(
  env: Env,
  kind: MatchKind,
  mapId: string,
  pool: PoolId,
  createdBy: string | null,
  fixed?: { id: string; code: string },
): Promise<MatchRow> {
  const map = mapById(mapId);
  if (!map) throw new HttpError(400, 'Unknown map.');
  const places = await pickLocations(env, map, pool, ROUNDS);
  for (let attempt = 0; attempt < 3; attempt++) {
    const row: MatchRow = {
      id: fixed?.id ?? randomToken(12),
      code: fixed?.code ?? shortCode(),
      kind,
      map: map.id,
      pool,
      rounds: ROUNDS,
      round_seconds: ROUND_SECONDS,
      scoring: SCORING,
      created_by: createdBy,
      created_at: Date.now(),
    };
    try {
      await env.DB.batch([
        env.DB.prepare(
          'INSERT INTO matches (id, code, kind, map, pool, rounds, round_seconds, scoring, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        ).bind(
          row.id,
          row.code,
          row.kind,
          row.map,
          row.pool,
          row.rounds,
          row.round_seconds,
          row.scoring,
          row.created_by,
          row.created_at,
        ),
        ...places.map((p, i) =>
          env.DB.prepare(
            'INSERT INTO match_rounds (match_id, round, location_id, pano, lat, lng, heading, place) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
          ).bind(row.id, i + 1, p.id, p.pano, p.lat, p.lng, p.heading, p.place),
        ),
      ]);
      return row;
    } catch (e) {
      if (!String(e).includes('UNIQUE')) throw e;
      if (fixed) {
        // Someone else made today's match a moment ago: use theirs.
        const existing = await matchById(env, fixed.id);
        if (existing) return existing;
      }
    }
  }
  throw new HttpError(500, 'Could not create the match.');
}

const matchById = (env: Env, id: string) => env.DB.prepare('SELECT * FROM matches WHERE id = ?').bind(id).first<MatchRow>();

export async function matchByCode(env: Env, code: string): Promise<MatchRow> {
  const m = await env.DB.prepare('SELECT * FROM matches WHERE code = ?').bind(code.trim().toUpperCase()).first<MatchRow>();
  if (!m) throw new HttpError(404, 'No match with that code.');
  return m;
}

export async function matchRounds(env: Env, matchId: string): Promise<MatchRound[]> {
  const { results } = await env.DB.prepare('SELECT round, pano, lat, lng, heading, place FROM match_rounds WHERE match_id = ? ORDER BY round')
    .bind(matchId)
    .all<MatchRound>();
  return results;
}

/** Today's match for a map and pool: the same five places for everyone, made on first request. */
export async function dailyMatch(env: Env, mapId: string, pool: PoolId): Promise<MatchRow> {
  const map = mapById(mapId);
  if (!map) throw new HttpError(400, 'Unknown map.');
  const day = todayUtc();
  const id = `daily:${day}:${map.id}` + (pool === 'anywhere' ? '' : `:${pool}`);
  const existing = await matchById(env, id);
  if (existing) return existing;
  const code = [day, map.id === 'world' ? '' : map.id, pool === 'anywhere' ? '' : pool].filter(Boolean).join('-').toUpperCase();
  return createMatch(env, 'daily', map.id, pool, null, { id, code });
}

/** The daily match most players have started on a day, whichever map and pool it is on. Earliest started wins a tie. */
function busiestDaily(env: Env, day: string): Promise<MatchRow | null> {
  // Daily ids are `daily:<day>:<map>…`, and ';' is the character after ':', so this range is every daily of that day.
  return env.DB.prepare(
    `SELECT m.* FROM matches m JOIN plays pl ON pl.match_id = m.id
      WHERE m.id >= ? AND m.id < ?
      GROUP BY m.id ORDER BY count(pl.id) DESC, min(pl.started_at) LIMIT 1`,
  )
    .bind(`daily:${day}:`, `daily:${day};`)
    .first<MatchRow>();
}

/**
 * Today's match for the home screen. There is a daily for every map and pool, so friends could each play a different one.
 * The card therefore shows the one most players have started today; before anyone has, the map and pool of the last daily anyone played.
 */
export async function dailyCard(env: Env, player: Player): Promise<DailyCard> {
  const now = Date.now();
  const day = todayUtc(now);
  const match = await busiestDaily(env, day);
  let map = match?.map ?? 'world';
  let pool: PoolId = match?.pool ?? 'anywhere';
  if (!match) {
    const last = await env.DB.prepare(
      `SELECT m.map, m.pool FROM plays pl JOIN matches m ON m.id = pl.match_id WHERE m.kind = 'daily' ORDER BY pl.started_at DESC LIMIT 1`,
    ).first<{ map: string; pool: string }>();
    if (last && mapById(last.map)) {
      map = last.map;
      pool = poolById(last.pool).id;
    }
  }

  let mine: DailyCard['mine'] = null;
  let plot: DailyCard['plot'] = null;
  let players: DailyCard['players'] = [];
  if (match) {
    const { results } = await env.DB.prepare(
      `SELECT pl.id, pl.player_id, p.name, p.picture, pl.total, pl.finished_at FROM plays pl JOIN players p ON p.id = pl.player_id
        WHERE pl.match_id = ? ORDER BY pl.started_at`,
    )
      .bind(match.id)
      .all<{ id: string; player_id: string; name: string; picture: string | null; total: number; finished_at: number | null }>();
    const me = results.find(r => r.player_id === player.id);
    if (me) {
      const done = await env.DB.prepare('SELECT count(*) AS n FROM play_rounds WHERE play_id = ? AND locked_at IS NOT NULL').bind(me.id).first<{ n: number }>();
      mine = { playId: me.id, roundsDone: done?.n ?? 0, finished: me.finished_at != null, total: me.total };
      if (mine.finished) {
        const { results: rounds } = await env.DB.prepare(
          `SELECT mr.lat, mr.lng, pr.pin_lat, pr.pin_lng FROM match_rounds mr
             LEFT JOIN play_rounds pr ON pr.play_id = ? AND pr.round = mr.round
            WHERE mr.match_id = ? ORDER BY mr.round`,
        )
          .bind(me.id, match.id)
          .all<{ lat: number; lng: number; pin_lat: number | null; pin_lng: number | null }>();
        plot = rounds.map(r => ({ answer: [r.lat, r.lng], pin: r.pin_lat != null && r.pin_lng != null ? [r.pin_lat, r.pin_lng] : null }));
      }
    }
    const showScores = !!mine?.finished;
    players = results.map(r => ({
      name: r.name,
      picture: r.picture,
      me: r.player_id === player.id,
      finished: r.finished_at != null,
      total: showScores && r.finished_at != null ? r.total : null,
    }));
    // Once you can see scores: best first, with anyone still playing at the end.
    if (showScores) players.sort((a, b) => (b.total ?? -1) - (a.total ?? -1));
  }

  // A day counts towards the streak if the daily was started on its own day and finished.
  const { results: days } = await env.DB.prepare(
    `SELECT DISTINCT substr(m.id, 7, 10) AS day FROM plays pl JOIN matches m ON m.id = pl.match_id
      WHERE pl.player_id = ? AND m.kind = 'daily' AND pl.finished_at IS NOT NULL
        AND date(pl.started_at / 1000, 'unixepoch') = substr(m.id, 7, 10)
      ORDER BY day DESC LIMIT 400`,
  )
    .bind(player.id)
    .all<{ day: string }>();

  let yesterday: DailyCard['yesterday'] = null;
  const before = await busiestDaily(env, dayBefore(day));
  if (before) {
    const { results } = await env.DB.prepare(
      `SELECT pl.player_id, p.name, pl.total FROM plays pl JOIN players p ON p.id = pl.player_id
        WHERE pl.match_id = ? AND pl.finished_at IS NOT NULL ORDER BY pl.total DESC`,
    )
      .bind(before.id)
      .all<{ player_id: string; name: string; total: number }>();
    const best = results.filter(r => r.total === results[0].total);
    if (best.length) yesterday = { names: best.map(r => r.name), me: best.some(r => r.player_id === player.id), total: best[0].total };
  }

  const finishedDays = new Set(days.map(d => d.day));
  const week: boolean[] = [];
  for (let d = day; week.length < 7; d = dayBefore(d)) week.unshift(finishedDays.has(d));

  return {
    day,
    map,
    pool,
    mapName: matchName(map, pool),
    code: match?.code ?? null,
    rounds: match?.rounds ?? ROUNDS,
    mine,
    plot,
    players,
    streak: streakDays(finishedDays, day),
    week,
    yesterday,
    nextAt: Date.parse(day + 'T00:00:00Z') + 86_400_000,
    serverNow: now,
  };
}

/* ---------- Plays (one player's run through a daily or challenge match) ---------- */

export async function startPlay(env: Env, match: MatchRow, player: Player): Promise<string> {
  if (match.kind === 'live') throw new HttpError(400, 'Live matches are played together: open the live link.');
  await env.DB.prepare('INSERT OR IGNORE INTO plays (id, match_id, player_id, started_at) VALUES (?, ?, ?, ?)')
    .bind(randomToken(12), match.id, player.id, Date.now())
    .run();
  const row = await env.DB.prepare('SELECT id FROM plays WHERE match_id = ? AND player_id = ?').bind(match.id, player.id).first<{ id: string }>();
  return row!.id;
}

interface PlayRow {
  id: string;
  match_id: string;
  player_id: string;
  finished_at: number | null;
  total: number;
  code: string;
  kind: MatchKind;
  map: string;
  pool: PoolId;
  rounds: number;
  round_seconds: number;
  scoring: number;
}

interface PlayRoundRow {
  round: number;
  started_at: number;
  deadline: number;
  pin_lat: number | null;
  pin_lng: number | null;
  locked_at: number | null;
  timed_out: number;
  km: number | null;
  points: number | null;
  pano: string | null;
  lat: number;
  lng: number;
  heading: number;
  place: string;
}

async function playRow(env: Env, playId: string, player: Player): Promise<PlayRow> {
  const row = await env.DB.prepare(
    `SELECT pl.id, pl.match_id, pl.player_id, pl.finished_at, pl.total, m.code, m.kind, m.map, m.pool, m.rounds, m.round_seconds, m.scoring
       FROM plays pl JOIN matches m ON m.id = pl.match_id
      WHERE pl.id = ? AND pl.player_id = ?`,
  )
    .bind(playId, player.id)
    .first<PlayRow>();
  if (!row) throw new HttpError(404, 'No such game.');
  return row;
}

async function playRounds(env: Env, play: PlayRow): Promise<PlayRoundRow[]> {
  const { results } = await env.DB.prepare(
    `SELECT pr.round, pr.started_at, pr.deadline, pr.pin_lat, pr.pin_lng, pr.locked_at, pr.timed_out, pr.km, pr.points,
            mr.pano, mr.lat, mr.lng, mr.heading, mr.place
       FROM play_rounds pr JOIN match_rounds mr ON mr.match_id = ? AND mr.round = pr.round
      WHERE pr.play_id = ? ORDER BY pr.round`,
  )
    .bind(play.match_id, play.id)
    .all<PlayRoundRow>();
  return results;
}

const scaleFor = (mapId: string): number => (mapById(mapId) ?? MAPS[0]).scaleKm;

/** Locks a round: with the given pin, or the last pin placed, or none. Only touches rounds that are still open. */
async function lockRound(env: Env, play: PlayRow, r: PlayRoundRow, pin: LatLng | null, timedOut: boolean, now: number): Promise<boolean> {
  const km = pin ? haversineKm(pin, [r.lat, r.lng]) : null;
  const points = km == null ? 0 : scoreFor(km, scaleFor(play.map), play.scoring);
  const res = await env.DB.prepare(
    `UPDATE play_rounds SET pin_lat = ?, pin_lng = ?, locked_at = ?, timed_out = ?, km = ?, points = ?
      WHERE play_id = ? AND round = ? AND locked_at IS NULL`,
  )
    .bind(pin?.[0] ?? null, pin?.[1] ?? null, now, timedOut ? 1 : 0, km, points, play.id, r.round)
    .run();
  return res.meta.changes === 1;
}

/** Rounds whose clock ran out while nobody was looking are settled with whatever pin was down. */
async function settle(env: Env, play: PlayRow, rounds: PlayRoundRow[], now: number): Promise<boolean> {
  let changed = false;
  for (const r of rounds) {
    if (r.locked_at == null && now > r.deadline + GRACE_MS) {
      const pin: LatLng | null = r.pin_lat != null && r.pin_lng != null ? [r.pin_lat, r.pin_lng] : null;
      changed = (await lockRound(env, play, r, pin, true, r.deadline)) || changed;
    }
  }
  return changed;
}

async function updateTotals(env: Env, play: PlayRow): Promise<void> {
  await env.DB.prepare(
    `UPDATE plays SET
       total = (SELECT COALESCE(SUM(points), 0) FROM play_rounds WHERE play_id = ?1 AND locked_at IS NOT NULL),
       finished_at = CASE WHEN (SELECT count(*) FROM play_rounds WHERE play_id = ?1 AND locked_at IS NOT NULL) >= ?2
                          THEN COALESCE(finished_at, ?3) ELSE NULL END
     WHERE id = ?1`,
  )
    .bind(play.id, play.rounds, Date.now())
    .run();
}

export async function playState(env: Env, playId: string, player: Player): Promise<PlayState> {
  const now = Date.now();
  let play = await playRow(env, playId, player);
  let rounds = await playRounds(env, play);
  if (await settle(env, play, rounds, now)) {
    await updateTotals(env, play);
    play = await playRow(env, playId, player);
    rounds = await playRounds(env, play);
  }
  const results: RoundResult[] = [];
  let current: RoundView | null = null;
  for (const r of rounds) {
    const pin: LatLng | null = r.pin_lat != null && r.pin_lng != null ? [r.pin_lat, r.pin_lng] : null;
    if (r.locked_at != null) {
      results.push({ round: r.round, place: r.place, answer: [r.lat, r.lng], pin, km: r.km, points: r.points ?? 0, timedOut: !!r.timed_out });
    } else {
      current = {
        round: r.round,
        pano: r.pano,
        hint: r.pano ? null : [r.lat, r.lng],
        heading: r.heading,
        startedAt: r.started_at,
        deadline: r.deadline,
        pin,
      };
    }
  }
  return {
    id: play.id,
    code: play.code,
    kind: play.kind,
    map: play.map,
    pool: play.pool,
    mapName: matchName(play.map, play.pool),
    rounds: play.rounds,
    roundSeconds: play.round_seconds,
    total: results.reduce((a, r) => a + r.points, 0),
    results,
    current,
    finished: results.length >= play.rounds,
    serverNow: now,
  };
}

/** Starts the next round's clock. Safe to repeat: an open round is returned as it is. */
export async function nextRound(env: Env, playId: string, player: Player): Promise<PlayState> {
  const state = await playState(env, playId, player);
  if (state.current || state.finished) return state;
  const now = Date.now();
  await env.DB.prepare('INSERT OR IGNORE INTO play_rounds (play_id, round, started_at, deadline) VALUES (?, ?, ?, ?)')
    .bind(playId, state.results.length + 1, now, now + state.roundSeconds * 1000)
    .run();
  return playState(env, playId, player);
}

export async function placePin(env: Env, playId: string, player: Player, round: number, pin: LatLng): Promise<void> {
  await playRow(env, playId, player); // ownership check
  await env.DB.prepare(
    'UPDATE play_rounds SET pin_lat = ?, pin_lng = ? WHERE play_id = ? AND round = ? AND locked_at IS NULL AND deadline + ? >= ?',
  )
    .bind(pin[0], pin[1], playId, round, GRACE_MS, Date.now())
    .run();
}

export async function lockGuess(env: Env, playId: string, player: Player, round: number, pin: LatLng): Promise<PlayState> {
  const play = await playRow(env, playId, player);
  const rounds = await playRounds(env, play);
  const r = rounds.find(x => x.round === round);
  if (!r) throw new HttpError(409, 'That round has not started.');
  const now = Date.now();
  if (r.locked_at == null) {
    if (now <= r.deadline + GRACE_MS) await lockRound(env, play, r, pin, now > r.deadline, now);
    else await settle(env, play, rounds, now);
    await updateTotals(env, play);
  }
  return playState(env, playId, player);
}

/**
 * Gives up a game: the round in play is settled with whatever pin is down, and every round not yet played scores nothing.
 * The game then counts as finished, so it leaves the home screen and its score stands.
 */
export async function giveUp(env: Env, playId: string, player: Player): Promise<PlayState> {
  const play = await playRow(env, playId, player);
  const rounds = await playRounds(env, play);
  const now = Date.now();
  for (const r of rounds) {
    if (r.locked_at != null) continue;
    const pin: LatLng | null = r.pin_lat != null && r.pin_lng != null ? [r.pin_lat, r.pin_lng] : null;
    await lockRound(env, play, r, pin, true, now);
  }
  const unplayed = [];
  for (let round = rounds.length + 1; round <= play.rounds; round++) {
    unplayed.push(
      env.DB.prepare(
        'INSERT OR IGNORE INTO play_rounds (play_id, round, started_at, deadline, locked_at, timed_out, points) VALUES (?, ?, ?, ?, ?, 1, 0)',
      ).bind(play.id, round, now, now, now),
    );
  }
  if (unplayed.length) await env.DB.batch(unplayed);
  await updateTotals(env, play);
  return playState(env, playId, player);
}

/* ---------- Results, history, what's in progress ---------- */

export async function matchSummary(env: Env, match: MatchRow, player: Player): Promise<MatchSummary> {
  const mine = await env.DB.prepare('SELECT id, finished_at FROM plays WHERE match_id = ? AND player_id = ?')
    .bind(match.id, player.id)
    .first<{ id: string; finished_at: number | null }>();
  const count = await env.DB.prepare('SELECT count(*) AS n FROM plays WHERE match_id = ?').bind(match.id).first<{ n: number }>();
  let standings: Standing[] | null = null;
  if (mine?.finished_at) {
    const { results } = await env.DB.prepare(
      `SELECT pl.id AS play_id, pl.player_id, p.name, p.picture, pl.total, pl.finished_at,
              pr.round, pr.km, pr.points, pr.pin_lat, pr.pin_lng
         FROM plays pl JOIN players p ON p.id = pl.player_id
         LEFT JOIN play_rounds pr ON pr.play_id = pl.id AND pr.locked_at IS NOT NULL
        WHERE pl.match_id = ?
        ORDER BY pl.total DESC, pr.round`,
    )
      .bind(match.id)
      .all<{
        play_id: string;
        player_id: string;
        name: string;
        picture: string | null;
        total: number;
        finished_at: number | null;
        round: number | null;
        km: number | null;
        points: number | null;
        pin_lat: number | null;
        pin_lng: number | null;
      }>();
    const byPlayer = new Map<string, Standing>();
    for (const r of results) {
      let s = byPlayer.get(r.player_id);
      if (!s) {
        s = { playerId: r.player_id, name: r.name, picture: r.picture, total: r.total, finished: r.finished_at != null, rounds: [] };
        byPlayer.set(r.player_id, s);
      }
      if (r.round != null) {
        s.rounds.push({
          round: r.round,
          km: r.km,
          points: r.points ?? 0,
          pin: r.pin_lat != null && r.pin_lng != null ? [r.pin_lat, r.pin_lng] : null,
        });
      }
    }
    standings = [...byPlayer.values()].sort((a, b) => b.total - a.total);
  }
  return {
    code: match.code,
    kind: match.kind,
    map: match.map,
    pool: match.pool,
    mapName: matchName(match.map, match.pool),
    rounds: match.rounds,
    createdBy: match.created_by,
    createdAt: match.created_at,
    myPlayId: mine?.id ?? null,
    myFinished: !!mine?.finished_at,
    standings,
    playerCount: count?.n ?? 0,
  };
}

/** The places of a finished match, for drawing everyone's pins. Only for players who have finished it. */
export async function matchAnswers(env: Env, match: MatchRow, player: Player): Promise<{ round: number; place: string; answer: LatLng }[]> {
  const mine = await env.DB.prepare('SELECT finished_at FROM plays WHERE match_id = ? AND player_id = ?')
    .bind(match.id, player.id)
    .first<{ finished_at: number | null }>();
  if (!mine?.finished_at) throw new HttpError(403, 'Finish the match first.');
  return (await matchRounds(env, match.id)).map(r => ({ round: r.round, place: r.place, answer: [r.lat, r.lng] as LatLng }));
}

export async function history(env: Env, player: Player): Promise<HistoryItem[]> {
  const { results } = await env.DB.prepare(
    `SELECT pl.match_id, pl.started_at, pl.total, pl.finished_at, m.code, m.kind, m.map, m.pool
       FROM plays pl JOIN matches m ON m.id = pl.match_id
      WHERE pl.player_id = ? ORDER BY pl.started_at DESC LIMIT 60`,
  )
    .bind(player.id)
    .all<{ match_id: string; started_at: number; total: number; finished_at: number | null; code: string; kind: MatchKind; map: string; pool: PoolId }>();
  if (!results.length) return [];
  const ids = results.map(r => r.match_id);
  const { results: others } = await env.DB.prepare(
    `SELECT pl.match_id, p.name, pl.total, pl.finished_at FROM plays pl JOIN players p ON p.id = pl.player_id
      WHERE pl.player_id != ? AND pl.match_id IN (${ids.map(() => '?').join(',')})
      ORDER BY pl.total DESC`,
  )
    .bind(player.id, ...ids)
    .all<{ match_id: string; name: string; total: number; finished_at: number | null }>();
  return results.map(r => ({
    code: r.code,
    kind: r.kind,
    map: r.map,
    pool: r.pool,
    mapName: matchName(r.map, r.pool),
    playedAt: r.started_at,
    total: r.total,
    finished: r.finished_at != null,
    others: others.filter(o => o.match_id === r.match_id).map(o => ({ name: o.name, total: o.total, finished: o.finished_at != null })),
  }));
}

export async function activePlays(env: Env, player: Player): Promise<ActivePlay[]> {
  const { results } = await env.DB.prepare(
    `SELECT pl.id AS playId, m.code, m.kind, m.map, m.pool,
            (SELECT count(*) FROM play_rounds WHERE play_id = pl.id AND locked_at IS NOT NULL) AS roundsDone,
            (SELECT deadline FROM play_rounds WHERE play_id = pl.id AND locked_at IS NULL) AS deadline
       FROM plays pl JOIN matches m ON m.id = pl.match_id
      WHERE pl.player_id = ? AND pl.finished_at IS NULL AND m.kind != 'live'
      ORDER BY pl.started_at DESC LIMIT 10`,
  )
    .bind(player.id)
    .all<Omit<ActivePlay, 'mapName'> & { pool: string }>();
  return results.map(({ pool, ...a }) => ({ ...a, mapName: matchName(a.map, pool) }));
}
