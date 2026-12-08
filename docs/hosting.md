# Hosting the MLS signal generator

The generator is one Docker container (`Dockerfile`). Any host works if it gives it these four things:

| Need | Why |
|---|---|
| **Always on**, never put to sleep | The 7-day cadence and retries run inside the process. A host that sleeps idle services stops every watch. |
| **One instance only** | The scheduler must not run twice, and the watch file has one writer. |
| **A persistent disk at `/data`** (1 GB is plenty) | `watches.json` holds the contracts and their credentials, and the snapshots decide what counts as a change. Losing them means re-sending baselines and inventories. |
| **A public HTTPS address** | Worthington calls `/assign`, `/revoke`, `/scrape`, `/messages`, `/pause` and `/resume` on it, and the generator must reach `{API_BASE_URL}/signals`. |

Secrets on every host: `SIGNAL_GENERATOR_ASSIGN_SECRET` and `REALTOR_CA_APIFY_TOKEN` (or `APIFY_TOKEN`). Settings: `API_BASE_URL`, plus the geocoder settings if one is used (`.env.example` lists them all). `npm run doctor` checks a host before Worthington hires anything.

## Options

### 1. Railway (production)

Running now at `https://mls-generator-production.up.railway.app`: one service built from the `Dockerfile`, a 1 GB volume at `/data`, and the secrets set as service variables. Deploy changes with `railway up --service mls-generator`. The steps below also move it into Worthington's own Railway project.

Worthington already runs its API and workers on its own hosting, and it is the only caller of the generator. Running the container next to the API is the simplest setup: no second account, no public origin to keep in sync, and the assign secret never leaves Worthington's secret store.

What to hand over: this repo (or the built image), the four needs above, and the settings in section 0 of [`worthington-mls-changes.md`](./worthington-mls-changes.md). On Railway, [`railway.toml`](../railway.toml) builds the `Dockerfile`, keeps one replica and checks `/health`. Add a volume mounted at `/data` and the two secrets in the service settings, set `API_BASE_URL` to Worthington's API origin, then give the service's public address and the assign secret to the API as `SIGNAL_GENERATOR_MLS_BASE_URL` and `SIGNAL_GENERATOR_MLS_ASSIGN_SECRET`.

### 2. Any computer with a Cloudflare tunnel (free, for demos and testing)

No account or card is needed for a quick tunnel. The computer has to stay on, and the address changes each time the tunnel restarts, so this is for a demo or the staging test, not for production.

```sh
docker build -t mls-generator .
docker run -d --name mls-generator --restart unless-stopped --env-file .env -p 8791:8791 -v mls-data:/data mls-generator
cloudflared tunnel --url http://localhost:8791
```

`cloudflared` prints an `https://<words>.trycloudflare.com` address. Give that to Worthington as `SIGNAL_GENERATOR_MLS_BASE_URL`. Without Docker, `npm run generator` with the same `.env` works too (state then goes to `data/`).

For a fixed address, a named tunnel (a free Cloudflare account and a domain) keeps the same hostname across restarts.

For a fixed address with no domain, use a free ngrok account instead: its one free dev domain never changes. Save the authtoken with `scripts/set-ngrok-token.ps1` (hidden input), then `scripts/start-local-host.ps1 -Domain <your-domain>.ngrok-free.dev` starts the generator and the tunnel in the background (logs in `data/logs/`). A Windows scheduled task that runs it at login brings both back after a restart. Server calls from Worthington go straight through; a browser sees ngrok's warning page first.

### Free hosts that do not fit as they are

- **Render free web services** sleep after about 15 minutes idle and have no persistent disk, so watches and snapshots would be lost and the cadence would stop.
- **Hugging Face Spaces** and similar free sandboxes also sleep and have no persistent disk on the free tier.

These would work only if the watch file and snapshots moved into a database (for example a free Postgres) and something woke the service on a timer. That is a code change, not done.
