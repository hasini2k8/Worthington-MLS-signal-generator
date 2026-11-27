#!/usr/bin/env node
// MLS generator CLI. Run `node src/cli.js help` for usage.
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { spawnSync } from 'node:child_process';
import { mapRealtorCa } from './adapters/realtorCa.js';
import { mapUs } from './adapters/us.js';
import { runActor, runItems } from './apify.js';
import { openDb, closeDb, upsert, query, getListing, getHistory, stats } from './db.js';
import { findComps } from './comps.js';
import { listingSheet, indexPage, fileName, money } from './generate/sheet.js';
import { toCsv, toJson } from './generate/export.js';

if (existsSync('.env')) process.loadEnvFile('.env');

const HELP = `mls-generator

  scrape <job|all>             Run Apify job(s) from config/sources.json and store results
  fetch-run <runId> --source ca|us   Import a finished Apify run's dataset
  import <file.json> --source ca|us  Import a dataset JSON you exported from Apify
  list [filters]               Print listings as a table
  stats                        Counts and average price by country/source/status
  comps <mls#|uid> [--radius 2 --months 12 --limit 10 --active]
  sheets [filters] [--out output/sheets]   Generate HTML listing sheets + index.html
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
    format: { type: 'string', default: 'csv' }, out: { type: 'string' }, config: { type: 'string', default: 'config/sources.json' },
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

async function main() {
  const db = cmd && cmd !== 'help' ? await openDb() : null;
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
      for (const l of listings) writeFileSync(join(out, fileName(l)), listingSheet(l, { comps: await compsFor(db, l), history: await getHistory(db, l.uid) }));
      writeFileSync(join(out, 'index.html'), indexPage(listings));
      // Static-hosting config so the folder can be deployed as-is (npm run deploy:preview).
      writeFileSync(join(out, 'vercel.json'), JSON.stringify({
        cleanUrls: true,
        headers: [{ source: '/(.*)', headers: [{ key: 'X-Robots-Tag', value: 'noindex' }] }],
      }, null, 2));
      console.log(`Wrote ${listings.length} sheets + index.html to ${out}/`);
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
