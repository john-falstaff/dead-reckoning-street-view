export class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

export const json = (data: unknown, init: ResponseInit = {}): Response =>
  new Response(JSON.stringify(data), {
    ...init,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...(init.headers || {}) },
  });

export const redirect = (location: string, headers: Record<string, string | string[]> = {}): Response => {
  const h = new Headers({ location, 'cache-control': 'no-store' });
  for (const [k, v] of Object.entries(headers)) for (const one of Array.isArray(v) ? v : [v]) h.append(k, one);
  return new Response(null, { status: 302, headers: h });
};

/** Forwards requests for any other address (www, the old workers.dev one) to the main one. Never on localhost. */
export function canonicalRedirect(url: URL, method: string, canonicalHost: string | undefined): Response | null {
  if (!canonicalHost || url.hostname === canonicalHost) return null;
  if (url.hostname === 'localhost' || url.hostname === '127.0.0.1') return null;
  const to = new URL(url.pathname + url.search, `https://${canonicalHost}`);
  // 301 for page loads; 308 keeps the method and body for anything else.
  return new Response(null, { status: method === 'GET' || method === 'HEAD' ? 301 : 308, headers: { location: to.toString() } });
}

export function getCookie(request: Request, name: string): string | null {
  const header = request.headers.get('cookie');
  if (!header) return null;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    if (part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return null;
}

export function setCookie(url: URL, name: string, value: string, maxAgeSeconds: number): string {
  const secure = url.protocol === 'https:' ? '; Secure' : '';
  return `${name}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${secure}`;
}

export async function readJson<T>(request: Request): Promise<T> {
  try {
    return (await request.json()) as T;
  } catch {
    throw new HttpError(400, 'Expected a JSON body.');
  }
}

/** Mutating requests must come from this site. SameSite=Lax cookies already block most cross-site posts; this closes the rest. */
export function assertSameOrigin(request: Request, url: URL): void {
  const origin = request.headers.get('origin');
  if (origin && origin !== url.origin) throw new HttpError(403, 'Cross-site request refused.');
}

export const randomToken = (bytes = 32): string => base64url(crypto.getRandomValues(new Uint8Array(bytes)));

export function base64url(data: Uint8Array | ArrayBuffer): string {
  const b = data instanceof Uint8Array ? data : new Uint8Array(data);
  let s = '';
  for (const c of b) s += String.fromCharCode(c);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function base64urlDecode(s: string): string {
  const pad = s.length % 4 ? '='.repeat(4 - (s.length % 4)) : '';
  return atob(s.replace(/-/g, '+').replace(/_/g, '/') + pad);
}

export async function sha256(text: string): Promise<string> {
  return base64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
}

/** Short codes for links: no vowels-lookalikes, no 0/O or 1/I. */
export function shortCode(length = 6): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  let out = '';
  for (const b of bytes) out += alphabet[b % alphabet.length];
  return out;
}

export const isFiniteLatLng = (lat: unknown, lng: unknown): boolean =>
  typeof lat === 'number' && typeof lng === 'number' && Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 360;

/** Map longitudes from a wrapped world map back into -180..180. */
export const normLng = (lng: number): number => ((((lng + 180) % 360) + 360) % 360) - 180;
