#!/usr/bin/env node
// Small live check of the realtor_ca adapter: one neighbourhood read, raw + mapped output saved,
// field coverage printed. Costs roughly maxListings x $0.0008 of Apify credit.
//   node scripts/probe-realtor-ca.js [lat] [lng] [radiusMeters] [maxListings]
import { writeFileSync, mkdirSync } from 'node:fs';
import { runActor } from '../src/apify.js';
import { createRealtorCaAdapter } from '../src/signal/adapters/realtorCaApify.js';
import { distanceMeters } from '../src/signal/geo.js';

try { process.loadEnvFile('.env'); } catch { /* optional */ }
const [lat = 43.2557, lng = -79.8711, radius = 1000, max = 50] = process.argv.slice(2).map(Number);

let raw = [];
const adapter = createRealtorCaAdapter({
  maxListings: max,
  maxSplits: 0, // a probe is one capped run, never tiled
  runActor: async (id, input, opts) => { raw = await runActor(id, input, { ...opts, log: (s) => console.error(s) }); return raw; },
});
const t0 = Date.now();
const page = await adapter.findListings({ kind: 'neighbourhood', centre: { lat, lng }, radiusMeters: radius }, {});
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
mkdirSync('data/raw', { recursive: true });
writeFileSync(`data/raw/probe-realtor-ca-${stamp}.json`, JSON.stringify(raw, null, 1));
writeFileSync(`data/raw/probe-snapshots-${stamp}.json`, JSON.stringify(page.listings, null, 1));

const L = page.listings;
const inCircle = L.filter((l) => l.coordinates && distanceMeters({ lat, lng }, l.coordinates) <= radius);
const count = (f) => L.filter((l) => { const v = f.split('.').reduce((o, k) => o?.[k], l); return v != null && v !== '' && !(Array.isArray(v) && !v.length); }).length;
const tally = (f) => Object.entries(L.reduce((m, l) => { const k = String(f(l)); m[k] = (m[k] ?? 0) + 1; return m; }, {})).sort((a, b) => b[1] - a[1]);
console.log(JSON.stringify({
  seconds: Math.round((Date.now() - t0) / 1000), rawItems: raw.length, mapped: L.length, complete: page.complete, warnings: page.warnings,
  inCircle: inCircle.length, leases: L.filter((l) => l.transactionType === 'lease').length,
  rawKeys: Object.keys(raw[0] ?? {}),
  coverage: Object.fromEntries(['mlsNumber', 'board', 'address.houseNumber', 'address.streetName', 'address.city', 'address.province', 'address.postalCode', 'address.addressLine2', 'coordinates',
    'listPrice', 'propertyType', 'floorAreaSqft', 'bedrooms', 'bathrooms', 'halfBathCount', 'parkingSpaces', 'lotSqft', 'taxesAnnual', 'listedAt', 'updatedAt', 'description', 'photoCount', 'listingAgent.name', 'listingAgent.brokerageName']
    .map((f) => [f, `${count(f)}/${L.length}`])),
  status: tally((l) => `${l.listingStatus} <- ${l.listingStatusRaw}`),
  transaction: tally((l) => l.transactionType),
  propertyType: tally((l) => `${l.propertyType} <- ${l.propertyTypeRaw}`),
  boards: tally((l) => l.board),
}, null, 1));
console.log('sample:', JSON.stringify({ ...L[0], description: L[0]?.description?.slice(0, 80), photoUrls: L[0]?.photoUrls?.slice(0, 1) }, null, 1));
