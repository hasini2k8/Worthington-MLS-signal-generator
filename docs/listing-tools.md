# Listing database and site (side tools)

These tools came before the signal generator and are not part of the Worthington contract. They pull listings for Canada (realtor.ca) and the US (Realtor.com, Redfin, Zillow), store them in Postgres with price and status history, and generate listing sheets, comparable-sales reports, a map-first listing site and CSV/JSON exports.

```
Apify actor or HomeHarvest ─► adapter (field mapping) ─► Postgres (listings + history) ─► sheets · comps · site · CSV/JSON
```

They need Node 22.13+ and a Postgres database (`DATABASE_URL`); their one runtime dependency is the `pg` driver. The signal generator uses neither.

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

## US data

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

`samples/` holds **made-up** records in each source's shape. They aren't real listings.
