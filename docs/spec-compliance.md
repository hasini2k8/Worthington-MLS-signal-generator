# MLS scraper signal generator: spec compliance

This checks the generator against *MLS scraper signal generator* (the contract Dan shared, decisions dated 25 Nov 2026).
Each line names where the requirement lives and the test that covers it (`test/signal.test.js`).

## Routes and auth

| Requirement | Where · test |
|---|---|
| `GET /health` with no auth returns `200 { ok: true }` | `server.js` · *routes* |
| Bearer on `/assign /revoke /scrape /messages /pause /resume /expiry`, compared in constant time. A missing header, wrong secret or empty secret gets `401 { error: "Unauthorized" }` | `server.js bearerOk` · *assign validation*, *pause…* |
| 1 MB JSON body limit | `server.js readBody` |
| Shared routes, status codes and bodies unchanged | `server.js` |

## Assign

| Requirement | Where · test |
|---|---|
| Accepted → `200 { contractId, status: "accepted" }`. The same `contractId` again is accepted and doesn't replace the credential, subject, binding, interest or expiresAt | `engine.assign` · *assign validation* |
| Missing contractId, userId or subject.kind → `"invalid assign body"` | · *assign validation* |
| Unknown provider → `"unknown provider"`. `"mls"` means the default adapter | `engine.hasProvider` · *assign validation* |
| Neighbourhood with propertyId → exact reason | `subject.validateBinding` · *assign validation* |
| expiresAt must be in the future and carry a timezone → exact reason | `subject.validateExpiresAt` · *assign validation* |
| Same user, active or paused watch, same canonical key, different contractId → `"equivalent subject already watched"` | `engine.assign` · *assign validation*, *a paused watch still blocks…* |
| Different users may watch the same subject | · *assign validation* |
| Empty credential on first assign → `"credential is required"` | · *assign validation* |
| Interest omitted or not an array of strings → default for the kind. Unknown event names → rejected | `subject.validateInterest` · *assign validation* |
| Binding and expiresAt stored (unlike the mail generator) | `engine.assign` |

## Subject validation (JSON Schema `worthington.mls_subject.v1`)

| Requirement | Where · test |
|---|---|
| `additionalProperties: false` on subject, address, centre, filters and floorArea. Unknown filter keys are listed by name in the reason | `subject.js` · *assign validation* |
| Address needs houseNumber, streetName and city after trimming, or a free-text `line` that parses to them. Otherwise the exact "address is incomplete…" reason | `validateAddress`, `parseAddressLine` · *assign validation* |
| Province is two letters, uppercased. Country defaults to `CA`. Postal codes become `A1A 1A1`. Length limits follow the schema | `validateAddress` · *assign validation* |
| Geocoder canonical parts replace the hire's parts, and the hire `line` is kept. A failed geocode doesn't reject, and geocoding is retried on later scrapes | `engine.geocode`, `scrape` · *geocoded hires…* |
| "123 Main St" and "123 Main Street" are one watch after geocoding | · *geocoded hires…* |
| `radiusMeters` is an integer from 1 to 3000. `0`, `3001`, `2.5` and `3.0` are rejected | `validateSubject` and the JSON reviver in `server.js` · *assign validation* |
| Property type aliases (detached, semi, townhome, row_house, condominium, multiplex…) are stored canonical, deduped and in a stable order. Unknown types are rejected | `vocab.canonicalPropertyType` · *assign validation* |
| floorArea: unit defaults to `sqft`, `sqm` is kept, needs min or max, and min must not exceed max | `validateFilters` · *assign validation* |
| Dedupe keys use exactly the address key and the circle key (5 decimal places) | `subject.addressKey`, `subjectKey` |

## Revoke, pause, resume and expiry

| Requirement | Where · test |
|---|---|
| Revoke → `200 { contractId, status: "revoked" }`, including when the watch is already gone. Missing id → 400. Credential, due time and per-contract snapshots dropped, shared cache kept. The row stays as a `revoked` tombstone, so `/pause`, `/resume`, `/scrape` and `/messages` answer 400 (cannot be paused / resumed, not active) rather than 404. An already expired watch stays `expired` | `engine.revoke` · *revoke is idempotent…*, *re-hire of a revoked…* |
| Reused row (expired, revoked or rejected) assigned again → a fresh watch with the new credential and a new first run. A live (active or paused) watch is never replaced | `engine.assign` · *re-hire of a revoked, expired or rejected row…* |
| Pause and resume tables (already paused, already active, not watched 404, expired / revoked / never accepted → cannot be paused/resumed 400, missing id 400, 401). A rejected assign is remembered so a later pause gets 400 | `engine.pause/resume` · *pause, resume and expiry* |
| While paused: no cadence runs, `/scrape` and `/messages` → `"Contract is not active"`, snapshots and credential kept | · *pause, resume and expiry* |
| Resume doesn't resend inventory or baseline, and the next scrape is due promptly | · *pause, resume and expiry* |
| No scraping or submitting past expiresAt. The stop is logged, and the generator doesn't call Worthington | `engine.expireIfDue`, checked before each submit · *pause, resume and expiry* |
| On expiry, the credential, due time and per-contract snapshots are deleted, and the watch can't be resumed | `engine.expireIfDue` · *expiry deletes…* |

## Scrape, messages and cadence

| Requirement | Where · test |
|---|---|
| `/scrape {contractId}` → `202 { accepted: true }`. Overlapping → 409. `days` accepted and ignored. `participants` → 400. Paused, expired or revoked → 400. Unknown → 404 | `server.js` · *routes* |
| One scrape at a time per contract, with cadence and admin runs sharing the lock | `engine.startScrape` · *routes* |
| `/messages {contractId, listingId}` → 201 submitted, 200 duplicate (no change), 500 failed with a reason, 404, 400. A down source only resubmits a pending event and never invents a change | `engine.submitOne` · *routes* |
| First run starts promptly after accept, then every 7 days after the last successful scrape, with jitter | `engine.assign`, `scrape`, `scheduler.js` · *address watch…* |
| Failed scrapes back off at 1, 5, 15, then 60 minutes. Last-success doesn't move, and the first run isn't marked done | `engine.fail` · *neighbourhood: failed first attempt…* |
| Shared upstream cache (shorter than the 7-day cadence). Two watches on one area means one source read and separate submits | `engine.read`, `store.js` · *neighbourhood: opening inventory…* |

## Source adapters

| Requirement | Where · test |
|---|---|
| Pluggable `findListings(query, ctx)` and `getListing(key, ctx)` returning `AdapterPage` with `complete`, `retrievedAt`, `sourceName` and `warnings` | `adapters/realtorCaApify.js`, `adapters/fixture.js` |
| `complete: false` on truncated, rate-limited or unparsable reads, which the generator treats as a failed scrape | adapter, `engine.scrape` · *neighbourhood: failed first attempt…*, *tiles…* |
| Error kinds: rate limited (with retry-after), auth, transient, config | `adapters/errors.js` |
| Feed credential namespaced by adapter (`REALTOR_CA_APIFY_TOKEN`, falling back to `APIFY_TOKEN`), never accepted on assign | adapter |
| No photo binaries, at most 50 photo URLs, description capped at 8 KB | `toSnapshot` |
| Board statuses and property types mapped to the canonical vocab, with the board's own words kept in `*Raw` | `toSnapshot`, `vocab.js` · *realtor.ca adapter maps…* |
| `sourceType` is always `mls`, and the adapter id only goes in `provenance.adapter` | `envelope.js` |
| No source page URL stored (terms not resolved yet) | `toSnapshot` raw · *realtor.ca adapter maps…* |

## Snapshots, diffs and events

| Requirement | Where · test |
|---|---|
| Canonical `ListingSnapshot` fields, CAD dollars, sqft and sqm as rounded integers, ISO dates with timezone | `toSnapshot` |
| `propertyKey` is the canonical address key with the unit. `listingKey` is `{board}:{mls}`, or `{propertyKey}:{listedAt or first-seen date}` | `toSnapshot`, `engine.withFirstSeenKeys` · *listing with no MLS number…* |
| Leases dropped in the generator core before anything else | `engine.process` · *address watch: baseline…*, *neighbourhood…* |
| Exact tracked-field list. Raw data, photo order, provenance and agent contacts are never a change | `diff.TRACKED`, `snapshotHash` |
| Event order relisted > new > inventory > status > price > updated > removed > baseline, falling back to the next type that's in interest | `diff.pickEvent` · *relist falls back…* |
| Priority is `low` only for listing_updated where the diff is just description and/or photoCount | `diff.priorityFor` · *address watch: baseline…* |
| Address first run sends one `property_baseline`. Over 200 KB it splits into a thin baseline plus inventory. Nothing found means a log line, no signal, and a later `listing_new` | `engine.process` · *address watch…* (3 tests) |
| Neighbourhood first run sends one `listing_inventory` per listing, and those keys never get a `listing_new` | · *neighbourhood: opening inventory…* |
| Removal only after 2 complete misses, or sooner when the board reports the listing off-market. Failed scrapes never remove. `leftReason` is set | · *removals need two complete misses…* |
| Relisted = new key at a property whose previous listing left, with `previousListingKey` | · *removals…* |
| `ambiguousAddress` set when 2+ distinct units are found with no unit on the hire. Two unit-less listings aren't enough | · *oversized baseline…*, *two listings without units…* |
| Circle membership by haversine, so no coordinates means not in the circle. Filters are checked on the new snapshot | `engine.process`, `passesFilters` · *neighbourhood…* (3 tests) |

## Submitting signals

| Requirement | Where · test |
|---|---|
| `POST {API_BASE_URL}/signals` with the contract credential. No `handle` and no `userId` | `submit.js`, `envelope.buildRequest` · *address watch: baseline…* |
| `signalType: "listing"`, `sourceType: "mls"`, `receivedAt` = observedAt, sender from the brokerage then the agent, otherwise omitted | `envelope.js` · *address watch: baseline…* |
| `sourceId` = `{provider}:{board or na}:{mls or propertyKey}:{eventType}:{changeKey}`, where the changeKey is a SHA-256 of the canonical JSON. Retries reuse it. Never longer than 512 characters: a very long propertyKey is shortened with a hash, so the changeKey is never cut off | `diff.makeSourceId`, `engine.send` · *address watch…*, *listing with no MLS number…*, *sourceId stays within 512…* |
| Binding ids always present. Neighbourhood sends null for all three | `buildRequest` · *neighbourhood: opening inventory…* |
| Envelope `worthington.mls_signal.v1` with every field: tier, priority, contract echo, listing, previous, diff, relatedListings, provenance | `envelope.buildEnvelope` |
| `previous` is null on baseline, inventory and listing_new. On listing_removed both `listing` and `previous` are the last good snapshot | `engine.send`, `engine.process` · *relist falls back…*, *removals…* |
| content.body under 256 KB (raw, then photo URLs dropped if needed) | `envelope.fit` · *neighbourhood…* |
| Retries on network errors, 500 and 503. No retry on 400 or 422. On 401, stop and record the credential as rejected. 201 and 200 count as done | `submit.js`, `engine.post` · *401 from /signals…*, *submit: a hung /signals…* |
| Every outgoing call has a time limit: `POST /signals` (`SIGNALS_TIMEOUT_MS`, 30 s, then retried as a network failure), geocoder lookups (10 s), Apify API calls (2 min). A 503 with `Retry-After` waits at least that long (up to 60 s) | `submit.js`, `geo.js`, `apify.js` · *submit: a hung /signals…*, *geocoders give up…* |
| Partial batches: only accepted listings advance, and the first run is done only when every item is accepted or skipped | · *partial submit…* |
| Inventory sent one at a time, paced | `submit.js minIntervalMs` |

## Storage, privacy and observability

| Requirement | Where · test |
|---|---|
| Watch file (`GENERATOR_WATCH_FILE`, mode 0600) holds every listed field: running flag, pending sourceIds, first-run flag, ambiguousAddress, due and last-success/failure times. No listing data and no feed keys | `store.js` · *watch file records…*, *routes* |
| Snapshot dir (`GENERATOR_SNAPSHOT_DIR`, mode 0700) holds per-contract snapshots with a content hash | `store.js` |
| Logs carry contractId, listingKey and eventType only, never envelopes or credentials | `index.js log` |
| Info logs for assign, revoke, pause, resume, expiry stop, scrape start/success (with counts), empty address and ambiguous address. Scrape failures logged with a reason | `engine.js` |
| Metrics: watches by kind and status, scrapes in flight, last-success age, submits by status, 429s, skipped removals, last inventory size | `engine.snapshotMetrics`, `GET /metrics` |
| No buyer, seller or occupant names, and no private remarks | the realtor.ca adapter doesn't read them |

## Running it

| Item | Where · test |
|---|---|
| Settings validated at startup: blank counts as unset, and missing secret, origin or feed credential refuses to start | `config.js` · *config: blank values…* |
| Pre-flight `npm run doctor` (settings, storage, Apify credential, Worthington reachable, port) | `scripts/doctor.js`, run against the real Apify key |
| Graceful SIGTERM: stop taking work, stop at a listing boundary, retry unsent soon with the same sourceIds | `index.js`, `engine.draining` · *shutdown drain…* |
| End-to-end over HTTP against a stand-in `/signals` (22 checks) | `npm run e2e` |
| Container: non-root user, `/data` volume (0700, owned by `node` via the entrypoint), health check, `STOPSIGNAL SIGTERM` | `Dockerfile`, `scripts/docker-entrypoint.sh`, `railway.toml` |

## Beyond the spec (optional, off by default)

| Item | Default |
|---|---|
| Cross-board merge: one signal per home instead of one per board listing (`MLS_MERGE_CROSS_LISTINGS=true`). In the live Hamilton read, 88 board listings were 60 homes | off, which matches the spec's one signal per listing |
| Tiling dense areas so a busy 3 km circle reads completely instead of failing at the 500-listing cap | on; when even the smallest tile is full, the read is still marked incomplete |
| `GET /metrics` (Bearer), generator-local | on |
| Geocodio geocoder: stores canonical addresses, only precise hits count | on whenever `GEOCODIO_API_KEY` is set |
| Opening inventory in pages (`MLS_INVENTORY_PAGE_SIZE`, `MLS_INVENTORY_PAGE_INTERVAL_MS`): a dense neighbourhood sends 100 listings per run, the next run 10 minutes later off the shared cache, until the inventory is out. Every page is `listing_inventory` and nothing is sent twice | on (100 / 10 min); `0` sends it all in one run |
| Changing `expiresAt` after hire (`POST /expiry`, `null` clears it), while active or paused | on; Worthington's patch adds the admin route |
| Opening-inventory cap (`MLS_MAX_INVENTORY`): a neighbourhood above the cap sends nothing, is flagged `inventoryTooLarge`, and goes out once it fits | off (0), as the contract has no cap |
| CI: unit tests, end-to-end and the acceptance run against the Worthington copy on every push (`.github/workflows/test.yml`) | on |

## Not on the generator side

These are from *Worthington changes required* or *Remaining open items*:
- Worthington changes: specified in [`worthington-mls-changes.md`](./worthington-mls-changes.md) and built as a patch in [`worthington-patch/`](../worthington-patch/README.md): `listing` / `mls` on `POST /signals`, the listing gate, MLS hires on the admin endpoint, pause/resume/expiry, and the gateway sending `listingId` (all ten items). It passes Worthington's own tests and an end-to-end run against this generator; Worthington's team still has to apply and deploy it.
- Geocoder: Geocodio is wired and becomes active once Worthington sets `GEOCODIO_API_KEY`.
- Source terms: realtor.ca via Apify was used for testing; poll limits and whether agent details and source URLs can be stored are still open.
- Staging test: waits on Worthington hosting the generator ([`hosting.md`](./hosting.md)) and deploying the patch.
- The four open items at the end of the spec are built, each with a default Dan can change: neighbourhood properties (off; `MLS_CREATE_NEIGHBOURHOOD_PROPERTIES=true` in Worthington turns it on), `priority: "low"` queued behind other work in Identify and Classify (on), inventory paging for dense circles (on, 100 per run), and changing `expiresAt` after hire (admin `POST …/expiry`).
