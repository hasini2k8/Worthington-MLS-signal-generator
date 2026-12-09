# Hosting

The generator is one Docker container built from the `Dockerfile`. Worthington hosts it on Railway, next to its API.

## What the host must provide

| Need | Why |
|---|---|
| **Always on**, never put to sleep | The weekly cadence and the retries run inside the process. A host that sleeps idle services stops every watch. |
| **Exactly one instance** | The scheduler must not run twice, and the watch file has one writer. |
| **A persistent disk at `/data`** (1 GB is plenty) | `watches.json` holds the contracts and their credentials, and the snapshots decide what counts as a change. Losing them means re-sending baselines and inventories. |
| **A public HTTPS address** | Worthington calls the generator, and the generator must reach `{API_BASE_URL}/signals`. |

## Railway

[`railway.toml`](../railway.toml) builds the `Dockerfile`, keeps one replica and checks `/health`. Railway sets `PORT`, and the generator listens on it.

1. Create a service from this repository.
2. In the service settings, add a volume mounted at `/data`.
3. Set the service variables:
   - `SIGNAL_GENERATOR_ASSIGN_SECRET`: a long random value (32+ characters).
   - `REALTOR_CA_APIFY_TOKEN`: the Apify token.
   - `API_BASE_URL`: Worthington's API origin, for example `https://api.worthington.ai`.
   - `GEOCODER` and `GEOCODER_USER_AGENT` (or `GEOCODIO_API_KEY`), once a geocoder is chosen.
4. Generate a public domain for the service.
5. In Worthington's API, set `SIGNAL_GENERATOR_MLS_BASE_URL` to that domain and `SIGNAL_GENERATOR_MLS_ASSIGN_SECRET` to the same secret.

To deploy a change, run `railway up --service <service>` from the repo, or connect the service to GitHub so pushes to `main` deploy. Watches and snapshots stay on the volume across deploys.

Railway's notice: config files like `railway.toml` keep working until 1 January 2027; after that, run `railway config migrate` to move to Railway's newer config format.

## Elsewhere

Any host that meets the four needs works the same way:

```sh
docker build -t mls-generator .
docker run -d --restart unless-stopped --env-file .env -p 8791:8791 -v mls-data:/data mls-generator
```

or `docker compose up -d`, which does the same with [`docker-compose.yml`](../docker-compose.yml). Run `npm run doctor` on the host before Worthington hires anything.

For a quick demo from a laptop, `cloudflared tunnel --url http://localhost:8791` gives a temporary public `https://…trycloudflare.com` address (no account needed). It changes on every restart and stops when the laptop does, so it is not for production.
