# Running the code locally

A step-by-step guide to getting the generator running on your own computer. Commands are for PowerShell on Windows; the macOS/Linux version is shown where it differs. For settings, the API and operating it in production, see [USAGE.md](./USAGE.md).

## 1. What you need

- Node.js 22.13 or newer (`node --version` to check). Get it from https://nodejs.org.
- Git.
- An Apify token, only if you want to read real realtor.ca listings. Everything else works without one.

## 2. Get the code

```powershell
git clone https://github.com/hasini2k8/Worthington-MLS-signal-generator.git
cd Worthington-MLS-signal-generator
npm install
```

## 3. Run the tests

No keys or settings needed. They use made-up listings.

```powershell
npm test             # unit tests (49)
npm run e2e          # full lifecycle over HTTP against a stand-in Worthington (22 checks)
npm run acceptance   # against a local copy of Worthington's side (34 checks)
```

Each one ends with a pass/fail count. All should pass.

## 4. Try it in the playground

The quickest way to see what it does.

```powershell
npm run playground -- --sample
```

Open http://localhost:4300. Click the map to place a circle, press Hire watch, then Run now. The right-hand column shows every signal Worthington would receive. Change a price under "made-up listings", save, and run again to see a price-change signal.

To read real listings instead, put your Apify token in `.env` (step 6) and run `npm run playground` without `--sample`. Each read costs a few cents of Apify credit.

Press Ctrl+C in the terminal to stop it.

## 5. Run the generator by hand

This runs the real generator against a stand-in for Worthington, so you can call its API yourself. Use three terminals, all in the repo folder.

Terminal 1, the stand-in Worthington. It prints one line per signal it receives:

```powershell
npm run stub:signals
```

Terminal 2, the generator, using made-up listings:

```powershell
$env:SIGNAL_GENERATOR_ASSIGN_SECRET = "dev"
$env:API_BASE_URL = "http://127.0.0.1:8790"
$env:MLS_FIXTURE_FILE = "samples/mls-fixture.json"
$env:GENERATOR_WATCH_FILE = "data/local/watches.json"
$env:GENERATOR_SNAPSHOT_DIR = "data/local/snapshots"
$env:MLS_CACHE_TTL_MS = "0"
npm run generator
```

On macOS/Linux, put the settings in front of the command instead:
`SIGNAL_GENERATOR_ASSIGN_SECRET=dev API_BASE_URL=http://127.0.0.1:8790 MLS_FIXTURE_FILE=samples/mls-fixture.json GENERATOR_WATCH_FILE=data/local/watches.json GENERATOR_SNAPSHOT_DIR=data/local/snapshots MLS_CACHE_TTL_MS=0 npm run generator`

`MLS_CACHE_TTL_MS=0` turns off the shared read cache. Normally a read is reused for 12 hours, so watches on the same area share one Apify call; for local testing you want every read to see your edits.

Terminal 3, hire a watch on a 1 km circle in downtown Hamilton and read it now:

```powershell
$h = @{ Authorization = "Bearer dev" }
$watch = @{
  contractId = "demo-1"; userId = "me"; credential = "demo-cred"
  subject = @{ kind = "neighbourhood"; provider = "mls"; centre = @{ lat = 43.2557; lng = -79.8711 }; radiusMeters = 1000 }
} | ConvertTo-Json -Depth 5
Invoke-RestMethod http://localhost:8791/assign -Method Post -Headers $h -ContentType application/json -Body $watch
Invoke-RestMethod http://localhost:8791/scrape -Method Post -Headers $h -ContentType application/json -Body '{"contractId":"demo-1"}'
```

`/assign` answers `accepted` and `/scrape` answers `accepted: True`. Terminal 1 then shows the first signals: one `listing_inventory` per listing in the circle.

Other calls to try (same headers):

```powershell
Invoke-RestMethod http://localhost:8791/health
Invoke-RestMethod http://localhost:8791/metrics -Headers $h
Invoke-RestMethod http://localhost:8791/pause  -Method Post -Headers $h -ContentType application/json -Body '{"contractId":"demo-1"}'
Invoke-RestMethod http://localhost:8791/resume -Method Post -Headers $h -ContentType application/json -Body '{"contractId":"demo-1"}'
Invoke-RestMethod http://localhost:8791/revoke -Method Post -Headers $h -ContentType application/json -Body '{"contractId":"demo-1"}'
```

To see a change signal, edit a `listPrice` in `samples/mls-fixture.json`, save, and call `/scrape` again. Terminal 1 shows a `price_change` for that listing. Undo the edit afterwards with `git checkout samples/mls-fixture.json`.

To use real realtor.ca listings here, leave out `MLS_FIXTURE_FILE` and set `$env:APIFY_TOKEN` to your token.

## 6. Run it for real

Against Worthington's real API, with real listings.

```powershell
Copy-Item .env.example .env
notepad .env
```

Fill in at least:

| Setting | Value |
|---|---|
| `APIFY_TOKEN` | Your Apify token |
| `SIGNAL_GENERATOR_ASSIGN_SECRET` | A long random value; Worthington's API must use the same one |
| `API_BASE_URL` | Worthington's API, for example `https://api.worthington.ai` |
| `GEOCODIO_API_KEY` | Your Geocodio key, so address watches can be placed on the map. Without one, `GEOCODER=nominatim` plus `GEOCODER_USER_AGENT` works for local runs. |

Then check the setup and start it:

```powershell
npm run doctor
npm run generator
```

`doctor` checks the settings, the storage folders, the Apify token and that Worthington answers. Fix anything it marks as failing before starting.

The generator listens on port 8791. Worthington hires watches through its own admin API (see [USAGE.md](./USAGE.md#hiring-a-watch-from-worthington)); for Worthington to reach a generator on your computer it needs a public address (see [hosting.md](./hosting.md)).

## 7. Stopping and starting over

- Ctrl+C stops the generator. It finishes the listing it is on and saves its state first.
- Watches and snapshots are kept in `data/` (or `data/local/` for step 5), so a restart picks up where it left off.
- To start fresh, stop the generator and delete that folder: `Remove-Item -Recurse data/local`.

## Common problems

| Problem | Fix |
|---|---|
| `node` is not recognised | Install Node.js 22.13+ and open a new terminal |
| `EADDRINUSE` on 8791, 8790 or 4300 | Something is already using that port. Stop the other copy, or set `$env:PORT` to another port |
| Generator refuses to start and names a setting | That setting is missing or invalid. Set it, or add it to `.env` |
| `401` from the generator | The `Authorization: Bearer` value doesn't match `SIGNAL_GENERATOR_ASSIGN_SECRET` |
| Apify says the token was rejected or out of credit | Check the token in `.env`, or the account's usage on apify.com |
| Warning that the assign secret is shorter than 24 characters | Harmless with `dev` for local testing. Use a long random value for real |
| `/scrape` answers `409` | A read for that watch is already running. Wait a moment |
