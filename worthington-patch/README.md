# Worthington changes for the MLS signal generator

`mls-signal-generator.patch` is every change Worthington needs to hire this generator, items 1–10 of
[`docs/worthington-mls-changes.md`](../docs/worthington-mls-changes.md). It is made against
Worthington-AI/worthington-official at commit `8902147116b3456f3aace6211b908c52a85d2a0f` and applies
cleanly there (44 files, 36 changed and 8 new).

## Apply

From the root of a worthington-official checkout:

```sh
git switch -c feat/mls-signal-generator 8902147116b3456f3aace6211b908c52a85d2a0f
git apply --check /path/to/mls-signal-generator.patch
git apply /path/to/mls-signal-generator.patch
./scripts/app.sh db:migrate
```

On a newer `main`, try `git apply --3way` instead.

Migration `0111_signal_contracts_mls.sql` is written by hand: `signal_contracts` is not in
`drizzle.config.ts`, so `drizzle-kit generate` does not see it (the table's first migration, 0090, was
written the same way). The migration is idempotent and has its `_journal.json` entry.

## What it changes

| Area | Change |
|---|---|
| Signals | New signal type `listing`; a listing processor that checks the `worthington.mls_signal.v1` envelope (422 with a reason when it is malformed); listing agents never become contacts; the listing's address is kept as an anchor. The property comes from the bound `propertyId`, else one exact address match, else a new property (address watches; neighbourhoods only with `MLS_CREATE_NEIGHBOURHOOD_PROPERTIES=true`) |
| Queue | `priority: "low"` listings go into Identify and Classify at BullMQ priority `LOW` |
| `POST /signals` | An MLS contract submits `listing` / `mls`; an unbound watch may send the property and address anchors but not binding ids; the envelope's `contract.contractId` and any bound `propertyId` must match; a contract past its `expiresAt` is refused (401) |
| Contracts | Generator `mls`, statuses `paused` and `expired`, `expires_at`, and `subject_key` (one live watch per subject per user, enforced by a unique index); migration 0111 |
| Gateway | `MlsSignalGeneratorGateway`: pause, resume, expiry changes, `{ contractId }` scrape, one-listing submit that checks the echoed `listingId`, and `expiresAt` sent on assign |
| Admin | MLS hire (dedupe, 409 on a paused subject, reuse of a pending, rejected, revoked or expired row), list with `generator`, `subject` and `expiresAt`, pause, resume and changing `expiresAt` (404, 400, 502 with the row unchanged, 503), MLS scrape without `days`; revoke leaves an expired contract expired |
| Expiry | `SignalContractExpiryWorker` every 5 minutes (`SIGNAL_CONTRACT_EXPIRY_INTERVAL_MS`): marks lapsed contracts `expired`, replaces the credential hash, revokes on the generator |
| Configuration | The MLS generator has its own `SIGNAL_GENERATOR_MLS_BASE_URL` and `SIGNAL_GENERATOR_MLS_ASSIGN_SECRET`, plus `MLS_CREATE_NEIGHBOURHOOD_PROPERTIES` (in `.env.example`) |
| Staff view | `GET /admin/signals/:id` and the admin Signals page show a listing's address, event, priority, prices, status, diff and the ambiguous-address flag |
| Docs | `docs/DATABASE.md`: `signal_contracts` and the `listing` signal type |

## Tested

- Worthington's own suites: the signal, gateway and admin tests pass (422 of 422), with new tests for
  every change above.
- `tsc -b`: 389 errors, the same as Worthington's code before the patch.
- Full suite: every failure also fails on Worthington's code before the patch.
- End to end, `mls-generator-e2e.test.ts` (9 of 9): Worthington's real admin routes, `POST /signals`,
  HTTP gateway and expiry against this generator running for real on its fixture adapter, with
  in-memory storage. It covers acceptance tests 1–8 of the change spec and the 502 case. To run it,
  copy it to `src/__tests__/` in Worthington and point it at this repo:

  ```sh
  MLS_GENERATOR_DIR=/path/to/Worthington-MLS-signal-generator pnpm exec vitest run src/__tests__/mls-generator-e2e.test.ts
  ```

Not yet tested on Worthington's staging server, which needs Worthington's team to deploy it.
