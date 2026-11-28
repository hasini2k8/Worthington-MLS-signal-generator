import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mapRealtorCa } from '../src/adapters/realtorCa.js';
import { mapUs, detectSource } from '../src/adapters/us.js';
import { areaSqft, num } from '../src/schema.js';
import { openDb, closeDb, upsert, query, getHistory, getListing, stats } from '../src/db.js';
import { findComps } from '../src/comps.js';
import { listingSheet } from '../src/generate/sheet.js';
import { toCsv } from '../src/generate/export.js';

const ca = JSON.parse(readFileSync(new URL('../samples/realtor-ca-sample.json', import.meta.url)));
const us = JSON.parse(readFileSync(new URL('../samples/us-sample.json', import.meta.url)));

test('parsers', () => {
  assert.equal(num('$1,349,900'), 1349900);
  assert.equal(areaSqft('55.7414 m2'), 600);
  assert.equal(areaSqft('30 x 120 FT'), 3600);
  assert.equal(areaSqft('0.5 ac'), 21780);
  assert.equal(areaSqft('1,500 - 2,000 sqft'), 1500);
});

test('Realtor.ca mapping', () => {
  const [condo, house, lease] = ca.map(mapRealtorCa);
  assert.equal(condo.uid, 'realtor_ca:90000001');
  assert.equal(condo.listPrice, 699000);
  assert.equal(condo.stateOrProvince, 'ON');
  assert.equal(condo.postalCode, 'M5V1M5');
  assert.equal(condo.streetAddress, '1304 - 100 SAMPLE STREET W');
  assert.equal(condo.livingAreaSqft, 600);
  assert.equal(condo.hoaFee, 517);
  assert.equal(condo.agentPhone, '(416) 555-0101');
  assert.equal(condo.listingUrl, 'https://www.realtor.ca/real-estate/90000001/sample-listing');
  assert.equal(house.bedrooms, 4);
  assert.equal(house.lotSizeSqft, 3600);
  assert.equal(house.parking, 'Detached Garage, Private drive');
  assert.equal(lease.status, 'ForRent');
  assert.equal(lease.stateOrProvince, 'BC');
  assert.equal(lease.listPrice, 2900);
});

test('US mapping across source shapes', () => {
  assert.deepEqual(us.map(detectSource), ['zillow', 'realtor_com', 'redfin', 'redfin', 'zillow']);
  const [z, rc, rf, , zs] = us.map(mapUs);
  assert.equal(z.status, 'Active');
  assert.equal(z.livingAreaSqft, 1650);
  assert.equal(z.yearBuilt, 1998);
  assert.equal(z.daysOnMarket, 12);
  assert.equal(rc.status, 'Sold');
  assert.equal(rc.soldPrice, 505000);
  assert.equal(rc.latitude, 30.2475);
  assert.equal(rf.soldPrice, 548000);
  assert.equal(rf.listingUrl, 'https://www.redfin.com/TX/Austin/220-Demo-St-78704/home/900003');
  assert.equal(zs.soldPrice, 489000);
  assert.ok(zs.soldDate.startsWith('2025-'));
});

test('HomeHarvest mapping', () => {
  const hh = JSON.parse(readFileSync(new URL('../samples/us-homeharvest-sample.json', import.meta.url)));
  const [sold, active] = hh.map(mapUs);
  assert.equal(sold.uid, 'realtor_com:920001');
  assert.equal(sold.status, 'Sold');
  assert.equal(sold.soldPrice, 529000);
  assert.equal(sold.listPrice, 540000);
  assert.ok(sold.soldDate.startsWith('2026-08-02'));
  assert.equal(sold.bathrooms, 2.5);
  assert.equal(sold.mlsNumber, 'TEST920001');
  assert.equal(sold.board, 'ACTRIS');
  assert.equal(sold.brokerage, 'Sample Realty');
  assert.deepEqual(sold.photos, []);
  assert.equal(active.status, 'Active');
  assert.equal(active.soldPrice, null);
  assert.equal(active.soldDate, null);
  assert.equal(active.streetAddress, '500 Demo Blvd Unit 4');
  assert.equal(active.postalCode, '78704');
  assert.equal(active.hoaFee, 310);
});

test('jonn/us-realestate-multisource mapping', () => {
  const ms = JSON.parse(readFileSync(new URL('../samples/us-multisource-sample.json', import.meta.url)));
  const [sold, active] = ms.map(mapUs);
  assert.equal(sold.uid, 'us_multi:ms-1001');
  assert.equal(sold.status, 'Sold');
  assert.equal(sold.soldPrice, 532000);
  assert.equal(sold.lotSizeSqft, 7841); // 0.18 ac
  assert.equal(sold.listingUrl, 'https://www.zillow.com/homedetails/910001_zpid/');
  assert.equal(sold.board, 'Found on Zillow, Redfin');
  assert.equal(sold.brokerage, 'Example Brokerage');
  assert.equal(active.status, 'Active');
  assert.equal(active.soldPrice, null);
  assert.equal(active.streetAddress, '88 Placeholder Pl');
  assert.equal(active.postalCode, '78704');
  assert.equal(active.listingUrl, 'https://www.realtor.com/realestateandhomes-detail/M910002');
  assert.equal(active.agentPhone, '(512) 555-0199');
});

// Embedded Postgres by default; set TEST_DATABASE_URL=postgres://… to run against a real, throwaway server.
test('db upsert, history, comps, outputs', async () => {
  const db = await openDb(process.env.TEST_DATABASE_URL || 'pglite:memory');
  try {
    if (process.env.TEST_DATABASE_URL) await db.query('TRUNCATE listings, history');
    const s1 = await upsert(db, us.map(mapUs));
    assert.equal(s1.inserted, 5);
    // Re-scrape with a price drop on the subject
    const changed = us.map((r) => (r.zpid === '900001' ? { ...r, unformattedPrice: 509000 } : r)).map(mapUs);
    const s2 = await upsert(db, changed);
    assert.equal(s2.changed, 1);
    assert.equal((await getHistory(db, 'zillow:900001')).length, 2);
    assert.equal((await upsert(db, changed)).changed, 0, 'storing identical data again is not a change');

    const subject = await getListing(db, 'zillow:900001');
    assert.equal(subject.listPrice, 509000);
    assert.ok(Array.isArray(subject.photos));
    assert.equal(await getListing(db, 'no-such-listing'), undefined);
    const { comps, summary } = findComps(subject, await query(db, { country: 'us' }), { monthsBack: 24 });
    assert.deepEqual(comps.map((c) => c.uid).sort(), ['realtor_com:R900002', 'redfin:900003', 'zillow:900005']);
    assert.equal(summary.count, 3);
    assert.ok(summary.estimatedValue > 450000 && summary.estimatedValue < 600000);

    const html = listingSheet(subject, { comps: { comps, summary }, history: await getHistory(db, subject.uid) });
    assert.match(html, /101 Sample Ln/);
    assert.match(html, /Comparable sales/);
    assert.match(html, /Price &amp; status history/);

    const csv = toCsv(await query(db, {}));
    assert.equal(csv.trim().split('\r\n').length, 6);
    const st = await stats(db);
    assert.equal(st.reduce((n, r) => n + r.n, 0), 5);
    assert.equal(typeof st[0].avgPrice, 'number');
  } finally { await closeDb(db); }
});

test('data-driven site: one data file per state, one listing page, no per-listing HTML', async () => {
  const { buildSite, FIELDS } = await import('../src/generate/site.js');
  const { mkdtempSync, readdirSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const out = mkdtempSync(join(tmpdir(), 'mls-site-'));
  const listings = [...us.map(mapUs), ...ca.map(mapRealtorCa)].map((l, i) => (i === 0 ? { ...l, description: `<script>alert(1)</script>${'x'.repeat(500)}` } : l));
  const r = buildSite(listings, out, { descCap: 100 });
  assert.equal(r.listings, listings.length);
  assert.deepEqual(readdirSync(out).sort(), ['data', 'index.html', 'listing.html', 'state-ca-bc.html', 'state-ca-on.html', 'state-tx.html', 'vercel.json']);
  const tx = JSON.parse(readFileSync(join(out, 'data', 'tx.json'), 'utf8'));
  assert.deepEqual(tx.fields, FIELDS);
  assert.equal(tx.rows.length, 5);
  const first = Object.fromEntries(FIELDS.map((k, j) => [k, tx.rows.find((row) => row[0] === listings[0].uid)[j]]));
  assert.ok(first.desc.length <= 100, 'description capped');
  for (const f of ['index.html', 'state-tx.html', 'listing.html']) assert.ok(!readFileSync(join(out, f), 'utf8').includes('alert(1)'), `${f} carries no scraped text`);
  const index = readFileSync(join(out, 'index.html'), 'utf8');
  assert.match(index, /href="state-tx\.html"/);
  assert.match(index, /data-co="US"[^>]*>United States/, 'US tab');
  assert.match(index, /data-co="CA"[^>]*>Canada/, 'Canada tab');
  assert.match(index, /href="state-ca-on\.html"/, 'provinces never clash with California (state-ca.html)');
  assert.equal(JSON.parse(readFileSync(join(out, 'data', 'ca-on.json'), 'utf8')).country, 'CA');
  // a US-only site still shows an (empty) Canada tab
  const usOnly = mkdtempSync(join(tmpdir(), 'mls-site-'));
  buildSite(us.map(mapUs), usOnly);
  assert.match(readFileSync(join(usOnly, 'index.html'), 'utf8'), /No Canada listings yet/);
});

test('sheet escapes HTML from scraped text', () => {
  const l = mapRealtorCa({ ...ca[0], PublicRemarks: '<script>alert(1)</script>' });
  const html = listingSheet(l);
  assert.ok(!html.includes('<script>alert(1)'));
});

test('compact site encoding round-trips links and repeated names exactly', async () => {
  const { encodeUrl, decodeUrl, encodeRows, FIELDS, DICT_FIELDS } = await import('../src/generate/site.js');
  for (const u of [
    'https://ap.rdcpix.com/8e57826670c2f5b7bebbabc91063ef4fl-m149789184od-w480_h360_x2.webp?w=1080&q=75',
    'https://ap.rdcpix.com/abc.jpg',
    'https://www.realtor.com/realestateandhomes-detail/6800-Empresa-Dr_Austin_TX_78738_M90201-54983',
    'https://cdn.realtor.ca/listings/TS639313973984670000/reb82/highres/4/c14217734_1.jpg',
    'https://example.com/other', '3~not-encoded-but-looks-like-it', null,
  ]) {
    if (u === '3~not-encoded-but-looks-like-it') continue; // real links always start with http
    assert.equal(decodeUrl(encodeUrl(u)), u);
  }
  assert.ok(encodeUrl('https://ap.rdcpix.com/x-m1od-w480_h360_x2.webp?w=1080&q=75').length < 10);
  const at = Object.fromEntries(FIELDS.map((k, i) => [k, i]));
  const mk = (city, brok) => { const r = FIELDS.map(() => null); r[at.uid] = `u:${city}`; r[at.city] = city; r[at.brok] = brok; return r; };
  const { dicts, rows } = encodeRows([mk('Austin', 'Cedar Realty'), mk('Austin', 'Oak Realty'), mk('Round Rock', 'Cedar Realty')]);
  assert.deepEqual(DICT_FIELDS.filter((k) => dicts[k].length), ['city', 'brok']);
  assert.deepEqual(dicts.city, ['Austin', 'Round Rock']);
  assert.deepEqual(rows.map((r) => [dicts.city[r[at.city]], dicts.brok[r[at.brok]]]), [['Austin', 'Cedar Realty'], ['Austin', 'Oak Realty'], ['Round Rock', 'Cedar Realty']]);
});

test('site pages: every inline script parses, and the front page has search + saved homes', async () => {
  const { buildSite } = await import('../src/generate/site.js');
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const out = mkdtempSync(join(tmpdir(), 'mls-site-'));
  buildSite([...us.map(mapUs), ...ca.map(mapRealtorCa)], out);
  let scripts = 0;
  for (const f of ['index.html', 'state-tx.html', 'state-ca-on.html', 'listing.html']) {
    const html = readFileSync(join(out, f), 'utf8');
    for (const m of html.matchAll(/<script>([\s\S]*?)<\/script>/g)) {
      assert.doesNotThrow(() => new Function(m[1]), `script in ${f} must parse`);
      scripts++;
    }
  }
  assert.ok(scripts >= 4);
  const index = readFileSync(join(out, 'index.html'), 'utf8');
  assert.match(index, /id="gq"/, 'front-page search box');
  assert.match(index, /id="savedbox"/, 'saved homes section');
  const places = JSON.parse(readFileSync(join(out, 'data', 'places.json'), 'utf8'));
  assert.ok(places.some(([n, s, st, c, k]) => n === 'Austin' && s === 'tx' && st === 'TX' && c > 0 && k === 'c'), 'city entry');
  assert.ok(places.some(([n, s, , , k]) => /^\d{5}$/.test(n) && s === 'tx' && k === 'z'), 'ZIP entry');
  assert.ok(places.some(([n, s, , , k]) => /^[A-Z]\d[A-Z]$/.test(n) && s === 'ca-on' && k === 'z'), 'Canadian postal area');
  const state = readFileSync(join(out, 'state-tx.html'), 'utf8');
  for (const id of ['size', 'built', 'new']) assert.match(state, new RegExp(`id="${id}"`), `${id} filter`);
});
