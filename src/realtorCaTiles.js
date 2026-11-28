// Every for-sale realtor.ca listing in an area, via the Apify realtor.ca actor. One actor run
// returns at most `maxListings` (500) listings, so a run that comes back full is split into four
// tiles and re-read (up to `maxSplits` levels); tiles run a few at a time. Returns the raw actor
// records (the CLI's Realtor.ca mapper reads them) plus counts, including results paid for.
// A tile whose exact map URL already ran on Apify in the last 48 hours (same input) is reused:
// a finished run is downloaded, a running one is waited on. Nothing is paid for twice after an
// interrupted scrape. Pass `reuse` (a Map url -> run) to share the lookup across areas.
import { runActor as defaultRunActor, recentRunsWithInput, waitForRunItems, datasetItems } from './apify.js';
import { ACTOR_ID, bbox, mapUrl, quadrants } from './signal/adapters/realtorCaApify.js';

/**
 * @param {{lat:number,lng:number}} centre
 * @param {number} radiusKm
 * @param {{maxListings?:number,maxSplits?:number,concurrency?:number,runActor?:Function,log?:Function}} o
 */
export async function scrapeRealtorCaArea(centre, radiusKm, { maxListings = 500, maxSplits = 4, concurrency = 3, runActor = defaultRunActor, log = console.error, reuse = new Map() } = {}) {
  const items = new Map(); // realtor.ca Id -> record (tiles overlap at their edges)
  const queue = [{ b: bbox(centre, radiusKm * 1000), depth: 0 }];
  let runs = 0; let paid = 0; let truncated = 0; let failed = 0; let reused = 0;

  async function runTile({ b, depth }) {
    let got;
    const url = mapUrl(b);
    const prior = reuse.get(url);
    try {
      if (prior && prior.input?.maxListings === maxListings) {
        got = prior.status === 'SUCCEEDED' ? await datasetItems(prior.datasetId) : await waitForRunItems(prior.id);
        reused++;
      } else got = await runActor(ACTOR_ID, { startUrls: [{ url: mapUrl(b) }], maxListings, numberOfWorkers: 5, getDetails: true, simplifyOutput: false },
        { timeoutSec: 3600, log: () => {} });
    } catch (e) {
      failed++;
      log(`  tile failed (depth ${depth}): ${String(e.message).slice(0, 160)}`);
      return;
    }
    runs++; if (!prior) paid += got.length;
    if (got.length >= maxListings && depth < maxSplits) {
      for (const q of quadrants(b)) queue.push({ b: q, depth: depth + 1 });
      return;
    }
    if (got.length >= maxListings) truncated++;
    for (const r of got) items.set(String(r?.Id ?? r?.MlsNumber ?? `${items.size}`), r);
  }

  let active = 0;
  const workers = Array.from({ length: concurrency }, async () => {
    while (queue.length || active > 0) {
      const t = queue.shift();
      if (!t) { await new Promise((r) => setTimeout(r, 1000)); continue; }
      active++;
      try { await runTile(t); } finally { active--; }
    }
  });
  await Promise.all(workers);
  return { items: [...items.values()], runs, paid, truncated, failed, reused };
}

/** Map of map URL -> recent run (with input) for the realtor.ca actor, for `reuse`. */
export async function recentTileRuns() {
  const m = new Map();
  for (const r of await recentRunsWithInput(ACTOR_ID)) {
    const u = r.input?.startUrls?.[0]?.url;
    if (u && !m.has(u)) m.set(u, r); // newest first: keep the latest run per tile
  }
  return m;
}
