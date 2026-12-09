# Using the MLS signal generator

How to run, configure and operate the generator (for a first-time walkthrough, see [`RUNNING.md`](./RUNNING.md)), and how Worthington talks to it. For hosting it permanently, see [`hosting.md`](./hosting.md). For the changes Worthington needs on its side, see [`worthington-mls-changes.md`](./worthington-mls-changes.md) and the ready-made patch in [`worthington-patch/`](../worthington-patch/README.md).

## What it does

Worthington hires a watch on a home (an address) or an area (a circle up to 3 km). The generator reads realtor.ca for that watch once a week, compares it with what it saw last time, and posts one signal per change to Worthington's `POST /signals`: a new listing, a price change, a status change, a relisting, a removal. The first read sends a starting picture (the address's listings, or every listing in the area).

```
Worthington ──/assign /revoke /pause /resume /expiry /scrape /messages──► generator
Worthington ◄──────────────────── POST /signals (one per change per watch)
```

It is a single Node process with no npm dependencies at runtime. Its state lives in two places on disk: a watch file (contracts and their credentials) and a snapshot folder (the last good read of each watch).

## Where it runs

Worthington runs it on Railway: one service built from the `Dockerfile`, a 1 GB volume at `/data`, settings as service variables. Setting that up is described in [`hosting.md`](./hosting.md).

## Settings

Set these as environment variables (on Railway: service variables; locally: a `.env` file in the repo root, which the generator reads at start). `.env.example` lists every one with a comment.

| Setting | Needed | What it is |
|---|---|---|
| `SIGNAL_GENERATOR_ASSIGN_SECRET` | yes | Shared secret, 32+ random characters. Worthington sends it as `Authorization: Bearer …` on every call. Worthington stores the same value as `SIGNAL_GENERATOR_MLS_ASSIGN_SECRET`. |
| `API_BASE_URL` | yes | Worthington's API origin, no path, e.g. `https://api.worthington.ai`. Signals go to `{API_BASE_URL}/signals`. |
| `REALTOR_CA_APIFY_TOKEN` | yes, for real listings | Apify API token (`APIFY_TOKEN` also works). Find it at https://console.apify.com/settings/integrations. |
| `GEOCODIO_API_KEY` | recommended | The production geocoder. Setting the key is enough; `GEOCODER` then defaults to `geocodio`. Address watches need coordinates, from the geocoder or `lat`/`lng` on the hire. |
| `GEOCODER` | no | Overrides the choice: `geocodio`, `nominatim` (free, about 1 lookup a second, for local runs) or `none`. Default: `geocodio` when the key is set, else `none`. |
| `MLS_INVENTORY_PAGE_SIZE` | no | Default 100. A neighbourhood's opening inventory goes out this many listings per run; `0` sends it all at once. |
| `MLS_INVENTORY_PAGE_INTERVAL_MS` | no | Default 600000 (10 min). Gap between inventory pages. Keep it under `MLS_CACHE_TTL_MS` so pages reuse one read. |
| `GEOCODER_USER_AGENT` | with nominatim | A name for the app, e.g. `worthington-mls-generator/0.1`. |
| `PORT` | no | Defaults to 8791. Railway sets its own. |
| `GENERATOR_WATCH_FILE`, `GENERATOR_SNAPSHOT_DIR` | no | Where state is kept. The Docker image uses `/data/watches.json` and `/data/mls-snapshots`. |
| `REALTOR_CA_MAX_LISTINGS`, `REALTOR_CA_MAX_SPLITS` | no | How big one realtor.ca read can be (500) and how many times a full area is split into smaller tiles (2). |
| `MLS_MAX_INVENTORY` | no | Hard cap on a neighbourhood's opening inventory: above it nothing is sent and the watch is flagged. `0` (default) means no cap. Paging (below) is usually enough. |
| `MLS_MERGE_CROSS_LISTINGS` | no | `true` sends one signal per home instead of one per board listing. Off by default, as the contract asks. |
| `MLS_CACHE_TTL_MS` | no | How long one realtor.ca read is reused by other watches on the same area (12 hours). `0` turns the cache off. |
| `SIGNALS_TIMEOUT_MS` | no | How long one `POST /signals` may take before it is treated as a network failure and retried (30000). |
| `MLS_FIXTURE_FILE` | testing only | Use made-up listings from a file instead of realtor.ca. |

`npm run doctor` checks the settings, the storage folders, the Apify token, that Worthington answers, and the port, and prints every problem it finds.

## Running it

```bash
npm run generator          # starts the generator (reads .env)
npm run doctor             # pre-flight check
```

Without Apify, for trying it out:

```bash
npm run stub:signals                                   # a stand-in for Worthington's /signals on :8790
SIGNAL_GENERATOR_ASSIGN_SECRET=dev API_BASE_URL=http://127.0.0.1:8790 \
MLS_FIXTURE_FILE=samples/mls-fixture.json npm run generator
```

With Docker:

```bash
docker build -t mls-generator .
docker run --env-file .env -p 8791:8791 -v mls-data:/data mls-generator
```

Playground: `npm run playground` opens http://localhost:4300, a page that runs the real generator against a stand-in Worthington. Hire watches on a map, press Run now and see every signal Worthington would receive. It reads live realtor.ca by default (each read uses Apify credit, about 8¢ per 100 listings). `npm run playground -- --sample` uses made-up listings you can edit, for free.

## Hiring a watch from Worthington

Once the patch is applied, staff hire through Worthington's admin API, which checks the hire, stores the contract and calls the generator:

```http
POST /admin/users/{userId}/signal-generators
{
  "generator": "mls",
  "subject": { "kind": "property_address", "provider": "mls",
               "address": { "houseNumber": "123", "streetName": "Main St W", "city": "Hamilton", "province": "ON" } },
  "binding": { "propertyId": "prop-1" },
  "expiresAt": "2027-05-25T00:00:00.000Z"
}
```

A neighbourhood watch:

```json
{
  "generator": "mls",
  "subject": { "kind": "neighbourhood", "provider": "mls",
               "centre": { "lat": 43.2557, "lng": -79.8711 }, "radiusMeters": 1000,
               "filters": { "propertyTypes": ["single_detached", "condo"], "floorArea": { "min": 800, "unit": "sqft" } } }
}
```

- An address can also be one line: `"address": { "line": "123 Main St W, Hamilton, ON L8P 1A1" }`.
- `radiusMeters` is a whole number from 1 to 3000.
- Property types: `single_detached`, `semi_detached`, `townhouse`, `condo`, `apartment`, `duplex`, `multi_family`, `land`, `other` (common spellings like "detached" or "semi" are accepted).
- `interest` (optional) picks which events a watch sends: `property_baseline`, `listing_inventory`, `listing_new`, `price_change`, `status_change`, `relisted`, `listing_updated`, `listing_removed`. Left out, a watch gets all of them (a neighbourhood gets all but `property_baseline`).
- `expiresAt` (optional) must be in the future with a timezone. After it, the watch stops and Worthington's expiry job marks the contract expired.
- A neighbourhood can't have a `binding.propertyId`.

The same admin API lists contracts (`GET`), revokes them (`DELETE …/{contractId}`), pauses and resumes them, and runs one now (`POST …/{contractId}/scrape`).

## The generator's own API

Worthington's code calls these; you only need them to test by hand. Every route except `/health` needs `Authorization: Bearer {SIGNAL_GENERATOR_ASSIGN_SECRET}`; a missing or wrong secret gets `401`. Bodies are JSON, up to 1 MB.

| Route | Body | Answers |
|---|---|---|
| `GET /health` | | `200 { "ok": true }` |
| `POST /assign` | `{ contractId, userId, credential, subject, binding?, interest?, expiresAt? }` | `200 { contractId, status: "accepted" }`, or `200 { contractId, status: "rejected", reason }` when the hire is invalid or the same user already watches the same place |
| `POST /revoke` | `{ contractId }` | `200 { contractId, status: "revoked" }`, also when already gone |
| `POST /pause` | `{ contractId }` | `200` paused; `400` cannot be paused (expired, revoked, never accepted); `404` not watched |
| `POST /resume` | `{ contractId }` | `200` active; `400` cannot be resumed; `404` not watched |
| `POST /expiry` | `{ contractId, expiresAt }` | Changes `expiresAt` after hire; `null` clears it. `200 { contractId, status, expiresAt }`; `400` past, no timezone, or not active/paused; `404` not watched. Not in the v1 contract. |
| `POST /scrape` | `{ contractId }` | `202 { accepted: true }` starts a read now; `409` one is already running; `400` not active; `404` not watched |
| `POST /messages` | `{ contractId, listingId }` | Resends one listing: `201` sent, `200` duplicate, `500` failed with a reason |
| `GET /metrics` | | Watch counts by kind and status, reads in progress, submit results, rate limits |

`credential` is the per-contract key Worthington mints on hire. The generator sends it back as the Bearer on `POST /signals`, so Worthington knows which contract a signal belongs to.

## What Worthington receives

`POST {API_BASE_URL}/signals`, Bearer = the contract's credential:

```json
{
  "contractId": "…",
  "signalType": "listing",
  "sourceType": "mls",
  "sourceId": "mls:TRREB:W1234567:price_change:3f9a…",
  "sender": "Sample Realty Inc.",
  "subject": "123 Main St W — price change $799,000 → $749,000",
  "receivedAt": "2026-12-08T15:10:19.000Z",
  "content": {
    "body": "{ \"schema\": \"worthington.mls_signal.v1\", … }",
    "contactId": null, "propertyId": "prop-1", "opportunityId": null,
    "address": "123 Main St W, Hamilton, ON L8P 1A1",
    "property": "123 Main St W"
  }
}
```

`content.body` is the full listing as JSON (`worthington.mls_signal.v1`): the event type and priority, the watch it came from, the listing (address, price, status, type, beds, baths, size, photos, agent), the previous version, the list of changed fields with old and new values, related listings and where the data came from. `sourceId` is the same every time the same change is sent, so a retry is a duplicate (`200`), never a second signal.

| Event | When |
|---|---|
| `property_baseline` | First read of an address watch: everything on file for that home |
| `listing_inventory` | First read of a neighbourhood: one per listing already on the market |
| `listing_new` | A listing that wasn't there last week |
| `price_change` | List price went up or down |
| `status_change` | e.g. active → conditional → sold |
| `relisted` | A new listing for a home whose last listing just left |
| `listing_updated` | Other details changed (description, photos, size…). Priority `low` when only the description or photo count changed |
| `listing_removed` | Gone for two weekly reads in a row, or the board reported it off the market |

Leases are ignored.

## Day to day

- Cadence: each watch reads once when hired, then every 7 days. A failed read retries after 1, 5, 15 and 60 minutes. Two watches on the same area share one read.
- Cost: realtor.ca is read through Apify at about 8¢ per 100 listings read. Reads are cached for 12 hours, so a busy area watched by several users is paid for once.
- Logs: one JSON line per event (hire, read start and finish with counts, each submit, failures with a reason). They never contain credentials or listing text. On Railway: `railway logs --service <service>`.
- Changing the Apify token on Railway: `railway variable set REALTOR_CA_APIFY_TOKEN --stdin --service <service>`, then paste the token. Railway redeploys; watches and snapshots stay on the volume.
- Deploying a change: `railway up --service <service>` from the repo (or connect the service to the GitHub repo so pushes to `main` deploy).
- Shutting down: on SIGTERM it stops taking new work, finishes the listing it's on, and retries anything unsent soon after it starts again, with the same `sourceId`s.
- Keep it at one instance. Two copies would run every watch twice and fight over the watch file.

## Tests

```bash
npm test             # 49 unit tests covering the contract
npm run e2e          # the full lifecycle over HTTP against a stand-in /signals (22 checks)
npm run acceptance   # against scripts/worthington-sim.js, a local copy of Worthington's side (34 checks)
```

`worthington-patch/mls-generator-e2e.test.ts` runs Worthington's own routes against this generator (see that folder's README).

## When something goes wrong

| What you see | Why, and what to do |
|---|---|
| Every Worthington call gets `401` | The secret on the two sides differs. Set the same value as `SIGNAL_GENERATOR_ASSIGN_SECRET` here and `SIGNAL_GENERATOR_MLS_ASSIGN_SECRET` in Worthington. |
| Reads fail with `auth: Apify rejected the token` | Wrong token, or the Apify account is out of credit (its usage page shows this). Top up or replace the token. |
| An address watch never reads | It has no coordinates. Turn on a geocoder, or put `lat`/`lng` on the hire. |
| A neighbourhood sends nothing and reads fail with `incomplete result` | The area has more listings than one read allows even after splitting. Use a smaller radius, or raise `REALTOR_CA_MAX_LISTINGS`. |
| Signals stop with `401` from Worthington | Worthington no longer accepts that contract's credential (revoked or expired there). The generator stops sending for that contract. |
| Hire rejected: `equivalent subject already watched` | That user already has a live watch on the same place. |
