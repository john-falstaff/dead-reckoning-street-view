import type { LiveMatch } from './live';

export interface Env {
  DB: D1Database;
  LIVE: DurableObjectNamespace<LiveMatch>;
  ASSETS: Fetcher;
  GOOGLE_CLIENT_ID: string;
  /** The main address. Requests for any other address are forwarded to it (except on localhost). */
  CANONICAL_HOST?: string;
  GOOGLE_CLIENT_SECRET?: string;
  /** Browser key for the Maps JavaScript API, restricted to this site's address. */
  MAPS_BROWSER_KEY?: string;
  /** Server key for Street View metadata lookups. Optional. */
  MAPS_SERVER_KEY?: string;
  /** The first person to sign in with this email becomes the admin, who can invite others. */
  ADMIN_EMAIL?: string;
  /** Local development only: '1' enables /auth/dev, which signs in without Google on localhost. */
  DEV_LOGIN?: string;
}
