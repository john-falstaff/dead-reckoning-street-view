import type { Env } from './env';
import { HttpError, base64url, base64urlDecode, getCookie, json, randomToken, redirect, setCookie, sha256 } from './http';

const SESSION_COOKIE = 'dr_session';
const STATE_COOKIE = 'dr_oauth';
const DAY = 86_400_000;
const SESSION_DAYS = 180;
const COOKIE_MAX_AGE = 400 * 86_400; // browsers cap cookies at 400 days; the database expiry is what counts
const INVITE_DAYS = 14;

export interface Player {
  id: string;
  email: string;
  name: string;
  picture: string | null;
  is_admin: number;
}

export async function currentPlayer(request: Request, env: Env, ctx?: ExecutionContext): Promise<Player | null> {
  const token = getCookie(request, SESSION_COOKIE);
  if (!token) return null;
  const hash = await sha256(token);
  const row = await env.DB.prepare(
    `SELECT p.id, p.email, p.name, p.picture, p.is_admin, s.expires_at
       FROM sessions s JOIN players p ON p.id = s.player_id
      WHERE s.token_hash = ?`,
  )
    .bind(hash)
    .first<Player & { expires_at: number }>();
  const now = Date.now();
  if (!row || row.expires_at < now) return null;
  // Sliding expiry: anyone who plays at least every few months stays signed in.
  if (row.expires_at - now < (SESSION_DAYS - 30) * DAY) {
    const p = env.DB.prepare('UPDATE sessions SET expires_at = ? WHERE token_hash = ?').bind(now + SESSION_DAYS * DAY, hash).run();
    if (ctx) ctx.waitUntil(p);
    else await p;
  }
  const { expires_at: _, ...player } = row;
  return player;
}

export async function requirePlayer(request: Request, env: Env, ctx?: ExecutionContext): Promise<Player> {
  const p = await currentPlayer(request, env, ctx);
  if (!p) throw new HttpError(401, 'Sign in first.');
  return p;
}

const safeNext = (next: string | null): string => (next && next.startsWith('/') && !next.startsWith('//') ? next : '/');

/* ---------- Google sign-in (OpenID Connect, authorization code with PKCE) ---------- */

export async function startLogin(url: URL, env: Env): Promise<Response> {
  if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET) {
    return redirect('/?signin=not-configured');
  }
  const state = randomToken();
  const verifier = randomToken(48);
  const nonce = randomToken();
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare('DELETE FROM oauth_states WHERE created_at < ?').bind(now - 3_600_000),
    env.DB.prepare('INSERT INTO oauth_states (state, verifier, nonce, next_path, invite, created_at) VALUES (?, ?, ?, ?, ?, ?)').bind(
      state,
      verifier,
      nonce,
      safeNext(url.searchParams.get('next')),
      url.searchParams.get('invite'),
      now,
    ),
  ]);
  const challenge = base64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
  const google = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  google.search = new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID,
    redirect_uri: url.origin + '/auth/callback',
    response_type: 'code',
    scope: 'openid email profile',
    state,
    nonce,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    prompt: 'select_account',
  }).toString();
  return redirect(google.toString(), { 'set-cookie': setCookie(url, STATE_COOKIE, state, 900) });
}

interface IdToken {
  iss: string;
  aud: string;
  sub: string;
  exp: number;
  nonce?: string;
  email?: string;
  email_verified?: boolean;
  name?: string;
  picture?: string;
}

export async function finishLogin(request: Request, url: URL, env: Env): Promise<Response> {
  const clear = setCookie(url, STATE_COOKIE, '', 0);
  const fail = (why: string) => redirect('/?signin=' + why, { 'set-cookie': clear });
  if (url.searchParams.get('error')) return fail('cancelled');
  const code = url.searchParams.get('code');
  const state = url.searchParams.get('state');
  if (!code || !state || state !== getCookie(request, STATE_COOKIE)) return fail('failed');

  const row = await env.DB.prepare('DELETE FROM oauth_states WHERE state = ? RETURNING verifier, nonce, next_path, invite, created_at')
    .bind(state)
    .first<{ verifier: string; nonce: string; next_path: string; invite: string | null; created_at: number }>();
  if (!row || row.created_at < Date.now() - 15 * 60_000) return fail('expired');

  const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code,
      client_id: env.GOOGLE_CLIENT_ID,
      client_secret: env.GOOGLE_CLIENT_SECRET || '',
      redirect_uri: url.origin + '/auth/callback',
      grant_type: 'authorization_code',
      code_verifier: row.verifier,
    }),
  });
  if (!tokenRes.ok) {
    console.error('token exchange failed', tokenRes.status, await tokenRes.text());
    return fail('failed');
  }
  const tokens = (await tokenRes.json()) as { id_token?: string };
  // The ID token came straight from Google's token endpoint over TLS, so OpenID Connect
  // allows skipping the signature check; the claims are still checked.
  const claims = parseIdToken(tokens.id_token);
  if (
    !claims ||
    !['https://accounts.google.com', 'accounts.google.com'].includes(claims.iss) ||
    claims.aud !== env.GOOGLE_CLIENT_ID ||
    claims.exp * 1000 < Date.now() ||
    claims.nonce !== row.nonce ||
    !claims.email ||
    claims.email_verified !== true
  ) {
    return fail('failed');
  }

  let result: { id: string } | null;
  try {
    result = await admitPlayer(env, {
      sub: claims.sub,
      email: claims.email.toLowerCase(),
      name: claims.name || claims.email.split('@')[0],
      picture: claims.picture || null,
      invite: row.invite,
    });
  } catch (e) {
    console.error('admitting player failed', e instanceof Error ? e.message : e);
    // Keep the invite on the address so trying again still uses it.
    return redirect('/?signin=failed' + (row.invite ? '&invite=' + encodeURIComponent(row.invite) : ''), { 'set-cookie': clear });
  }
  if (!result) return fail('not-invited');
  const cookie = await createSession(env, url, result.id);
  return redirect(row.next_path, { 'set-cookie': [clear, cookie] });
}

function parseIdToken(token: string | undefined): IdToken | null {
  if (!token) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    return JSON.parse(new TextDecoder().decode(Uint8Array.from(base64urlDecode(parts[1]), c => c.charCodeAt(0)))) as IdToken;
  } catch {
    return null;
  }
}

/** Finds or creates the player for a verified Google account. Returns null if this person is not allowed in. */
async function admitPlayer(
  env: Env,
  who: { sub: string | null; email: string; name: string; picture: string | null; invite: string | null },
): Promise<{ id: string } | null> {
  const isAdminEmail = !!env.ADMIN_EMAIL && env.ADMIN_EMAIL.trim().toLowerCase() === who.email;
  const existing = await env.DB.prepare('SELECT id FROM players WHERE (google_sub IS NOT NULL AND google_sub = ?) OR email = ?')
    .bind(who.sub, who.email)
    .first<{ id: string }>();
  if (existing) {
    await env.DB.prepare(
      'UPDATE players SET google_sub = COALESCE(?, google_sub), email = ?, name = ?, picture = ?, is_admin = MAX(is_admin, ?) WHERE id = ?',
    )
      .bind(who.sub, who.email, who.name, who.picture, isAdminEmail ? 1 : 0, existing.id)
      .run();
    return existing;
  }
  if (!isAdminEmail && !who.invite) return null;
  const id = randomToken(12);
  const now = Date.now();
  // The player row must exist before the invite can point at it (invites.used_by is a foreign key).
  await env.DB.prepare('INSERT INTO players (id, google_sub, email, name, picture, is_admin, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .bind(id, who.sub, who.email, who.name, who.picture, isAdminEmail ? 1 : 0, now)
    .run();
  if (!isAdminEmail) {
    const claimed = await env.DB.prepare(
      'UPDATE invites SET used_by = ?, used_at = ? WHERE token = ? AND used_by IS NULL AND expires_at > ?',
    )
      .bind(id, now, who.invite, now)
      .run();
    if (claimed.meta.changes !== 1) {
      // Used already, expired, or never existed: undo.
      await env.DB.prepare('DELETE FROM players WHERE id = ?').bind(id).run();
      return null;
    }
  }
  return { id };
}

async function createSession(env: Env, url: URL, playerId: string): Promise<string> {
  const token = randomToken();
  const now = Date.now();
  await env.DB.prepare('INSERT INTO sessions (token_hash, player_id, created_at, expires_at) VALUES (?, ?, ?, ?)')
    .bind(await sha256(token), playerId, now, now + SESSION_DAYS * DAY)
    .run();
  return setCookie(url, SESSION_COOKIE, token, COOKIE_MAX_AGE);
}

export async function logout(request: Request, url: URL, env: Env): Promise<Response> {
  const token = getCookie(request, SESSION_COOKIE);
  if (token) await env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(await sha256(token)).run();
  return json({ ok: true }, { headers: { 'set-cookie': setCookie(url, SESSION_COOKIE, '', 0) } });
}

/** Local development only: sign in as anyone, without Google. */
export async function devLogin(url: URL, env: Env): Promise<Response> {
  const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
  if (env.DEV_LOGIN !== '1' || !local) throw new HttpError(404, 'Not found.');
  const email = (url.searchParams.get('email') || 'dev@example.com').toLowerCase();
  const name = url.searchParams.get('name') || email.split('@')[0];
  const invite = url.searchParams.get('invite');
  if (invite) {
    // Same path as a real Google sign-in, so invites can be tested locally.
    const admitted = await admitPlayer(env, { sub: null, email, name, picture: null, invite });
    if (!admitted) return redirect('/?signin=not-invited');
    return redirect(safeNext(url.searchParams.get('next')), { 'set-cookie': await createSession(env, url, admitted.id) });
  }
  let player = await env.DB.prepare('SELECT id FROM players WHERE email = ?').bind(email).first<{ id: string }>();
  if (!player) {
    player = { id: randomToken(12) };
    const admin = env.ADMIN_EMAIL && env.ADMIN_EMAIL.toLowerCase() === email ? 1 : 0;
    await env.DB.prepare('INSERT INTO players (id, google_sub, email, name, picture, is_admin, created_at) VALUES (?, NULL, ?, ?, NULL, ?, ?)')
      .bind(player.id, email, name, admin, Date.now())
      .run();
  }
  return redirect(safeNext(url.searchParams.get('next')), { 'set-cookie': await createSession(env, url, player.id) });
}

/* ---------- Invites ---------- */

export async function createInvite(url: URL, env: Env, player: Player): Promise<Response> {
  if (!player.is_admin) throw new HttpError(403, 'Only the admin can invite people.');
  const token = randomToken(18);
  const now = Date.now();
  await env.DB.prepare('INSERT INTO invites (token, created_by, created_at, expires_at) VALUES (?, ?, ?, ?)')
    .bind(token, player.id, now, now + INVITE_DAYS * DAY)
    .run();
  return json({ url: `${url.origin}/invite/${token}`, expiresAt: now + INVITE_DAYS * DAY });
}

export async function openInvite(request: Request, url: URL, env: Env, token: string): Promise<Response> {
  if (await currentPlayer(request, env)) return redirect('/');
  const invite = await env.DB.prepare('SELECT used_by, expires_at FROM invites WHERE token = ?')
    .bind(token)
    .first<{ used_by: string | null; expires_at: number }>();
  if (!invite || invite.used_by || invite.expires_at < Date.now()) return redirect('/?invite=invalid');
  return redirect('/?invite=' + encodeURIComponent(token));
}
