#!/usr/bin/env node
// MLS generator CLI. Run `node src/cli.js help` for usage.
import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { spawnSync } from 'node:child_process';
import { mapRealtorCa } from './adapters/realtorCa.js';
import { mapUs } from './adapters/us.js';
import { runActor, runItems } from './apify.js';
import { openDb, closeDb, upsert, query, getListing, getHistory, stats } from './db.js';
import { findComps } from './comps.js';
import { listingSheet, indexPage, directoryPage, statePageName, STATE_NAMES, fileName, money } from './generate/sheet.js';
import { toCsv, toJson } from './generate/export.js';
import { buildSite } from './generate/site.js';
import { scrapeRealtorCaArea, recentTileRuns } from './realtorCaTiles.js';

if (existsSync('.env')) process.loadEnvFile('.env');

const HELP = `mls-generator

  scrape <job|all> [--from N]  Run job(s) from config/sources.json and store results (--from resumes a multi-market job)
  fetch-run <runId> --source ca|us   Import a finished Apify run's dataset
  import <file.json> --source ca|us  Import a dataset JSON you exported from Apify
  list [filters]               Print listings as a table
  stats                        Counts and average price by country/source/status
  comps <mls#|uid> [--radius 2 --months 12 --limit 10 --active]
  sheets [filters] [--out output/sheets]   Generate HTML listing sheets + index.html
  site [filters] [--out output/site]       Data-driven site for big sets: states, data files, one listing page
  export --format csv|json [filters] [--out output/listings.csv]

  filters: --country CA|US --status Active|Sold|Pending|ForRent --city <text>
           --source realtor_ca|zillow|redfin|realtor_com --min-price N --max-price N --min-beds N --limit N
`;

const { positionals, values: o } = parseArgs({
  allowPositionals: true,
  options: {
    source: { type: 'string' }, country: { type: 'string' }, status: { type: 'string' }, city: { type: 'string' },
    'min-price': { type: 'string' }, 'max-price': { type: 'string' }, 'min-beds': { type: 'string' }, limit: { type: 'string' },
    radius: { type: 'string' }, months: { type: 'string' }, active: { type: 'boolean' },
    format: { type: 'string', default: 'csv' }, out: { type: 'string' }, 'from-raw': { type: 'string' }, from: { type: 'string' }, config: { type: 'string', default: 'config/sources.json' },
  },
});
const [cmd, arg] = positionals;
const filters = () => ({ country: o.country, status: o.status, city: o.city, source: o.source === 'ca' || o.source === 'us' ? undefined : o.source,
  minPrice: o['min-price'], maxPrice: o['max-price'], minBeds: o['min-beds'], limit: o.limit });

const ADAPTERS = { ca: mapRealtorCa, us: mapUs };

/** Runs scripts/homeharvest_fetch.py (free, no API key). Needs Python + `pip install homeharvest`. */
function runHomeHarvest(input, outPath) {
  const args = ['scripts/homeharvest_fetch.py', '--location', input.location, '--listing-type', input.listingType ?? 'sold', '--out', outPath];
  if (input.pastDays) args.push('--past-days', String(input.pastDays));
  if (input.limit) args.push('--limit', String(input.limit));
  const python = process.env.PYTHON ?? (process.platform === 'win32' ? 'python' : 'python3');
  const r = spawnSync(python, args, { stdio: 'inherit' });
  if (r.error?.code === 'ENOENT') throw new Error(`Python not found ("${python}"). Install Python 3.10+, run "pip install -U homeharvest", or set PYTHON to its path.`);
  if (r.status !== 0) throw new Error('HomeHarvest failed (see output above). Is it installed? pip install -U homeharvest');
  return JSON.parse(readFileSync(outPath, 'utf8'));
}

async function ingest(db, items, source) {
  const map = ADAPTERS[source];
  if (!map) throw new Error('--source must be "ca" or "us"');
  const records = [];
  const raws = [];
  let skipped = 0;
  for (const item of items) {
    try { records.push(map(item)); raws.push(item); } catch { skipped++; }
  }
  const s = await upsert(db, records, raws);
  console.log(`Stored ${records.length} listings (${s.inserted} new, ${s.updated} updated, ${s.changed} with price/status changes)${skipped ? `, skipped ${skipped} unrecognised records` : ''}.`);
}

function table(rows) {
  if (!rows.length) return console.log('No listings match.');
  console.table(rows.map((l) => ({
    uid: l.uid, mls: l.mlsNumber, status: l.status,
    price: money(l.status === 'Sold' && l.soldPrice ? l.soldPrice : l.listPrice, l.currency),
    address: l.streetAddress, city: l.city, st: l.stateOrProvince, bd: l.bedrooms, ba: l.bathrooms, sqft: l.livingAreaSqft,
  })));
}

const compsFor = async (db, l) => findComps(l, await query(db, { country: l.country }), {
  radiusKm: Number(o.radius) || 2, monthsBack: Number(o.months) || 12, limit: Number(o.limit) || 10, includeActive: o.active,
});

/**
 * Listings straight from saved scrape files (data/raw/*.json), oldest first so the newest copy of a
 * listing wins. Each file is mapped with the adapter of the scrape job that wrote it. Unreadable
 * (still being written) files are skipped.
 */
function listingsFromRaw(dir) {
  const files = readdirSync(dir).filter((f) => f.endsWith('.json'))
    .map((f) => ({ f, t: statSync(join(dir, f)).mtimeMs })).sort((a, b) => a.t - b.t);
  const { jobs = [] } = existsSync(o.config) ? JSON.parse(readFileSync(o.config, 'utf8')) : {};
  const byUid = new Map();
  let skipped = 0;
  for (const { f } of files) {
    let items;
    try { items = JSON.parse(readFileSync(join(dir, f), 'utf8')); } catch { skipped++; continue; }
    if (!Array.isArray(items)) continue;
    // Raw files are named <job>-...json; the job in config/sources.json says which adapter maps it.
    const job = jobs.filter((j) => f.startsWith(`${j.name}-`)).sort((a, b) => b.name.length - a.name.length)[0];
    const map = (job?.source ?? (/realtor[-_]?ca/i.test(f) ? 'ca' : 'us')) === 'ca' ? mapRealtorCa : mapUs;
    for (const item of items) { try { const l = map(item); byUid.set(l.uid, l); } catch { /* unrecognised record */ } }
  }
  if (skipped) console.error(`Skipped ${skipped} unreadable file(s) in ${dir}.`);
  return [...byUid.values()];
}

async function main() {
  // site --from-raw reads saved scrape files instead of the database (e.g. while a scrape holds it).
  const db = cmd && cmd !== 'help' && !(cmd === 'site' && o['from-raw']) ? await openDb() : null;
  try { await run(db); } finally { await closeDb(db); }
}

async function run(db) {
  switch (cmd) {
    case 'scrape': {
      const { jobs } = JSON.parse(readFileSync(o.config, 'utf8'));
      const todo = arg === 'all' ? jobs : jobs.filter((j) => j.name === arg);
      if (!todo.length) throw new Error(`No job "${arg}". Jobs: ${jobs.map((j) => j.name).join(', ')}`);
      mkdirSync('data/raw', { recursive: true });
      for (const job of todo) {
        if (job.disabled) { console.error(`Skipping ${job.name} (disabled)`); continue; }
        const rawPath = join('data/raw', `${job.name}-${Date.now()}.json`);
        let items;
        if (job.runner === 'realtorca-tiles') {
          // Paid: every for-sale realtor.ca listing around each market's centre, tile by tile.
          const { markets: allMarkets } = JSON.parse(readFileSync(job.markets, 'utf8'));
          // --from N resumes a multi-market job at market N (1-based), e.g. after an interrupted run.
          const markets = allMarkets.slice(Math.max(0, (Number(o.from) || 1) - 1));
          if (markets.length < allMarkets.length) console.error(`Resuming ${job.name} at market ${allMarkets.length - markets.length + 1} of ${allMarkets.length}`);
          let paidTotal = 0;
          const reuse = await recentTileRuns(); // runs already paid for in the last 48 h
          if (reuse.size) console.error(`${reuse.size} recent Apify tile run(s) found; matching tiles are reused, not paid again`);
          for (const [i, m] of markets.entries()) {
            console.error(`[${i + 1}/${markets.length}] ${job.name}: ${m.location} (${m.radiusKm} km)`);
            try {
              const r = await scrapeRealtorCaArea({ lat: m.lat, lng: m.lng }, m.radiusKm, { ...job.input, reuse });
              paidTotal += r.paid;
              writeFileSync(join('data/raw', `${job.name}-${m.state}-${Date.now()}.json`), JSON.stringify(r.items));
              console.error(`  ${r.items.length} listings from ${r.runs} actor runs (${r.paid} results billed${r.reused ? `, ${r.reused} reused runs not billed again` : ''})${r.truncated ? `, ${r.truncated} tile(s) still full` : ''}${r.failed ? `, ${r.failed} tile(s) failed` : ''}`);
              await ingest(db, r.items, job.source);
            } catch (e) { console.error(`  skipped ${m.location}: ${e.message}`); }
          }
          console.error(`${job.name}: done; ${paidTotal} results billed in total (about $${(paidTotal * 0.79 / 1000).toFixed(2)} at $0.79 per 1,000, plus Apify compute)`);
          continue;
        }
        if (job.runner === 'homeharvest' && job.markets) {
          // One HomeHarvest run per market; each market is stored as soon as it arrives, so a
          // failure (rate limit, bad location) costs only that market.
          const { markets: allMarkets } = JSON.parse(readFileSync(job.markets, 'utf8'));
          // --from N resumes a multi-market job at market N (1-based), e.g. after an interrupted run.
          const markets = allMarkets.slice(Math.max(0, (Number(o.from) || 1) - 1));
          if (markets.length < allMarkets.length) console.error(`Resuming ${job.name} at market ${allMarkets.length - markets.length + 1} of ${allMarkets.length}`);
          const failed = [];
          for (const [i, m] of markets.entries()) {
            console.error(`[${i + 1}/${markets.length}] ${job.name}: ${m.location}`);
            try {
              const got = runHomeHarvest({ ...job.input, location: m.location }, join('data/raw', `${job.name}-${m.state}-${Date.now()}.json`));
              await ingest(db, got, job.source);
            } catch (e) { failed.push(m.location); console.error(`  skipped ${m.location}: ${e.message}`); }
            if (i < markets.length - 1) await new Promise((r) => setTimeout(r, Number(process.env.HOMEHARVEST_PAUSE_MS ?? 3000)));
          }
          console.error(`${job.name}: ${markets.length - failed.length}/${markets.length} markets stored${failed.length ? `; failed: ${failed.join('; ')}` : ''}`);
          continue;
        }
        if (job.runner === 'homeharvest') {
          console.error(`Running ${job.name} (HomeHarvest, free)…`);
          items = runHomeHarvest(job.input, rawPath);
        } else {
          console.error(`Running ${job.name} (${job.actor})…`);
          items = await runActor(job.actor, job.input);
          writeFileSync(rawPath, JSON.stringify(items));
        }
        await ingest(db, items, job.source);
      }
      break;
    }
    case 'fetch-run': await ingest(db, await runItems(arg), o.source); break;
    case 'import': await ingest(db, JSON.parse(readFileSync(arg, 'utf8')), o.source); break;
    case 'list': table(await query(db, filters())); break;
    case 'stats': console.table(await stats(db)); break;
    case 'comps': {
      const l = await getListing(db, arg);
      if (!l) throw new Error(`No listing ${arg}`);
      const { comps, summary } = await compsFor(db, l);
      console.log(`Subject: ${l.streetAddress}, ${l.city} · ${l.bedrooms} bd · ${l.livingAreaSqft ?? '?'} sqft · ${money(l.listPrice, l.currency)}`);
      table(comps);
      if (summary) console.log(`Median ${money(summary.medianPrice, l.currency)} · median $/sqft ${summary.medianPricePerSqft ?? '—'} · indicated value ${money(summary.estimatedValue, l.currency)}`);
      break;
    }
    case 'sheets': {
      const out = o.out ?? 'output/sheets';
      mkdirSync(out, { recursive: true });
      const listings = await query(db, filters());
      // Comps candidates: load each country once, not once per listing (thousands of sheets).
      const pools = new Map();
      const compsFrom = async (l) => {
        if (!pools.has(l.country)) pools.set(l.country, await query(db, { country: l.country }));
        return findComps(l, pools.get(l.country), { radiusKm: Number(o.radius) || 2, monthsBack: Number(o.months) || 12, limit: Number(o.limit) || 10, includeActive: o.active });
      };
      // Several states: index.html lists the states, each state gets its own register page,
      // and each sheet links back to its state. One state: a single register, as before.
      const byState = new Map();
      for (const l of listings) { const k = l.stateOrProvince || 'Other'; if (!byState.has(k)) byState.set(k, []); byState.get(k).push(l); }
      const multi = byState.size > 1;
      const nameOf = (code) => STATE_NAMES[code] ?? code;
      for (const l of listings) {
        const back = multi ? { href: statePageName(l.stateOrProvince || 'Other'), label: nameOf(l.stateOrProvince || 'Other') } : undefined;
        writeFileSync(join(out, fileName(l)), listingSheet(l, { comps: await compsFrom(l), history: await getHistory(db, l.uid), ...(back && { back }) }));
      }
      if (multi) {
        const groups = [...byState.entries()].map(([code, ls]) => ({ code, name: nameOf(code), href: statePageName(code), listings: ls }))
          .sort((a, b) => a.name.localeCompare(b.name));
        for (const g of groups) writeFileSync(join(out, g.href), indexPage(g.listings, { title: g.name, back: { href: 'index.html', label: 'All states' } }));
        writeFileSync(join(out, 'index.html'), directoryPage(groups));
        console.log(`Wrote ${groups.length} state pages.`);
      } else writeFileSync(join(out, 'index.html'), indexPage(listings));
      // Static-hosting config so the folder can be deployed as-is (npm run deploy:preview).
      writeFileSync(join(out, 'vercel.json'), JSON.stringify({
        cleanUrls: true,
        headers: [{ source: '/(.*)', headers: [{ key: 'X-Robots-Tag', value: 'noindex' }] }],
      }, null, 2));
      console.log(`Wrote ${listings.length} sheets + index.html to ${out}/`);
      break;
    }
    case 'site': {
      // Large sets: per-state data files + one listing page (fits a static host's file/size caps).
      const out = o.out ?? 'output/site';
      // 80 MB by default: leaves ~20 MB under Vercel Hobby's 100 MB upload cap for more markets.
      const budget = Number(process.env.SITE_MAX_MB ?? 80) * 1024 * 1024;
      const listings = o['from-raw'] ? listingsFromRaw(o['from-raw']) : await query(db, { ...filters(), limit: o.limit ?? 10_000_000 });
      // Keep as much of each description as fits the budget: 280 characters, then 160, then 100, then none.
      let r; let cap;
      for (cap of [280, 160, 100, 0]) {
        r = buildSite(listings, out, { descCap: cap });
        if (r.bytes <= budget || cap === 0) break;
        console.error(`Site is ${(r.bytes / 1048576).toFixed(1)} MB with ${cap}-character descriptions, over ${(budget / 1048576).toFixed(0)} MB; trying shorter.`);
      }
      console.log(`Wrote ${r.listings} listings across ${r.states} states: ${r.files} files, ${(r.bytes / 1048576).toFixed(1)} MB${cap ? ` (descriptions up to ${cap} characters)` : ' (descriptions dropped to fit)'} to ${out}/`);
      if (r.bytes > budget) console.error('Still over the size budget: a Vercel Hobby CLI upload is capped at 100 MB.');
      break;
    }
    case 'export': {
      const rows = await query(db, filters());
      const fmt = o.format === 'json' ? 'json' : 'csv';
      const out = o.out ?? `output/listings.${fmt}`;
      mkdirSync(join(out, '..'), { recursive: true });
      writeFileSync(out, fmt === 'json' ? toJson(rows) : toCsv(rows));
      console.log(`Exported ${rows.length} listings to ${out}`);
      break;
    }
    default: console.log(HELP);
  }
}

main().catch((e) => { console.error(`Error: ${e.message}`); process.exit(1); });
