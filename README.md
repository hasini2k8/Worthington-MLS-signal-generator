# MLS Generator

Pulls listing data for Canada (Realtor.ca) and the US (Zillow / Redfin / Realtor.com) from Apify scrapers.
It maps everything into one MLS-style schema and stores it in Postgres with price and status history.
From there it generates printable listing sheets, comparable-sales reports and CSV/JSON exports.

It needs Node 22.13 or newer and a Postgres database (`DATABASE_URL`). Its one runtime dependency is the `pg` driver.

```
Apify actor (CA / US) ─► adapter (field mapping) ─► Postgres (listings + history) ─► sheets · comps · CSV/JSON
```

## Worthington signal generator (address and neighbourhood watches)

`src/signal/` implements the *MLS scraper signal generator* contract. It is an HTTP process that Worthington hires
through `/assign`. It scrapes each watch every 7 days and submits changes with `POST {API_BASE_URL}/signals`.
It is separate from the CLI below and doesn't use the Postgres database. It keeps its own state in files, as the contract requires (see below).

```
Worthington ──/assign /revoke /pause /resume /scrape /messages──► generator (:8791)
                                                                    │  adapter.findListings (realtor_ca via Apify, shared cache)
                                                                    │  drop leases · circle + filters · diff vs last good snapshot
Worthington ◄──────────── POST /signals (one per listing per contract) ┘
```

```bash
npm run stub:signals                       # fake Worthington /signals on :8790 (checks the MLS rules, logs each signal)
SIGNAL_GENERATOR_ASSIGN_SECRET=dev API_BASE_URL=http://127.0.0.1:8790 \
MLS_FIXTURE_FILE=samples/mls-fixture.json npm run generator   # fixture data; drop MLS_FIXTURE_FILE + set APIFY_TOKEN for realtor.ca
```

| Piece | File |
|---|---|
| Routes, Bearer check (constant time), 1 MB body limit | `src/signal/server.js` |
| Lifecycle, diffs, event choice, first run, removals, relists, submits | `src/signal/engine.js` |
| Subject validation, aliases, dedupe keys | `src/signal/subject.js` |
| Tracked fields, `changeKey`, `sourceId`, priority | `src/signal/diff.js` |
| Listing envelope (`worthington.mls_signal.v1`) and `/signals` body | `src/signal/envelope.js` |
| Watch file (0600), snapshots (0700), shared cache | `src/signal/store.js` |
| Adapters: `realtor_ca` (Apify `scrapemind/realtor-ca-scraper`), `fixture` | `src/signal/adapters/` |
| Geocoder: `none` (default) or `nominatim` | `src/signal/geo.js` |
| Acceptance tests (stub `/signals`) | `test/signal.test.js` |

**Hosting:** the generator is one Docker container that needs to be always on, run as a single instance, keep a disk at `/data`, and have a public HTTPS address. It is hosted on **Railway** at `https://mls-generator-production.up.railway.app` (one service with a 1 GB volume at `/data`; [`railway.toml`](railway.toml), set up in [`docs/hosting.md`](docs/hosting.md)). Worthington can move it into its own Railway project the same way. What Worthington must change to accept MLS signals is in [`docs/worthington-mls-changes.md`](docs/worthington-mls-changes.md).

Choices the spec left open, which are easy to change:
- **Adapter.** `realtor_ca` is the default for `"provider": "mls"`. It reads the realtor.ca map for a bounding box around the circle, then applies the exact haversine radius here. A page that hits `REALTOR_CA_MAX_LISTINGS` (500) is reported `complete: false`, so a dense circle fails instead of sending a partial inventory. Raise the cap for dense areas.
- **Address watches need coordinates** with this adapter: either the geocoder (`GEOCODER=nominatim`, `GEOCODER_USER_AGENT=...`) or `address.lat/lng` on the hire. Without them the scrape fails and retries, and assign still succeeds. Nominatim is a stand-in until a geocoder is picked.
- **Realtor.ca only shows active listings**, so sold, terminated and expired listings disappear and surface as `listing_removed` (`not_found`) after two weekly misses. A new MLS number at a property whose listing just vanished is reported as `relisted`.
- **Floor-area filters** exclude listings whose size is unknown.
- **`/metrics`** (Bearer assign secret) returns watch counts by kind and status, submit results by HTTP status, 429s, skipped removals and last inventory size. It is generator-local and Worthington doesn't call it.
- **A known edge case** comes from the spec's `changeKey` formula: the same diff repeating on one listing (for example 799k→749k, back up, then →749k again) produces the same `sourceId`, and Worthington answers duplicate.

**Live check (Nov 26, 2026)**
`node scripts/probe-realtor-ca.js 43.2557 -79.8711 1000 50` read 50 for-sale listings within 1 km of downtown Hamilton in 15 s, for about $0.04.
- **Field coverage:** MLS number, board, full address, coordinates, price, type, description, photos and agent were present for 50/50. Size was present for 47, beds 48, baths 49 and taxes 49.
- **Cross-board duplicates:** the 50 listings were only **31 distinct homes**. The same home is posted on two or three boards (TRREB, Cornerstone, Niagara), each with its own MLS number.
- **Fixes from this run:** "Unit# N" suffixes now parse as units. Hyphenated house ranges ("267-269") stay house numbers. Lot-size bands ("under 1/2 acre") are dropped instead of being read as 1 acre.

**Usage:** how to run, configure and operate it, and how Worthington calls it, is in [docs/USAGE.md](docs/USAGE.md).

**Spec compliance:** every requirement is mapped to its code and test in [docs/spec-compliance.md](docs/spec-compliance.md).

**Trying it by hand: `npm run playground`, then open http://localhost:4300**
The playground is a web page around the real generator process, with a stand-in for Worthington:
1. **Hire** a neighbourhood or address watch. Click the map to set the centre.
2. **Run now**, pause, resume or revoke a watch.
3. **Change the market:** edit sample listing prices and statuses, or take a listing off the market. Run again and watch the signals arrive.

Every signal Worthington would receive is shown, and you can open any of them to see the full body. Two switches cover the rest:
- **Worthington behaviour:** make it go down (503) or reject the credential (401) to see retries and stops.
- **Listings:** live realtor.ca is the default. Each read is one Apify run of at most 1,000 listings (about 80¢); reads within 10 minutes are reused for free; typed addresses are geocoded with OpenStreetMap. `npm run playground -- --sample` switches to made-up listings you can edit (free).

State lives in `data/playground/` until **Reset everything**. The secret and credentials stay in the server and never reach the page.

**Deploying the generator**
1. Copy `.env.example` to `.env` and set three values:
   - `SIGNAL_GENERATOR_ASSIGN_SECRET`: shared with Worthington; use a long random string.
   - `API_BASE_URL`: Worthington's origin.
   - `REALTOR_CA_APIFY_TOKEN`: the Apify token.
2. Run `npm run doctor`. It checks Node, every setting, that storage is writable, that Apify accepts the token, that Worthington is reachable, and whether the port is free. It never prints secrets and exits 1 if anything fails.
3. Start it in one of two ways:
   - **Docker:** `docker compose up -d`. This uses the `Dockerfile`: non-root, health check, `/data` volume for `watches.json` and snapshots.
   - **Directly:** `npm run generator` on any always-on host with a persistent disk.
4. Point Worthington's `SIGNAL_GENERATOR_BASE_URL` at it.

What happens when the generator stops:
- **Settings checked at startup:** it refuses to start with missing or blank settings and logs each problem, instead of failing later.
- **Clean shutdown:** on `SIGTERM` (`docker stop`, redeploys) it stops taking work and finishes the submit in flight. Listings not sent yet are retried with the same `sourceId` about 15 minutes after restart. A second signal exits at once.
- **Regression check:** `npm run e2e` runs the real process against a stand-in Worthington with fixture data and checks 21 behaviours across the lifecycle (assign → inventory/baseline → price change → `/messages` → pause/resume → revoke). It is free and needs no credentials.

Docker isn't installed on the machine this was built on, so the Dockerfile and compose file haven't been built here yet. Everything else above has been run.

**Cross-board merge (`src/signal/crosslist.js`, off by default to match the spec)**
Copies are merged into one listing when all of these hold:
- same city, house number and unit (leading zeros ignored)
- same street name, ignoring street type; a missing direction matches, a different direction doesn't (King St E ≠ King St W)
- same status
- bedrooms within one (boards disagree on dens)
- price within 3%

How a merged listing behaves:
- **One stable key for life:** the listing keeps the first-seen copy's `listingKey`, and every other current copy is in `listing.alsoListedAs`.
- **Sticky:** if one board changes price a day early, the copies stay merged.
- **No false removals:** if the first copy is withdrawn while another board still has it, nothing is reported removed or relisted.
- **Any copy works for lookups:** `/messages` accepts any board's key.
- **Opt-in:** by default the generator follows the spec (one signal per board listing). `MLS_MERGE_CROSS_LISTINGS=true` switches to one signal per home. **Ask Dan whether Worthington wants it on.**

**Dense areas.** When a realtor.ca read comes back full (`REALTOR_CA_MAX_LISTINGS`, 500), the adapter splits the box into four tiles and re-reads only the tiles that touch the circle. It goes up to `REALTOR_CA_MAX_SPLITS` levels (2 → at most 16 runs), so a 3 km downtown circle gets a complete read instead of failing every week. If the deepest tile is still full, the read is still marked incomplete, so no partial inventory is ever sent.

**End-to-end run with real data (Nov 26, 2026)**
I ran the generator against the stand-in `/signals` (`npm run stub:signals`) with two watches:
- **Address watch, 11 Rebecca St unit 105:** the unit is on two boards. It sent one `property_baseline` carrying the bound `propertyId`.
- **Neighbourhood watch, 500 m around downtown Hamilton:** one Apify run read 127 board copies, 88 of them inside the circle. These merged into **60 homes**, which became 60 `listing_inventory` signals, all answered 201. Cost was a few cents.

**Explainer video** (`output/video/mls-signal-generator-explainer.mp4`, 86 s, 1280×720 H.264)
The video is drawn from real data in the live read. To rebuild it after a new read:
1. Run `node scripts/video-data.js <GENERATOR_SNAPSHOT_DIR>`.
2. Run `npm run video:server`, open http://localhost:4180 and press **Render video**.

The page (`video/index.html`) draws every frame on a canvas and encodes it in the browser with WebCodecs, so no ffmpeg is needed. The base map comes from OpenStreetMap.

Not built here, because they belong to Worthington (spec: *Worthington changes required*): accepting `listing`/`mls` on `/signals`, the listing gate, MLS hires on the admin endpoint, pause/resume/expiry on the gateway, and Identify handling for listings.

## Quick start

```bash
cp .env.example .env            # add APIFY_TOKEN (and DATABASE_URL if not the default)
npm install
npm run db:up                   # Postgres 17 in Docker on 127.0.0.1:5432 (or point DATABASE_URL at your own)
npm test                        # unit + pipeline tests on sample data (embedded Postgres, no server needed)
npm run demo                    # import samples -> output/sheets/index.html + output/listings.csv
node src/cli.js scrape toronto-for-sale
node src/cli.js sheets --country CA --status Active
```

## Commands

| Command | What it does |
|---|---|
| `scrape <job\|all>` | Runs jobs from `config/sources.json` on Apify, saves raw JSON to `data/raw/`, then stores the results |
| `fetch-run <runId> --source ca\|us` | Imports a run that finished on Apify, for example one that outlived the CLI timeout |
| `import <file.json> --source ca\|us` | Imports a dataset JSON downloaded from the Apify console |
| `list`, `stats` | Lets you inspect what is stored |
| `comps <mls#\|uid>` | Finds sold comps within `--radius` km (default 2) and `--months` (default 12), with ±1 bed and ±25% sqft. Prints the median, $/sqft and an indicated value |
| `sheets` | Writes one HTML listing sheet per listing (photos, facts, description, comps, history, agent) plus a searchable `index.html`. The sheets are print-friendly |
| `site [--from-raw data/raw] [--out output/site]` | Data-driven site for large sets (100,000+ listings): front page with United States / Canada tabs, one map-first page per state or province (filters, map and an in-view list, rendered from `data/<state>.json`), and one `listing.html?s=<state>&id=<uid>` page with comps. Stays under Vercel Hobby's 15,000-file / 100 MB upload caps; descriptions are dropped if the build exceeds `SITE_MAX_MB` (95). `--from-raw` builds from saved scrape files instead of the database |
| `export --format csv\|json` | Exports the unified schema. The CSV has a BOM so Excel opens it cleanly |

Filters for `list`, `sheets` and `export`: `--country --status --city --source --min-price --max-price --min-beds --limit`.

## Database (Postgres)

The CLI connects with `DATABASE_URL` (default `postgresql://mls:mls@localhost:5432/mls`, which matches the `db` service in `docker-compose.yml`). The `listings` and `history` tables are created on first use (`src/db.js`). Column names keep the camelCase field names from `src/schema.js`, so quote them in SQL: `SELECT "mlsNumber", "listPrice" FROM listings`. `photos` and `raw` are `jsonb`.

- **No server?** `DATABASE_URL=pglite:data/pgdata` runs an embedded Postgres (PGlite, a dev dependency) in that folder. The tests use `pglite:memory`. Set `TEST_DATABASE_URL` to run them against a real, throwaway server (the test truncates both tables).
- **Coming from the SQLite version?** `npm run migrate:sqlite` (or `node scripts/sqlite-to-postgres.js path/to/mls.db`) copies `data/mls.db` into `DATABASE_URL`. It is safe to run twice.

## Canada: Realtor.ca

The actor is [`scrapemind/realtor-ca-scraper`](https://apify.com/scrapemind/realtor-ca-scraper), priced from about $0.79 per 1,000 results.

- You control the search by pasting a realtor.ca map or search URL into `startUrls`. The actor has no city or price fields, so set those filters on realtor.ca and copy the URL.
- `getDetails: true` returns fuller records. The adapter (`src/adapters/realtorCa.js`) reads the nested default output and does these conversions:
  - m² to sqft
  - "3 + 1" bedrooms to 4
  - lot sizes like "30 x 120 FT" to sqft
  - province names to two-letter codes
  - the postal code, pulled out of `AddressText`
- Its docs list a cap of 500 listings per URL, so split big areas into several URLs.
- **Sold data:** Realtor.ca doesn't publish sold prices publicly, and this actor doesn't claim to return them. Canadian sold comps need a board or brokerage data feed (for example a CREA DDF® or board IDX/VOW agreement) or a provider such as HouseSigma. Expect comps to work for US data only until you have one of those.

## US data: recommendation

No official MLS API is open to us without a broker or board agreement, so for now the practical option is a community Apify actor on a portal site. These are the options that advertise **sold data**:

| Actor | Sites | Notes |
|---|---|---|
| [jonn/us-realestate-multisource](https://apify.com/jonn/us-realestate-multisource) | Realtor.com + Redfin | One actor for both. `listingStatus` accepts `FOR_SALE` / `FOR_RENT` / `RECENTLY_SOLD` |
| [crawloop/realtor-com-scraper](https://apify.com/crawloop/realtor-com-scraper) | Realtor.com | Built for sold comps: sold price/date, $/sqft, agent phone |
| [khadinakbar/redfin-all-in-one-scraper](https://apify.com/khadinakbar/redfin-all-in-one-scraper) | Redfin | Separate active and recently sold modes |
| [sian.agency/redfin-property-scraper](https://apify.com/sian.agency/redfin-property-scraper) | Redfin | Sale + sold, plus market KPIs (median price, DOM) |

**In use (free): [HomeHarvest](https://github.com/ZacharyHampton/HomeHarvest).** It's an MIT-licensed Python library that pulls Realtor.com listings, including **sold price and sold date**. There's no Apify account, token or per-result cost.

- One-time setup: install Python 3.10+, then run `pip install -U homeharvest`.
- The `us-sold` and `us-for-sale` jobs in `config/sources.json` use it (`"runner": "homeharvest"`). `node src/cli.js scrape us-sold` calls `scripts/homeharvest_fetch.py` and imports the result.
- **Every state:** `us-all-sold` and `us-all-for-sale` run once per market in `config/us-markets.json` (the largest city in each state plus Washington, DC), pausing `HOMEHARVEST_PAUSE_MS` (default 3 s) between markets. Each market is stored as it arrives; a failed market is reported and skipped, so re-run to fill gaps. With several states in the database, `sheets` writes `index.html` as a list of states, one `state-xx.html` register per state, and links each sheet back to its state.
- `pastDays` limits sold results to recent sales. Location can be a city ("Austin, TX"), a ZIP or an address.
- Caveats: it covers Realtor.com only, and because it reads the live site it can break or get rate-limited if Realtor.com changes. Keep runs to modest volumes.

**Paid fallback (disabled): `jonn/us-realestate-multisource`.** Its jobs, `us-sold-apify` and `us-for-sale-apify`, are kept in `config/sources.json` with `"disabled": true`. Remove that flag to use them (needs an Apify token, about $3 per 1,000 results).

- It searches Zillow, Realtor.com and Redfin in one run and merges duplicates into one row per property. The site list is shown as "Found on …" on each sheet.
- Cost is about $3 per 1,000 results plus Apify residential-proxy usage. `maxResults` is capped at 1,000 per site.
- **Sold caveat:** the actor documents no separate sold-price or sold-date fields. For `listingType: "sold"` runs, `price` is stored as the sale price, and the sold date stays empty, so the comps "months back" filter can't exclude old sales. Check this on the first real run. If the output does include sold fields, add their names to `mapMultisource` in `src/adapters/us.js`.
- Lot size units aren't documented. Small bare numbers are treated as acres.

The adapter also still recognises single-site Zillow, Redfin and Realtor.com actor formats if you switch to one of the others above. If a field comes through empty, add the actor's key to the matching `pick(...)` alias list.

## Schema

The schema is defined in `src/schema.js`, and its field names loosely follow RESO naming. Key fields:
`uid, source, country, mlsNumber, status, listPrice, soldPrice, soldDate, currency, propertyType, streetAddress, city, stateOrProvince, postalCode, latitude, longitude, bedrooms, bathrooms, livingAreaSqft, lotSizeSqft, yearBuilt, daysOnMarket, hoaFee, taxAnnual, description, photos, listingUrl, agentName, brokerage, board`.
The raw scraped record is also kept in `listings.raw`, so you can re-map it later without scraping again.

## Assumptions to revisit when the spec sheet arrives

- I read "MLS generator" as *build an MLS-style database plus listing sheets and comps from scraped data*. If the spec means something else, such as writing listing descriptions, producing an IDX/RESO feed, or a web app, the ingest/schema/storage layers still apply and only `src/generate/` changes.
- The MLS database is Postgres (`src/db.js`, `src/pg.js`). The generator's watch file and snapshots stay on disk, because the contract specifies a 0600 watch file and a 0700 snapshot dir.
- Scheduling (for example nightly re-scrapes to track price drops) isn't set up yet. Use cron, Task Scheduler or Apify Schedules with `node src/cli.js scrape all`.

`samples/` holds **made-up** test records in each source's shape. They aren't real listings.
