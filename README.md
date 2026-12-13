# Dead Reckoning

A Street View guessing game. You're dropped somewhere, you look around, and you pin where you think you are. There are five rounds of three minutes each, worth up to 5,000 points a round.

- **Today's match:** the same five places for everyone that day. The home screen leads with it: a small chart of the map, who has played, your streak of days, yesterday's top score and how long is left. Once you have played, the chart shows the five places and where you put them.
- **Challenge:** you play first, then send the link, and others try to beat you.
- **Places:** Anywhere, or Towns and cities for more signs and landmarks to go on.
- **Live:** two or more players play the same places at the same time. Once one player guesses, the others have 30 seconds.

Live at https://dead-reckoning.jnelsey.workers.dev. Sign-in is with Google. The admin can create invite links that each work once.

Working on the code? Start with [AGENTS.md](AGENTS.md): the workflow, CI, secrets and known pitfalls.

## How it fits together

| Part | What it is |
|---|---|
| `src/worker/` | The Cloudflare Worker: Google sign-in, sessions, the match API |
| `src/worker/live.ts` | `LiveMatch`, a Durable Object per live match: WebSockets and the round clock |
| `src/worker/live-machine.ts` | The rules of a live match, as plain functions (tested in `test/`) |
| `src/client/` | The browser app: no framework, Google Maps JavaScript API |
| `src/client/theme.ts` | Light or dark: follows the device unless the player picks one in the menu |
| `src/client/chart.ts` | The small chart on the home screen, drawn over the coastline in `public/world.svg` |
| `src/shared/game.ts` | Rules, scoring and the API's types, shared by both sides |
| `migrations/` | D1 schema, plus the prototype's 148 towns as a starter pool |
| `scripts/locations/` | Builds the large pool of places from Street View metadata |

The server picks every match's places and holds every round's deadline, and the scoring happens on the server too. A reload or an accidental back-swipe doesn't lose a game, and the clock keeps running while you're away. The page also adds a history entry, so one stray back-swipe stays in the game.

## The look

The game is drawn as a navigator's chart. The guessing map is Google's map recoloured like a printed chart, with every road and name kept, because players match them against what they see in the street. A guess is plotted as a crosshair, open in the middle so the exact spot shows through, and the real place as a full circle with a dot, the chart symbol for a fix. The logo pairs that fix with a half-circle, the symbol for a dead-reckoning position. The black-and-white graduated border of a chart counts the rounds.

Light and dark follow the device's setting. A player can pin one or the other in the menu, which opens from their picture on the home screen; the choice is kept in that browser.

## Scoring

A round is worth `5000 × e^(−distance ÷ scale)` points, rounded, where the scale is about a tenth of the distance across the map (1,500 km for the world, 120 km for the British Isles). Points fall fastest close in, so every kilometre counts, and smaller maps are stricter. Only a guess within 25 m, or close enough to round up (150 m on the world map), gets the full 5,000.

A match keeps the scoring rules it was created with (`matches.scoring`), so everyone who plays it is scored the same way. Matches made before December 2026 use the first rules, which gave full marks anywhere within 25 km on the world map.

## Working on it

```sh
npm install
npx wrangler d1 migrations apply DB --local
npm run dev          # http://localhost:5173, with a "local test sign-in" on the sign-in page
npm test
npm run check        # TypeScript, Worker and browser
```

`.dev.vars` (not committed) holds local settings:

```
DEV_LOGIN=1
ADMIN_EMAIL=tester@example.com
MAPS_BROWSER_KEY=...   # needed for Street View locally
```

## Branches, CI and deploying

`main` is what's live. Work happens on short-lived branches and goes in through a pull request, which the owner merges after review. GitHub Actions (`.github/workflows/ci.yml`) runs the type check, the tests and a build on every pull request; `main` only accepts a merge once that `check` job has passed. Every push to `main` then runs `check` again, applies any new D1 migrations and deploys the Worker. The deploy uses the `CLOUDFLARE_API_TOKEN` repository secret, a token limited to Workers and D1 on the personal account.

To deploy from this machine instead (for example, if Actions is down), run every Wrangler command through `./scripts/wrangler.sh`. It uses an API token for the personal Cloudflare account, stored in the system keyring, so it can't touch any other account this machine is logged in to. `wrangler.jsonc` also pins the account ID.

```sh
npm run db:migrate:remote
npm run deploy
./scripts/wrangler.sh secret put GOOGLE_CLIENT_SECRET   # and MAPS_BROWSER_KEY, MAPS_SERVER_KEY, ADMIN_EMAIL
```

`GOOGLE_CLIENT_ID` is a plain variable in `wrangler.jsonc`; it isn't secret.

## The location pool

```sh
node scripts/locations/generate.mjs --check                 # no Google calls
node scripts/locations/generate.mjs --only GB,IE --scale 0.1
node scripts/locations/generate.mjs                         # all countries; stop and rerun to carry on
node scripts/locations/generate.mjs --sql
./scripts/wrangler.sh d1 execute DB --remote --file scripts/locations/out/locations.sql

# The smaller "Towns and cities" pool: points around populated places, weighted by population
node scripts/locations/generate.mjs --urban
node scripts/locations/generate.mjs --urban --sql
./scripts/wrangler.sh d1 execute DB --remote --file scripts/locations/out/urban.sql
```

Every match draws from one pool: **Anywhere** (`source = 'generated'`, about 32,000 places) or **Towns and cities** (`source = 'urban'`, about 9,700 places). The player picks the pool next to the map.

**Watch the free plan's write limit.** On Cloudflare's free plan, D1 allows 100,000 row writes a day, and index entries count. Loading the full pool of about 32,000 places takes about 130,000 writes, which uses up the day's allowance. The game then can't save anything until midnight UTC. To reload the pool on the free plan, split `locations.sql` and load it over two days.

`scripts/locations/countries.mjs` sets how many places each country gets, which is also how often it comes up. Once a map has generated places, the starter towns stop being used on it. When a match is made, the Worker checks each panorama still exists and retires any that Google has removed.

Country outlines, and the coastline in `public/world.svg` (built by `scripts/chart/world-svg.mjs`), come from [Natural Earth](https://www.naturalearthdata.com/) (public domain). Place names come from [GeoNames](https://www.geonames.org/) (CC BY 4.0).
