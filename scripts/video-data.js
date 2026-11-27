#!/usr/bin/env node
// Builds output/video/data.json for the explainer video from a cached live neighbourhood read.
//   node scripts/video-data.js <snapshotDir> [lat] [lng] [radiusMeters]
import { readFileSync, readdirSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { mergeCrossListings } from '../src/signal/crosslist.js';
import { distanceMeters } from '../src/signal/geo.js';

const [snapDir, lat = 43.2557, lng = -79.8711, radius = 500] = process.argv.slice(2).map((v, i) => (i ? Number(v) : v));
const cacheDir = join(snapDir, 'cache');
const pages = readdirSync(cacheDir).map((f) => JSON.parse(readFileSync(join(cacheDir, f), 'utf8')).page);
const page = pages.sort((a, b) => b.listings.length - a.listings.length)[0];
const centre = { lat, lng };

const sale = page.listings.filter((l) => l.transactionType !== 'lease' && l.coordinates);
const inside = sale.filter((l) => distanceMeters(centre, l.coordinates) <= radius);
const merged = mergeCrossListings(inside, { listings: {} });
const groupOf = new Map();
merged.forEach((m, i) => { groupOf.set(m.listingKey, i); for (const c of m.alsoListedAs ?? []) groupOf.set(c.listingKey, i); });

const short = (b) => (/toronto/i.test(b) ? 'TRREB' : /cornerstone/i.test(b) ? 'Cornerstone' : /niagara/i.test(b) ? 'Niagara' : 'Other');
const line = (a) => [a.addressLine2 && `${a.addressLine2} -`, a.houseNumber, a.streetName].filter(Boolean).join(' ');
const out = {
  centre, radius, retrievedAt: page.retrievedAt,
  read: sale.length, inside: inside.length, homes: merged.length,
  listings: sale.map((l) => ({
    lat: l.coordinates.lat, lng: l.coordinates.lng, board: short(l.board), price: l.listPrice,
    inside: groupOf.has(l.listingKey), group: groupOf.get(l.listingKey) ?? null,
  })),
  examples: merged.filter((m) => m.alsoListedAs?.length).slice(0, 4).map((m) => ({
    address: line(m.address), price: m.listPrice,
    boards: [{ board: short(m.board), mls: m.mlsNumber }, ...m.alsoListedAs.map((c) => ({ board: short(c.board), mls: c.mlsNumber }))],
  })),
};
mkdirSync('output/video', { recursive: true });
writeFileSync('output/video/data.json', JSON.stringify(out));
console.log({ read: out.read, inside: out.inside, homes: out.homes, examples: out.examples });
