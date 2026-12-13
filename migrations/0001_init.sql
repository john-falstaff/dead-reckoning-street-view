-- Players sign in with Google. A player row exists only for someone who is allowed in.
CREATE TABLE players (
  id TEXT PRIMARY KEY,
  google_sub TEXT UNIQUE,
  email TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  picture TEXT,
  is_admin INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

-- The session cookie holds a random token; only its SHA-256 hash is stored.
CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY,
  player_id TEXT NOT NULL REFERENCES players(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX sessions_player ON sessions(player_id);

-- A Google sign-in in progress: state is also in a cookie, so the callback must come from the same browser.
CREATE TABLE oauth_states (
  state TEXT PRIMARY KEY,
  verifier TEXT NOT NULL,
  nonce TEXT NOT NULL,
  next_path TEXT NOT NULL,
  invite TEXT,
  created_at INTEGER NOT NULL
);

-- Single-use links that let a new person sign in.
CREATE TABLE invites (
  token TEXT PRIMARY KEY,
  created_by TEXT NOT NULL REFERENCES players(id),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_by TEXT REFERENCES players(id),
  used_at INTEGER
);

-- The pool of places a round can start from.
CREATE TABLE locations (
  id INTEGER PRIMARY KEY,
  pano TEXT UNIQUE,          -- Google panorama id; NULL means the browser finds the nearest panorama to lat/lng
  lat REAL NOT NULL,
  lng REAL NOT NULL,
  heading REAL NOT NULL DEFAULT 0,
  country TEXT NOT NULL,     -- ISO 3166-1 alpha-2
  continent TEXT NOT NULL,   -- Natural Earth continent name
  place TEXT NOT NULL,       -- shown after the guess, e.g. "Near Tromsø, Norway"
  source TEXT NOT NULL,      -- 'seed' or 'generated'
  active INTEGER NOT NULL DEFAULT 1,
  added_at INTEGER NOT NULL
);
CREATE INDEX locations_pick ON locations(active, continent, country);
CREATE INDEX locations_country ON locations(active, country);

CREATE TABLE matches (
  id TEXT PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL,        -- 'daily', 'challenge' or 'live'
  map TEXT NOT NULL,
  rounds INTEGER NOT NULL,
  round_seconds INTEGER NOT NULL,
  created_by TEXT REFERENCES players(id),
  created_at INTEGER NOT NULL
);

-- The places of a match, copied so later changes to the pool never change a match.
CREATE TABLE match_rounds (
  match_id TEXT NOT NULL REFERENCES matches(id),
  round INTEGER NOT NULL,
  location_id INTEGER NOT NULL,
  pano TEXT,
  lat REAL NOT NULL,
  lng REAL NOT NULL,
  heading REAL NOT NULL,
  place TEXT NOT NULL,
  PRIMARY KEY (match_id, round)
);

CREATE TABLE plays (
  id TEXT PRIMARY KEY,
  match_id TEXT NOT NULL REFERENCES matches(id),
  player_id TEXT NOT NULL REFERENCES players(id),
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  total INTEGER NOT NULL DEFAULT 0,
  UNIQUE (match_id, player_id)
);
CREATE INDEX plays_player ON plays(player_id, started_at);

-- One row per round played. The deadline is set by the server when the round starts.
CREATE TABLE play_rounds (
  play_id TEXT NOT NULL REFERENCES plays(id),
  round INTEGER NOT NULL,
  started_at INTEGER NOT NULL,
  deadline INTEGER NOT NULL,
  pin_lat REAL,              -- the latest pin; if time runs out, this is the guess
  pin_lng REAL,
  locked_at INTEGER,
  timed_out INTEGER NOT NULL DEFAULT 0,
  km REAL,
  points INTEGER,
  PRIMARY KEY (play_id, round)
);
