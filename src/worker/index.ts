import type { Env } from './env';
import { createInvite, currentPlayer, devLogin, finishLogin, logout, openInvite, requirePlayer, startLogin } from './auth';
import { HttpError, assertSameOrigin, canonicalRedirect, isFiniteLatLng, json, normLng, readJson } from './http';
import {
  activePlays,
  createMatch,
  dailyCard,
  dailyMatch,
  giveUp,
  history,
  lockGuess,
  mapInfo,
  matchAnswers,
  matchByCode,
  matchRounds,
  matchSummary,
  nextRound,
  placePin,
  playState,
  startPlay,
} from './matches';
import { MAPS, POOLS, mapById, matchName, type LatLng, type MeResponse, type PoolId } from '../shared/game';

export { LiveMatch } from './live';

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const moved = canonicalRedirect(url, request.method, env.CANONICAL_HOST);
    if (moved) return moved;
    try {
      return await route(request, url, env, ctx);
    } catch (e) {
      if (e instanceof HttpError) return json({ error: e.message }, { status: e.status });
      const message = e instanceof Error ? e.message : String(e);
      console.error('request failed', url.pathname, message, e instanceof Error ? e.stack : '');
      if (/daily row write limit|exceeded D1/i.test(message)) {
        return json(
          { error: 'The game has used up its free database allowance for today, so it cannot save anything until midnight UTC. Sorry.' },
          { status: 503 },
        );
      }
      return json({ error: 'Something went wrong on the server.' }, { status: 500 });
    }
  },
} satisfies ExportedHandler<Env>;

async function route(request: Request, url: URL, env: Env, ctx: ExecutionContext): Promise<Response> {
  const path = url.pathname;
  const method = request.method;
  let m: RegExpMatchArray | null;

  /* ----- sign-in ----- */
  if (path === '/auth/login' && method === 'GET') return startLogin(url, env);
  if (path === '/auth/callback' && method === 'GET') return finishLogin(request, url, env);
  if (path === '/auth/dev' && method === 'GET') return devLogin(url, env);
  if (path === '/auth/logout' && method === 'POST') {
    assertSameOrigin(request, url);
    return logout(request, url, env);
  }
  if ((m = path.match(/^\/invite\/([\w-]{10,64})$/)) && method === 'GET') return openInvite(request, url, env, m[1]);

  if (!path.startsWith('/api/')) return env.ASSETS.fetch(request);
  if (method !== 'GET') assertSameOrigin(request, url);

  /* ----- live matches: WebSocket into the match's Durable Object ----- */
  if ((m = path.match(/^\/api\/live\/([\w-]+)\/ws$/))) {
    if (request.headers.get('upgrade') !== 'websocket') throw new HttpError(426, 'Expected a WebSocket.');
    const origin = request.headers.get('origin');
    if (origin && origin !== url.origin) throw new HttpError(403, 'Cross-site request refused.');
    const player = await requirePlayer(request, env, ctx);
    const match = await matchByCode(env, m[1]);
    if (match.kind !== 'live') throw new HttpError(400, 'That is not a live match.');
    const stub = env.LIVE.getByName(match.id);
    await stub.init(await liveInit(env, match, player));
    const headers = new Headers(request.headers);
    headers.set('x-dr-player', JSON.stringify({ id: player.id, name: player.name, picture: player.picture }));
    return stub.fetch(new Request(request.url, { headers }));
  }

  const player = await currentPlayer(request, env, ctx);
  if (!player) throw new HttpError(401, 'Sign in first.');

  if (path === '/api/me' && method === 'GET') {
    const body: MeResponse = {
      me: { id: player.id, name: player.name, picture: player.picture, isAdmin: !!player.is_admin },
      mapsKey: env.MAPS_BROWSER_KEY || '',
      maps: await mapInfo(env),
      active: await activePlays(env, player),
      serverNow: Date.now(),
    };
    return json(body);
  }

  if (path === '/api/invites' && method === 'POST') return createInvite(url, env, player);

  if (path === '/api/history' && method === 'GET') return json(await history(env, player));

  if (path === '/api/daily' && method === 'GET') return json(await dailyCard(env, player));

  if (path === '/api/daily' && method === 'POST') {
    const { map, pool } = await readJson<{ map?: string; pool?: string }>(request);
    const match = await dailyMatch(env, map || 'world', poolFrom(pool));
    return json({ code: match.code, playId: await startPlay(env, match, player) });
  }

  if (path === '/api/matches' && method === 'POST') {
    const { kind, map, pool } = await readJson<{ kind?: string; map?: string; pool?: string }>(request);
    if (kind !== 'challenge' && kind !== 'live') throw new HttpError(400, 'Unknown kind of match.');
    const match = await createMatch(env, kind, map || 'world', poolFrom(pool), player.id);
    if (kind === 'live') {
      await env.LIVE.getByName(match.id).init(await liveInit(env, match, player));
      return json({ code: match.code });
    }
    return json({ code: match.code, playId: await startPlay(env, match, player) });
  }

  if ((m = path.match(/^\/api\/matches\/([\w-]+)$/)) && method === 'GET') {
    return json(await matchSummary(env, await matchByCode(env, m[1]), player));
  }
  if ((m = path.match(/^\/api\/matches\/([\w-]+)\/answers$/)) && method === 'GET') {
    return json(await matchAnswers(env, await matchByCode(env, m[1]), player));
  }
  if ((m = path.match(/^\/api\/matches\/([\w-]+)\/play$/)) && method === 'POST') {
    const match = await matchByCode(env, m[1]);
    return json({ code: match.code, playId: await startPlay(env, match, player) });
  }

  if ((m = path.match(/^\/api\/plays\/([\w-]+)$/)) && method === 'GET') return json(await playState(env, m[1], player));
  if ((m = path.match(/^\/api\/plays\/([\w-]+)\/next$/)) && method === 'POST') return json(await nextRound(env, m[1], player));
  if ((m = path.match(/^\/api\/plays\/([\w-]+)\/give-up$/)) && method === 'POST') return json(await giveUp(env, m[1], player));
  if ((m = path.match(/^\/api\/plays\/([\w-]+)\/pin$/)) && method === 'POST') {
    const body = await readJson<{ round: number; lat: number; lng: number }>(request);
    await placePin(env, m[1], player, body.round, latLng(body));
    return json({ ok: true });
  }
  if ((m = path.match(/^\/api\/plays\/([\w-]+)\/guess$/)) && method === 'POST') {
    const body = await readJson<{ round: number; lat: number; lng: number }>(request);
    return json(await lockGuess(env, m[1], player, body.round, latLng(body)));
  }

  throw new HttpError(404, 'Not found.');
}

function poolFrom(pool: string | undefined): PoolId {
  if (pool === undefined) return 'anywhere';
  if (!POOLS.some(p => p.id === pool)) throw new HttpError(400, 'Unknown pool.');
  return pool as PoolId;
}

function latLng(body: { lat: unknown; lng: unknown }): LatLng {
  if (!isFiniteLatLng(body.lat, body.lng)) throw new HttpError(400, 'Bad position.');
  return [body.lat as number, normLng(body.lng as number)];
}

async function liveInit(env: Env, match: { id: string; code: string; map: string; pool: string; round_seconds: number; scoring: number }, host: { id: string; name: string; picture: string | null }) {
  const map = mapById(match.map) ?? MAPS[0];
  return {
    matchId: match.id,
    code: match.code,
    map: map.id,
    mapName: matchName(map.id, match.pool),
    scaleKm: map.scaleKm,
    scoring: match.scoring,
    roundSeconds: match.round_seconds,
    places: (await matchRounds(env, match.id)).map(r => ({ pano: r.pano, lat: r.lat, lng: r.lng, heading: r.heading, place: r.place })),
    host,
  };
}
