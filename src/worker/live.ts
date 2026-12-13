import { DurableObject } from 'cloudflare:workers';
import type { Env } from './env';
import type { LiveClientMessage, LiveServerMessage } from '../shared/game';
import { createLive, join, lockGuess, next, pin, start, tick, viewFor, wakeAt, type Live, type LiveInit, type Outcome } from './live-machine';

interface Attachment {
  playerId: string;
}

/** One live match: holds the clock, the players' connections and the scores. Sleeps between messages. */
export class LiveMatch extends DurableObject<Env> {
  private live: Live | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // Answer keep-alive pings without waking the object.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('{"t":"ping"}', '{"t":"pong"}'));
  }

  private async load(): Promise<Live | null> {
    if (!this.live) this.live = (await this.ctx.storage.get<Live>('live')) ?? null;
    return this.live;
  }

  private async save(): Promise<void> {
    if (!this.live) return;
    await this.ctx.storage.put('live', this.live);
    const at = wakeAt(this.live);
    if (at != null) await this.ctx.storage.setAlarm(at);
    else await this.ctx.storage.deleteAlarm();
    if (this.live.phase === 'done' && !this.live.saved) {
      await this.saveResults(this.live);
      this.live.saved = true;
      await this.ctx.storage.put('live', this.live);
    }
  }

  /** Called by the Worker when the match is created, and again (harmlessly) on each connection. */
  async init(init: LiveInit): Promise<void> {
    if (await this.load()) return;
    this.live = createLive(init);
    await this.save();
  }

  private connected(except?: WebSocket): Set<string> {
    const ids = new Set<string>();
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === except || ws.readyState !== WebSocket.OPEN) continue;
      const a = ws.deserializeAttachment() as Attachment | null;
      if (a) ids.add(a.playerId);
    }
    return ids;
  }

  private broadcast(except?: WebSocket): void {
    if (!this.live) return;
    const connected = this.connected(except);
    const now = Date.now();
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === except || ws.readyState !== WebSocket.OPEN) continue;
      const a = ws.deserializeAttachment() as Attachment | null;
      if (!a) continue;
      send(ws, { t: 'state', state: viewFor(this.live, a.playerId, connected, now) });
    }
  }

  async fetch(request: Request): Promise<Response> {
    const live = await this.load();
    if (request.headers.get('upgrade') !== 'websocket') return new Response('Expected a WebSocket.', { status: 426 });
    const who = JSON.parse(request.headers.get('x-dr-player') || 'null') as { id: string; name: string; picture: string | null } | null;
    if (!who) return new Response('No player.', { status: 400 });

    const pair = new WebSocketPair();
    const [client, server] = [pair[0], pair[1]];
    if (!live) {
      server.accept();
      send(server, { t: 'error', message: 'This live match no longer exists.' });
      server.close(4404, 'gone');
      return new Response(null, { status: 101, webSocket: client });
    }
    const outcome = join(live, who);
    if (!outcome.ok) {
      server.accept();
      send(server, { t: 'error', message: outcome.error });
      server.close(4403, 'refused');
      return new Response(null, { status: 101, webSocket: client });
    }
    this.ctx.acceptWebSocket(server, [who.id]);
    server.serializeAttachment({ playerId: who.id } satisfies Attachment);
    // Time may have passed while nobody was connected.
    tick(live, Date.now());
    await this.save();
    this.broadcast();
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer): Promise<void> {
    const live = await this.load();
    const a = ws.deserializeAttachment() as Attachment | null;
    if (!live || !a || typeof raw !== 'string') return;
    let msg: LiveClientMessage;
    try {
      msg = JSON.parse(raw) as LiveClientMessage;
    } catch {
      return;
    }
    const now = Date.now();
    tick(live, now);
    let outcome: Outcome = { ok: true, changed: false };
    switch (msg.t) {
      case 'start':
        outcome = start(live, a.playerId, now);
        break;
      case 'pin':
        if (validLatLng(msg.lat, msg.lng)) outcome = pin(live, a.playerId, msg.round, [msg.lat, wrapLng(msg.lng)], now);
        break;
      case 'guess':
        if (validLatLng(msg.lat, msg.lng)) outcome = lockGuess(live, a.playerId, msg.round, [msg.lat, wrapLng(msg.lng)], now);
        break;
      case 'next':
        outcome = next(live, a.playerId, this.connected(), now);
        break;
      case 'ready':
      case 'ping':
        break;
    }
    if (!outcome.ok) {
      send(ws, { t: 'error', message: outcome.error });
      return;
    }
    await this.save();
    if (outcome.changed) this.broadcast();
  }

  async webSocketClose(ws: WebSocket, code: number): Promise<void> {
    try {
      ws.close(code === 1005 || code === 1006 ? 1000 : code, 'bye');
    } catch {
      // already closed
    }
    const live = await this.load();
    if (!live) return;
    // During a reveal, the player who left may have been the only one not ready yet.
    if (live.phase === 'reveal') {
      const connected = this.connected(ws);
      if (connected.size && [...connected].every(id => live.nextVotes.includes(id))) {
        const first = live.nextVotes[0];
        if (first) next(live, first, connected, Date.now());
        await this.save();
      }
    }
    this.broadcast(ws);
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    await this.webSocketClose(ws, 1011);
  }

  async alarm(): Promise<void> {
    const live = await this.load();
    if (!live) return;
    const outcome = tick(live, Date.now());
    await this.save();
    if (outcome.ok && outcome.changed) this.broadcast();
  }

  /** At the end, copy everyone's rounds into D1 so live matches show up in history and standings. */
  private async saveResults(live: Live): Promise<void> {
    const db = this.env.DB;
    const stmts: D1PreparedStatement[] = [];
    for (const p of live.players) {
      const playId = `${live.matchId}:${p.id}`;
      const first = live.history[0];
      const last = live.history[live.history.length - 1];
      stmts.push(
        db
          .prepare('INSERT OR IGNORE INTO plays (id, match_id, player_id, started_at, finished_at, total) VALUES (?, ?, ?, ?, ?, ?)')
          .bind(playId, live.matchId, p.id, first?.startedAt ?? Date.now(), last?.deadline ?? Date.now(), p.total),
      );
      for (const h of live.history) {
        const e = h.entries.find(x => x.playerId === p.id);
        if (!e) continue;
        stmts.push(
          db
            .prepare(
              `INSERT OR IGNORE INTO play_rounds (play_id, round, started_at, deadline, pin_lat, pin_lng, locked_at, timed_out, km, points)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .bind(playId, h.round, h.startedAt, h.deadline, e.pin?.[0] ?? null, e.pin?.[1] ?? null, h.deadline, e.timedOut ? 1 : 0, e.km, e.points),
        );
      }
    }
    if (stmts.length) await db.batch(stmts);
  }
}

function send(ws: WebSocket, msg: LiveServerMessage): void {
  try {
    ws.send(JSON.stringify(msg));
  } catch {
    // the socket went away mid-send
  }
}

const validLatLng = (lat: unknown, lng: unknown): boolean =>
  typeof lat === 'number' && typeof lng === 'number' && Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 720;

const wrapLng = (lng: number): number => ((((lng + 180) % 360) + 360) % 360) - 180;
