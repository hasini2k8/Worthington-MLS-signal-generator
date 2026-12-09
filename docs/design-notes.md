# Design notes

Choices the contract left open, behaviour worth knowing, and what the live checks showed. How to run and operate the generator is in [`USAGE.md`](./USAGE.md).

## Choices the contract left open

- Adapter. `realtor_ca` (Apify `scrapemind/realtor-ca-scraper`) is the default for `"provider": "mls"`. It reads the realtor.ca map for a box around the circle, then applies the exact radius. A read that hits `REALTOR_CA_MAX_LISTINGS` (500) is reported incomplete, so a dense circle fails instead of sending a partial inventory.
- Address watches need coordinates with this adapter: from the geocoder (Geocodio, on whenever `GEOCODIO_API_KEY` is set; Nominatim for local runs) or `address.lat`/`lng` on the hire. Without them the read fails and retries; the hire itself still succeeds.
- Realtor.ca only shows active listings. Sold, terminated and expired listings disappear and are reported as `listing_removed` (`not_found`) after two weekly misses. A new MLS number at a home whose listing just vanished is reported as `relisted`.
- Floor-area filters leave out listings whose size is unknown.
- `/metrics` (Bearer assign secret) is for the generator's operators. Worthington doesn't call it.
- A known edge case comes from the contract's `changeKey` formula: the same change repeating on one listing (799k → 749k, back up, then → 749k again) produces the same `sourceId`, and Worthington answers duplicate.

## Dense areas

When a realtor.ca read comes back full, the adapter splits the box into four tiles and re-reads only the tiles that touch the circle, up to `REALTOR_CA_MAX_SPLITS` levels (2 → at most 16 reads). A busy 3 km downtown circle gets a complete read instead of failing every week. If the smallest tile is still full, the read stays incomplete, so a partial inventory is never sent.

The opening inventory of a busy circle can be several hundred listings. It goes out 100 per run (`MLS_INVENTORY_PAGE_SIZE`), with the next run 10 minutes later (`MLS_INVENTORY_PAGE_INTERVAL_MS`). Those re-reads come from the 12-hour shared cache, so they cost nothing on Apify. Listings not sent yet stay off the snapshot, so they still go out as `listing_inventory` and never as `listing_new`. Once the last page is out, the watch goes back to the weekly cadence. Worthington's side also queues these `priority: "low"` signals behind everything else.

## The spec's open items

| Item | What was built | Default |
|---|---|---|
| Neighbourhood properties | Worthington's listing processor picks the property in this order: the watch's bound `propertyId`, then one exact match on the listing's address, then a new property. A new one is created for an address watch, and for a neighbourhood's `listing_inventory` / `listing_new` / `relisted` only when `MLS_CREATE_NEIGHBOURHOOD_PROPERTIES=true`. A listing with no property is still stored (201, so the generator doesn't resend it), then Identify rejects it. | off for neighbourhoods |
| `priority: "low"` | Low listings are queued at BullMQ priority `LOW` in Identify and Classify, behind emails and normal listings | on |
| Cap for dense areas | Paging, above. The hard cap `MLS_MAX_INVENTORY` is still there | 100 per run; no hard cap |
| Changing `expiresAt` after hire | Generator `POST /expiry`; Worthington admin `POST /admin/users/:id/signal-generators/:contractId/expiry` with `{ expiresAt }` or `null`. The generator is asked first and the row follows its answer | on |

## Cross-board merge (off by default)

The same home is often listed on two or three boards, each with its own MLS number. The contract asks for one signal per board listing, so that is the default. `MLS_MERGE_CROSS_LISTINGS=true` (`src/signal/crosslist.js`) sends one signal per home instead. Copies merge when all of these hold:

- same city, house number and unit (leading zeros ignored)
- same street name, ignoring street type; a missing direction matches, a different one doesn't (King St E ≠ King St W)
- same status
- bedrooms within one (boards disagree on dens)
- price within 3%

A merged listing keeps the first copy's `listingKey` for life, lists the other copies in `listing.alsoListedAs`, stays merged if one board changes price a day early, and is not reported removed while any board still has it. `/messages` accepts any copy's key.

## Live checks (26 Nov 2026)

- Probe: `node scripts/probe-realtor-ca.js 43.2557 -79.8711 1000 50` read 50 for-sale listings within 1 km of downtown Hamilton in 15 s, for about $0.04. MLS number, board, address, coordinates, price, type, description, photos and agent were present for all 50; size for 47, beds 48, baths 49, taxes 49. The 50 listings were only 31 distinct homes.
- Fixes from that run: "Unit# N" suffixes parse as units, hyphenated house ranges ("267-269") stay house numbers, and lot-size bands ("under 1/2 acre") are dropped instead of read as 1 acre.
- End to end with real data: an address watch on a unit listed on two boards sent one `property_baseline` with the bound `propertyId`. A 500 m neighbourhood watch in downtown Hamilton read 127 board copies, 88 inside the circle, which merged into 60 homes and 60 `listing_inventory` signals, all answered 201. Cost was a few cents.

## Code map

| Piece | File |
|---|---|
| Routes, Bearer check (constant time), 1 MB body limit | `src/signal/server.js` |
| Lifecycle, diffs, event choice, first run, removals, relists, submits | `src/signal/engine.js` |
| Subject validation, aliases, dedupe keys | `src/signal/subject.js` |
| Tracked fields, `changeKey`, `sourceId`, priority | `src/signal/diff.js` |
| Listing envelope (`worthington.mls_signal.v1`) and `/signals` body | `src/signal/envelope.js` |
| Watch file (0600), snapshots (0700), shared cache | `src/signal/store.js` |
| Adapters: `realtor_ca`, `fixture` | `src/signal/adapters/` |
| Geocoders: `none`, `nominatim`, `geocodio` | `src/signal/geo.js` |
| Settings and their checks | `src/signal/config.js` |
| Tests | `test/signal.test.js` |

## Explainer video

`video/index.html` draws an 86-second explainer from a real read on a canvas and encodes it in the browser (WebCodecs, no ffmpeg). To rebuild it after a new read: `node scripts/video-data.js <GENERATOR_SNAPSHOT_DIR>`, then `npm run video:server`, open http://localhost:4180 and press Render video. The output goes to `output/video/`.
