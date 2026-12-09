# Hosting

The generator is a single Docker container. We run it on Railway next to Worthington's API, but anything that can keep one container running with a disk attached will do.

A few things matter more than the platform:

- It has to stay up. The weekly reads and the retries are timers inside the process, so a host that sleeps idle apps will quietly stop every watch.
- Run exactly one copy. Two copies would both run the schedule and both write the watch file.
- Give it a persistent disk at `/data`. That's where the watches (including each contract's credential) and the listing snapshots live. If the disk is lost, every watch has to be hired again and the first reads re-send their inventories. 1 GB is far more than it needs.
- It needs an HTTPS address that Worthington can reach, and it needs to be able to reach Worthington's API.

## Railway

You'll need access to Worthington's Railway project, the Apify token, and a few minutes.

1. In the project, click New, then GitHub Repo, and pick `Worthington-MLS-signal-generator`. Railway finds `railway.toml` and builds the Dockerfile. It also sets the health check to `/health` and keeps it at one replica.

2. Before the first deploy finishes, open the service's Settings and add a volume. Set the mount path to `/data`. Without it the service still starts, but everything is wiped on each deploy.

3. Under Variables, add:

   ```
   SIGNAL_GENERATOR_ASSIGN_SECRET=<a long random string>
   REALTOR_CA_APIFY_TOKEN=<the Apify token>
   API_BASE_URL=https://api.worthington.ai
   GEOCODIO_API_KEY=<the Geocodio key>
   ```

   For the secret, `openssl rand -hex 32` or any password generator works. Keep a copy; Worthington needs the same value in step 6. Don't set `PORT`, because Railway sets it.

   The Geocodio key comes from dash.geocod.io (sign up, then API Keys). The free tier is 2,500 lookups a day, far more than hires use, since each address is looked up once. With the key set, Geocodio is used without setting `GEOCODER`.

4. Under Settings, then Networking, click Generate Domain. You'll get something like `mls-generator-production.up.railway.app`.

5. Check it's alive:

   ```
   curl https://<your-domain>/health
   ```

   You should get `{"ok":true}`. The deploy logs should show a `listening` line with `defaultAdapter: "realtor_ca"`.

6. In Worthington's API service, add two variables and redeploy the API:

   ```
   SIGNAL_GENERATOR_MLS_BASE_URL=https://<your-domain>
   SIGNAL_GENERATOR_MLS_ASSIGN_SECRET=<same secret as step 3>
   ```

   This only does something once the Worthington patch in `worthington-patch/` is deployed. Until then the API has nothing that calls the generator.

7. Hire a test watch through Worthington's admin API (examples are in [USAGE.md](./USAGE.md#hiring-a-watch-from-worthington)), then trigger a scrape. The first signals should show up in `GET /admin/signals` within a minute or two.

That's it. Pushes to `main` redeploy automatically if the service is connected to GitHub. Otherwise run `railway up --service <service>` from the repo.

### Things to know

The volume survives deploys and restarts, but not deleting the service. Railway can back up volumes from the volume's settings page. Turning that on is worth it once real customers have watches.

Deploys briefly stop the container. The generator handles SIGTERM by finishing the listing it's on, saving, and exiting; anything it didn't send gets retried a few minutes after it comes back. Nothing is lost, but don't be surprised by a short gap in the logs.

Railway is retiring `railway.toml` in favour of a newer config format on 1 January 2027. When it does, run `railway config migrate` in the repo and commit the result.

## Running it somewhere else

Any machine with Docker:

```
docker build -t mls-generator .
docker run -d --restart unless-stopped --env-file .env -p 8791:8791 -v mls-data:/data mls-generator
```

or just `docker compose up -d`, which does the same thing. Put it behind whatever gives you HTTPS (a reverse proxy, a load balancer, Cloudflare). Before pointing Worthington at it, run `npm run doctor` on the box. It checks the settings, the disk, the Apify token and that Worthington's API answers.

For a quick demo from a laptop, `cloudflared tunnel --url http://localhost:8791` gives you a temporary `https://…trycloudflare.com` address without an account. It changes every time and dies with the laptop, so don't use it for anything real.

## When something's wrong

If `/health` doesn't answer, look at the deploy logs. The generator refuses to start when a required setting is missing and prints which one.

If health is fine but no signals arrive, check `GET /metrics` (it needs the assign secret as a Bearer token). `submits` shows what Worthington answered. A pile of `401` means the secret or credentials don't match. `scrapes.failed` going up usually means the Apify token is wrong or out of credit.

If watches disappear after a deploy, the volume isn't mounted at `/data`.
