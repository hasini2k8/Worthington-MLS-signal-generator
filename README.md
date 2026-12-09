# Worthington MLS signal generator

Watches MLS listings for Worthington. Worthington hires a watch on a home (an address) or an area (a circle up to 3 km). Once a week the generator reads realtor.ca for each watch, compares it with the last read, and posts one signal per change to Worthington's `POST /signals`: new listings, price changes, status changes, relistings and removals.

```
Worthington ──/assign /revoke /pause /resume /expiry /scrape /messages──► generator
                                                                    │  realtor.ca via Apify (shared cache)
                                                                    │  drop leases · circle + filters · diff vs last good read
Worthington ◄──────────────── POST /signals (one per change per watch) ┘
```

It implements the *MLS scraper signal generator* contract (decisions dated 25 Nov 2026). It is a single Node process with no runtime dependencies and keeps its state in files on one disk.

## Documentation

| Doc | What's in it |
|---|---|
| [docs/RUNNING.md](docs/RUNNING.md) | Step by step: install, tests, playground, running it by hand, running it for real |
| [docs/USAGE.md](docs/USAGE.md) | Settings, running it, hiring watches, the API, what Worthington receives, day-to-day running, troubleshooting |
| [docs/hosting.md](docs/hosting.md) | What a host needs, and setting it up on Railway |
| [docs/worthington-mls-changes.md](docs/worthington-mls-changes.md) | What Worthington's API must change to hire this generator |
| [worthington-patch/](worthington-patch/README.md) | Those changes, built as a patch for Worthington's code, with tests |
| [docs/spec-compliance.md](docs/spec-compliance.md) | Every contract requirement, with the code and test that cover it |
| [docs/design-notes.md](docs/design-notes.md) | Open choices, dense areas, cross-board merge, live checks, code map |
| [docs/listing-tools.md](docs/listing-tools.md) | The older listing database, sheets and site in this repo (not part of the contract) |

## Quick start

Needs Node 22.13 or newer.

```bash
npm install
cp .env.example .env     # set SIGNAL_GENERATOR_ASSIGN_SECRET, API_BASE_URL and REALTOR_CA_APIFY_TOKEN
npm run doctor           # checks settings, storage, the Apify token and that Worthington answers
npm run generator        # starts the generator on port 8791
```

To try it without Apify or Worthington, run `npm run playground` and open http://localhost:4300. It runs the real generator against a stand-in Worthington: hire watches on a map, change listings, and see every signal Worthington would receive. Add `-- --sample` to use made-up listings instead of live realtor.ca.

## Tests

```bash
npm test             # unit tests for the contract
npm run e2e          # the full lifecycle over HTTP against a stand-in /signals
npm run acceptance   # against a local copy of Worthington's side
```

All three run on every push (`.github/workflows/test.yml`). They use fixture listings only and need no secrets.

## Layout

| Path | What |
|---|---|
| `src/signal/` | The generator |
| `test/` | Unit tests |
| `scripts/` | `doctor`, `e2e`, `acceptance`, the playground, a stand-in `/signals`, a local Worthington copy, and tools for the listing database |
| `worthington-patch/` | The Worthington-side changes |
| `Dockerfile`, `docker-compose.yml`, `railway.toml` | Container and hosting |
| `samples/` | Made-up listings for tests and the playground |
| `src/` (outside `signal/`), `config/`, `video/` | The listing database tools and the explainer video |
