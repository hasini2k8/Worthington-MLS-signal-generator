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

test('sheet escapes HTML from scraped text', () => {
  const l = mapRealtorCa({ ...ca[0], PublicRemarks: '<script>alert(1)</script>' });
  const html = listingSheet(l);
  assert.ok(!html.includes('<script>alert(1)'));
});
