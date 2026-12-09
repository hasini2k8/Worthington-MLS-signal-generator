# Worthington changes for the MLS signal generator

For: whoever owns the Worthington API (the code with `HttpSignalGeneratorGateway`, `POST /signals`, and `/admin/users/:id/signal-generators`).
Why: the MLS generator in this repo is built and tested against Dan's contract (*MLS scraper signal generator*, decisions dated 25 Nov 2026). Worthington does not accept MLS yet, so every real submit would be refused. This page lists exactly what Worthington has to change, in build order, with the requests, responses and tests for each. Nothing here changes the mail (Unipile) path.

The generator side is done: see [`spec-compliance.md`](./spec-compliance.md). Section numbers below match the contract's *Worthington changes required* list.

---

## 0. Wiring (configuration only)

| Worthington setting | Value |
|---|---|
| `SIGNAL_GENERATOR_BASE_URL` | The generator's public origin, wherever it is hosted ([`hosting.md`](./hosting.md)), no path |
| `SIGNAL_GENERATOR_ASSIGN_SECRET` | Same random value the generator has (32+ characters). Bearer on every call Worthington makes to the generator |
| `API_BASE_URL` | Worthington's public HTTPS origin. The generator posts to `{API_BASE_URL}/signals` |

If the mail generator already uses `SIGNAL_GENERATOR_BASE_URL`, Worthington needs a per-generator base URL and secret (for example `SIGNAL_GENERATOR_MLS_BASE_URL` / `..._ASSIGN_SECRET`) and must pick the gateway by the contract's `generator` value. Do not point mail contracts at the MLS process.

---

## 1. Contract row: allow MLS

Schema changes on the signal-generator contract table:

| Column | Change |
|---|---|
| `generator` | New column (or enum value): `email` (existing rows) or `mls` |
| `subject` | JSON. Mail keeps `{ kind: "mailbox", provider: "unipile", accountId }`. MLS stores the validated, normalized subject: `{ kind: "property_address", provider, address }` or `{ kind: "neighbourhood", provider, centre, radiusMeters, filters? }` |
| `subject_key` | New, indexed: the canonical dedupe key (format below). Unique per user among `active` and `paused` rows |
| `binding` | JSON or `null`: `{ contactId?, propertyId?, opportunityId? }` |
| `interest` | Array of event types (defaults below) |
| `expires_at` | Nullable timestamp with time zone |
| `status` | Add `paused` and `expired` to the existing `pending / active / rejected / revoked` |
| `account_id` | Nullable for MLS rows. Do not invent a fake account id |

Dedupe keys (identical to the generator's `subjectKey`, `src/signal/subject.js`):
- Address: `property_address|{country}|{province or ""}|{city lower}|{streetName lower}|{houseNumber lower}|{addressLine2 lower or ""}`, using the geocoder's canonical parts when geocoding succeeds.
- Neighbourhood: `neighbourhood|{lat 5 dp}|{lng 5 dp}|{radiusMeters}|{propertyTypes sorted, comma-joined}|{unit or "sqft"}|{min or ""}|{max or ""}`.

Unipile rules (one `active` contract per account, webhook registration) must not apply to `generator = "mls"`.

## 2. Admin hire and list

### `POST /admin/users/:id/signal-generators` (permission `create`)

Keep `{ "accountId" }` exactly as it is. Add the MLS body:

```json
{
  "generator": "mls",
  "subject": { "kind": "property_address", "provider": "mls", "address": { "houseNumber": "123", "streetName": "Main St W", "city": "Hamilton", "province": "ON" } },
  "binding": { "propertyId": "prop-1" },
  "interest": ["property_baseline", "price_change", "status_change"],
  "expiresAt": "2027-05-25T00:00:00.000Z"
}
```

Steps:
1. Validate with the same rules the generator applies (port `validateSubject`, `validateBinding`, `validateInterest`, `validateExpiresAt` from `src/signal/subject.js`; the rules are listed in the contract's *Validation* section). Invalid → `400 { "error": "<reason>" }`. `expiresAt` not strictly in the future → `400`. A neighbourhood hire with `binding.propertyId` → `400`.
2. Geocode an address subject with the shared geocoder when possible (open item: which geocoder). Compute `subject_key`.
3. Same user, same `subject_key`:
   - `active` row → `200 { "assignStatus": "accepted", "contract" }`, do not call the generator.
   - `paused` row → `409 { "error": "A paused contract already exists for this subject", "contract" }`.
   - `pending`, `rejected`, `revoked` or `expired` row → reuse it: new credential, back to `pending`, assign again.
4. Otherwise create the row (`pending`). Mint the credential (32 random bytes, base64url), store only its SHA-256 hex.
5. `POST {SIGNAL_GENERATOR_BASE_URL}/assign` with Bearer `{assign secret}`:

```json
{ "contractId": "c-mls-1", "userId": "user-1", "credential": "<plaintext, sent once>", "subject": { }, "binding": { }, "interest": [ ], "expiresAt": "2027-05-25T00:00:00.000Z" }
```

6. Handle the answer exactly as for mail: `200 { status: "accepted" }` → `active`; `200 { status: "rejected", reason }` → `rejected`, store `reason`, replace the credential hash; anything else or a network error → stay `pending`.

Default `interest` when omitted:
- address: `property_baseline, listing_inventory, listing_new, price_change, status_change, relisted, listing_updated, listing_removed`
- neighbourhood: the same without `property_baseline`

### `GET /admin/users/:id/signal-generators` (permission `read`)

Keep `accounts` and the mailbox contracts. Add MLS contracts with `accountId: null`, `generator: "mls"`, `subject` (or a short summary), `expiresAt`, `status`, `rejectedReason`, `updatedAt`. Never return the credential.

### `DELETE /admin/users/:id/signal-generators/:contractId`

Unchanged behaviour: call `POST /revoke { contractId }`, mark `revoked` and replace the credential hash even if the generator is unreachable. An already `expired` row stays `expired`.

## 3. `POST /signals`: accept listing signals

Today a generator credential is accepted only for `signalType: "email"` + `sourceType: "unipile"`. For a contract with `generator = "mls"`:

| Check | Rule |
|---|---|
| Credential | Must match this contract's hash; contract must be `active` (not `paused`, `expired`, `revoked`) and, if `expires_at` is set, not past it → otherwise `401` |
| `signalType` | Must be `listing`. `email` on an MLS contract → `400` |
| `sourceType` | Must be `mls` |
| `sourceId` | 1–512 characters. Idempotency key stays user + `sourceType` + `sourceId`: a repeat → `200` duplicate |
| `content.body` | Required JSON string (≤ 256 KB) of the listing envelope; see the listing gate below |
| `content.contactId / propertyId / opportunityId` | Present; must equal the contract binding or be `null`. Neighbourhood contracts send `null` for all three |
| `userId` in body | If present and different from the credential's user → `400` |
| `subject`, `sender` | Optional, ≤ 500 characters. `subject` here is the signal title, not the watch subject |

Status codes unchanged: `201` queued, `200` duplicate, `400`, `401`, `422`, `503`, `500`.

## 4. Listing gate (instead of the email envelope gate)

For `signalType: "listing"`, skip the email envelope gate (automated-sender and `from.email` rules are email-only). Parse `content.body` and refuse with `422 { "error": "unresolved", "message": "listing envelope is invalid" }` unless:
- `schema === "worthington.mls_signal.v1"`, `tier === "third_party"`, `priority` is `low` or `normal`
- `eventType` is one of `property_baseline, listing_inventory, listing_new, price_change, status_change, relisted, listing_updated, listing_removed`
- `contract.contractId` matches the request's `contractId`
- `listing` is an object (for `listing_removed`, `leftReason` is one of `off_market, outside_radius, outside_filters, not_found`)

Read `tier` and `priority` from the envelope; they are not new `/signals` fields. Redact `content.body`, `sender` and `subject` before storing, as for mail.

## 5. Identify: what to do with a listing

- Bound `propertyId` → attach to that property.
- Unbound → may match on `content.address` / `content.property` (civic line or MLS number).
- Neighbourhood `listing_inventory` / `listing_new` arrive once per watching contract. They are not requests to create a property. The patch creates one only when `MLS_CREATE_NEIGHBOURHOOD_PROPERTIES=true` (off by default); an unbound address watch with no match does create its property.
- No property: the signal is still stored (`201`, so the generator does not resend it) and Identify rejects it.
- The envelope's `contract.binding.propertyId`, when present, must be the contract's own, or `POST /signals` answers `422`.
- `priority: "low"` listings are queued at BullMQ priority `LOW` in Identify and Classify.

## 6. Gateway: MLS scrape and messages

Extend `HttpSignalGeneratorGateway` (and the admin routes that call it):
- Scrape for an MLS contract: `POST /scrape { "contractId" }`. Do not apply the mail-only `days` / participants checks. The generator answers `202 { accepted: true }` or `409` (already running); same handling as mail.
- Messages for an MLS contract: `POST /messages { "contractId", "listingId" }`, where `listingId` is a `listingKey` such as `TREB:X1234567`. Expect `201 { status: "submitted", contractId, listingId }`, `200 { status: "duplicate", … }` or `500 { status: "failed", …, reason }`. Require `listingId` in the `200`/`201` body the same way mail requires `emailId`.

## 7. Pause, resume and expiry

New admin routes (permission `create`; contract must belong to the user; empty body):
- `POST /admin/users/:id/signal-generators/:contractId/pause` → generator `POST /pause { contractId }`
- `POST /admin/users/:id/signal-generators/:contractId/resume` → generator `POST /resume { contractId }`
- `POST /admin/users/:id/signal-generators/:contractId/expiry { expiresAt }` → generator `POST /expiry { contractId, expiresAt }`. `null` clears it. Same answers as pause, with `400 "Contract cannot be changed"` when not active or paused, and `400` with the reason for a past or timezone-less value.

| Situation | Admin answer |
|---|---|
| Generator answered `200 { status: "paused" }` / `{ status: "active" }` | `200 { "contract": { contractId, status, accountId: null, expiresAt } }` and update the row |
| No such contract for this user | `404 { "error": "Contract not found" }` |
| Pause when status is not `active` or `paused` | `400 { "error": "Contract cannot be paused" }` |
| Resume when status is not `paused` | `400 { "error": "Contract cannot be resumed" }` |
| Generator unreachable | `502 { "error": "Failed to forward to signal generator" }` and leave the status unchanged |
| Gateway not configured | `503 { "error": "Signal generator is not configured" }` |

Credential hashes are not replaced on pause or resume. While `paused`, admin scrape and messages answer `400 { "error": "Signal generator contract is not active" }`.

Expiry job (e.g. every few minutes): for `active` or `paused` rows with `expires_at <= now`, set `expired`, replace the credential hash, and call `POST /revoke { contractId }` (best effort, like DELETE). An expired contract cannot be paused or resumed; hiring the same subject again reuses the row.

## 8. Staff views

`GET /admin/signals/:signalId` must show a listing signal readably after redaction: address, event type, priority, list and sold price, status, the `diff`, and the `ambiguousAddress` flag.

---

## Acceptance tests (Worthington side)

Working reference: [`scripts/worthington-sim.js`](../scripts/worthington-sim.js) is a small in-memory copy of this whole spec (hire, list, revoke, pause/resume, scrape, messages, `POST /signals` with the listing gate, expiry). `npm run acceptance` runs the real generator against it and checks tests 1–8 below (34 checks, all passing). It never contacts Worthington; use it as a reference while building the real changes.

Run these against a test generator (`npm run generator` with `MLS_FIXTURE_FILE=samples/mls-fixture.json`) or the hosted one with a test user.

1. Hire an address watch → contract `active`; the generator's `/metrics` shows one `property_address:active` watch.
2. Hiring the same subject again for that user → `200 accepted`, generator not called. `"123 Main St"` and `"123 Main Street"` dedupe once geocoding is wired.
3. Hire with `radiusMeters: 3001`, a past `expiresAt`, or a neighbourhood with `propertyId` → `400`.
4. First scrape → one `property_baseline` arrives at `POST /signals` with `signalType: "listing"`, `sourceType: "mls"`, a parseable `worthington.mls_signal.v1` body, and the bound `propertyId` → `201`. Sending it again → `200` duplicate.
5. An MLS signal with `signalType: "email"` → `400`; a malformed envelope → `422` with a listing reason.
6. Pause → `paused`; admin scrape → `400`; resume → `active`; with the generator stopped, pause → `502` and the status is unchanged.
7. Set `expiresAt` a few minutes ahead → after it passes, the row is `expired`, the credential hash is replaced, `/revoke` is called, and further submits → `401`.
8. Revoke → `revoked`; later submits with that credential → `401`.
9. Mail regression: a mailbox hire, scrape and signal behave exactly as before.

## Open decisions (Dan)

Geocoder vendor; which data source and its terms; whether Worthington creates properties from neighbourhood signals; whether `priority: "low"` is deprioritized; a cap for very dense circles; changing `expiresAt` after hire.

---

## Checked against Worthington's code

Read (not changed) from `Worthington-AI/worthington-official` at `89021471` (main, 26 Nov 2026). Worthington had no MLS or listing-signal support at that commit, so every change above was needed; all ten are built in [`worthington-patch/`](../worthington-patch/README.md). Three points were not in the sections above; they are marked new.

| # | File in Worthington | Today | Change for MLS |
|---|---|---|---|
| 1 | `domain/src/signals/signal.ts` | `SIGNAL_TYPES = ['raw', 'linkedin', 'email']` | new: add `'listing'` |
| 2 | `application/src/signals/ingest-signal.ts` → `assertAcceptedSignalType` | accepts only `raw` and `email` for every signal, before any contract check | new: accept `listing`, and register a listing processor beside `email-signal-processor.ts` (the listing gate of section 4, then Identify of section 5) |
| 3 | `src/api/routes/signals.ts` → `assertContractSubmit` | requires `signalType: 'email'` and `sourceType: 'unipile'` | for an MLS contract require `listing` / `mls` (section 3) |
| 4 | same function | when the contract has no binding, any non-null `content.contact` or `content.property` is refused: `400 property does not match contract binding` | new: allow the `content.property` (and `content.contact`) anchors on MLS contracts. Dan's contract has the generator fill `content.property` with the civic line on unbound address watches and neighbourhood watches, so Identify can match a property; today every such signal would be refused. The three binding ids stay `null`, which already passes. |
| 5 | `ingest-signal.ts` → `anchorsFrom` | reads only `content.contact` and `content.property`; `content.address` is silently dropped | read `content.address` too, or have Identify match on `content.property` (the generator sends the civic line in both) |
| 6 | `domain/src/signals/contract.ts` | `generator: 'email'`, mailbox subject only, statuses `pending / active / rejected / revoked`, no `expiresAt` | section 1: `mls`, the two MLS subjects, `paused` and `expired`, `expiresAt` |
| 7 | `infrastructure/src/persistence/postgres/schema/signal-contracts.ts` | mailbox columns | the section 1 columns, through the repo's migration workflow (`docs/DATABASE-MIGRATIONS.md`) |
| 8 | `infrastructure/src/generators/HttpSignalGeneratorGateway.ts` | `/messages` sends and requires `emailId`; `/scrape` sends `days` or `participants`; no pause or resume | section 6 and 7: `listingId`, `{ contractId }` scrape, `pause()` and `resume()` |
| 9 | `src/api/routes/admin-signal-generators.ts` | hire takes only `accountId`; scrape requires `days` or contacts | section 2 hire body; scrape with no `days` for MLS; the pause and resume routes |
| 10 | `src/server.ts` (around line 536) | one gateway from `SIGNAL_GENERATOR_BASE_URL` / `SIGNAL_GENERATOR_ASSIGN_SECRET` | section 0: a gateway per generator, picked by the contract's `generator` |

Already compatible, no change: the `/signals` auth middleware (an unknown Bearer token is treated as a generator credential), the field limits (`content.body` 256 KB, `sourceId` 512, `sender` and `subject` 500, `sourceType` 64) and the `receivedAt` format (the generator's ISO time with milliseconds and `Z` matches). The generator needs no change for any of these ten points.
