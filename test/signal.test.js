// Acceptance tests for the MLS scraper signal generator, run against a stub POST /signals.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/signal/store.js';
import { Engine } from '../src/signal/engine.js';
import { createSubmitter, retryAfterMs } from '../src/signal/submit.js';
import { createHttpServer } from '../src/signal/server.js';
import { createFixtureAdapter } from '../src/signal/adapters/fixture.js';
import { toSnapshot, createRealtorCaAdapter, parseRealtorAddress, lotSqft } from '../src/signal/adapters/realtorCaApify.js';
import { addressKey } from '../src/signal/subject.js';
import { makeSourceId } from '../src/signal/diff.js';
import { loadConfig } from '../src/signal/config.js';
import { createSignalsStub } from '../scripts/stub-signals.js';

const SECRET = 'assign-secret';
const T0 = Date.parse('2026-11-25T20:00:00Z');
const DAY = 86400e3;
const HAMILTON = { lat: 43.2557, lng: -79.8711 };

const listen = (s) => new Promise((r) => s.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${s.address().port}`)));

/** A sale listing near HAMILTON. */
function L(over = {}) {
  const { address: a, ...rest } = over;
  const mls = rest.mlsNumber ?? 'X1';
  const address = { houseNumber: '123', streetName: 'Main St W', city: 'Hamilton', province: 'ON', country: 'CA', ...a };
  return {
    propertyKey: addressKey(address), listingKey: `TREB:${mls}`, mlsNumber: mls, board: 'TREB', address,
    coordinates: { ...HAMILTON }, listingStatus: 'active', listingStatusRaw: 'For sale', transactionType: 'sale',
    listPrice: 799000, propertyType: 'single_detached', floorAreaSqft: 1500, bedrooms: 3, bathrooms: 2,
    description: 'Bright home', photoCount: 10, photoUrls: ['https://example.test/1.jpg'],
    listingAgent: { name: 'Pat Agent', brokerageName: 'Cedar & Co Realty' },
    ...rest,
  };
}

/** Moves a point north by metres. */
const north = (p, m) => ({ lat: p.lat + m / 111320, lng: p.lng });

async function setup({ listings = [], cacheTtlMs = 0, baselineCapBytes, mergeCrossListings = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'mlsgen-'));
  const clock = { t: T0 };
  const stub = createSignalsStub();
  const apiBaseUrl = await listen(stub);
  const adapter = createFixtureAdapter({ id: 'fixture', listings, now: () => clock.t });
  const store = new Store({ watchFile: join(dir, 'watches.json'), snapshotDir: join(dir, 'snaps'), cacheTtlMs });
  const engine = new Engine({
    store, adapters: new Map([['fixture', adapter]]), defaultAdapterId: 'fixture',
    submit: createSubmitter({ apiBaseUrl, retryDelaysMs: [], minIntervalMs: 0 }),
    now: () => clock.t, random: () => 0, mergeCrossListings, ...(baselineCapBytes && { baselineCapBytes }),
  });
  const server = createHttpServer({ engine, assignSecret: SECRET });
  const base = await listen(server);
  const call = async (path, body, { secret = SECRET, raw } = {}) => {
    const res = await fetch(`${base}${path}`, {
      method: 'POST', headers: { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' },
      body: raw ?? JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  };
  const run = async (contractId) => {
    const r = engine.startScrape(contractId);
    assert.equal(r.state, 'started', `scrape for ${contractId} did not start (${r.state})`);
    return r.promise;
  };
  const signals = () => stub.received.map((s) => ({ ...s.envelope, request: s.request, credential: s.credential }));
  const close = () => { server.close(); stub.close(); };
  return { dir, clock, stub, adapter, store, engine, call, run, signals, close, base };
}

const addressHire = (over = {}) => ({
  contractId: 'c-addr', userId: 'user-1', credential: 'cred-addr',
  subject: { kind: 'property_address', provider: 'mls', address: { houseNumber: '123', streetName: 'Main St W', city: 'Hamilton', province: 'ON' } },
  binding: { propertyId: 'prop-1' },
  ...over,
});
const nbHire = (over = {}) => ({
  contractId: 'c-nb', userId: 'user-1', credential: 'cred-nb',
  subject: { kind: 'neighbourhood', provider: 'mls', centre: HAMILTON, radiusMeters: 3000 },
  ...over,
});

// ---------------------------------------------------------------- assign / revoke

test('assign validation', async () => {
  const g = await setup();
  const a = (b) => g.engine.assign(b);
  try {
    assert.deepEqual(await a(addressHire()), { contractId: 'c-addr', status: 'accepted' });
    // second assign does not replace stored credential / expiresAt
    assert.equal((await a(addressHire({ credential: 'other', expiresAt: '2030-01-01T00:00:00Z' }))).status, 'accepted');
    assert.equal(g.store.get('c-addr').credential, 'cred-addr');
    assert.equal(g.store.get('c-addr').expiresAt, null);

    assert.equal((await a(nbHire())).status, 'accepted');
    for (const r of [3001, 0, 2.5]) {
      const res = await a(nbHire({ contractId: `nb-${r}`, subject: { ...nbHire().subject, radiusMeters: r } }));
      assert.equal(res.status, 'rejected', `radius ${r}`);
    }
    const raw = await g.call('/assign', null, { raw: JSON.stringify(nbHire({ contractId: 'nb-float' })).replace('"radiusMeters":3000', '"radiusMeters":3.0') });
    assert.equal(raw.body.status, 'rejected', '3.0 written as a float is rejected');

    const fa = (floorArea, id) => a(nbHire({ contractId: id, userId: id, subject: { ...nbHire().subject, filters: { floorArea } } }));
    assert.match((await fa({ min: 2000, max: 1000 }, 'fa1')).reason, /min must be <= max/);
    assert.equal((await fa({ min: 1000 }, 'fa2')).status, 'accepted');
    assert.deepEqual(g.store.get('fa2').subject.filters.floorArea, { min: 1000, unit: 'sqft' });
    assert.equal((await fa({ max: 200, unit: 'sqm' }, 'fa3')).status, 'accepted');
    assert.equal(g.store.get('fa3').subject.filters.floorArea.unit, 'sqm');
    assert.equal((await fa({}, 'fa4')).status, 'rejected');

    const bad = await a(nbHire({ contractId: 'k1', userId: 'k1', subject: { ...nbHire().subject, filters: { bedrooms: 3, colour: 'red' } } }));
    assert.match(bad.reason, /unknown filter keys: bedrooms, colour/);
    await a(nbHire({ contractId: 'k2', userId: 'k2', subject: { ...nbHire().subject, filters: { propertyTypes: ['Detached', 'semi', 'detached'] } } }));
    assert.deepEqual(g.store.get('k2').subject.filters.propertyTypes, ['single_detached', 'semi_detached']);
    assert.match((await a(nbHire({ contractId: 'k3', userId: 'k3', subject: { ...nbHire().subject, filters: { propertyTypes: ['castle'] } } }))).reason, /unknown property type/);

    const noCity = addressHire({ contractId: 'nc', userId: 'nc', subject: { kind: 'property_address', provider: 'mls', address: { houseNumber: '1', streetName: 'King St' } } });
    assert.equal((await a(noCity)).reason, 'address is incomplete; house number, street name, and city are required');
    const fromLine = addressHire({ contractId: 'ln', userId: 'ln', subject: { kind: 'property_address', provider: 'mls', address: { line: '1304 - 629 King St W, Toronto, on m5v1m5' } } });
    assert.equal((await a(fromLine)).status, 'accepted');
    assert.deepEqual(g.store.get('ln').subject.address, { houseNumber: '629', streetName: 'King St W', addressLine2: '1304', city: 'Toronto', province: 'ON', postalCode: 'M5V 1M5', country: 'CA', line: '1304 - 629 King St W, Toronto, on m5v1m5' });

    assert.equal((await a(nbHire({ contractId: 'b1', userId: 'b1', binding: { propertyId: 'p' } }))).reason, 'neighbourhood watches cannot bind to a propertyId');
    for (const expiresAt of ['2020-01-01T00:00:00Z', '2027-05-25T00:00:00', 'soon']) {
      assert.equal((await a(addressHire({ contractId: `e-${expiresAt}`, userId: expiresAt, expiresAt }))).reason, 'expiresAt must be a future ISO-8601 timestamp with a timezone');
    }
    assert.equal((await a(addressHire({ contractId: 'p1', userId: 'p1', subject: { ...addressHire().subject, provider: 'crea_ddf' } }))).reason, 'unknown provider');
    assert.equal((await a(addressHire({ contractId: 'i1', userId: 'i1', interest: ['price_change', 'sparkles'] }))).reason, 'unknown interest: sparkles');
    assert.equal((await a(addressHire({ contractId: 'cr', userId: 'cr', credential: '' }))).reason, 'credential is required');
    assert.equal((await a({ contractId: 'x', subject: {} })).reason, 'invalid assign body');

    // same user + same canonical key, different contractId -> rejected; another user is fine
    assert.equal((await a(addressHire({ contractId: 'dup' }))).reason, 'equivalent subject already watched');
    assert.equal((await a(addressHire({ contractId: 'other-user', userId: 'user-2' }))).status, 'accepted');

    const nope = await g.call('/assign', addressHire(), { secret: 'wrong' });
    assert.equal(nope.status, 401);
    assert.deepEqual(nope.body, { error: 'Unauthorized' });
  } finally { g.close(); }
});

test('revoke is idempotent and later submits are refused', async () => {
  const g = await setup();
  try {
    assert.deepEqual((await g.call('/revoke', { contractId: 'never-watched' })).body, { contractId: 'never-watched', status: 'revoked' });
    assert.equal((await g.call('/revoke', {})).status, 400);
    await g.engine.assign(addressHire());
    assert.equal((await g.call('/revoke', { contractId: 'c-addr' })).body.status, 'revoked');
    const w = g.store.get('c-addr');
    assert.deepEqual([w.status, w.credential, w.nextDueAt], ['revoked', '', null], 'credential and due time dropped');
    assert.equal((await g.call('/revoke', { contractId: 'c-addr' })).body.status, 'revoked', 'repeat revoke is safe');
    // Spec tables: a revoked contract is "not active" / "cannot be paused|resumed" (400), not "not watched" (404).
    assert.deepEqual(await g.call('/scrape', { contractId: 'c-addr' }), { status: 400, body: { error: 'Contract is not active' } });
    assert.deepEqual(await g.call('/messages', { contractId: 'c-addr', listingId: 'TREB:X1' }), { status: 400, body: { error: 'Contract is not active' } });
    assert.deepEqual(await g.call('/pause', { contractId: 'c-addr' }), { status: 400, body: { error: 'Contract cannot be paused' } });
    assert.deepEqual(await g.call('/resume', { contractId: 'c-addr' }), { status: 400, body: { error: 'Contract cannot be resumed' } });
    assert.deepEqual(await g.call('/scrape', { contractId: 'never-watched' }), { status: 404, body: { error: 'Contract is not watched' } });
    assert.deepEqual(await g.call('/pause', { contractId: 'never-watched' }), { status: 404, body: { error: 'Contract is not watched' } });
  } finally { g.close(); }
});

test('re-hire of a revoked, expired or rejected row is a fresh watch with a new first run', async () => {
  const g = await setup({ listings: [L()] });
  try {
    // rejected, then the same row assigned again with a valid body
    assert.equal((await g.engine.assign(addressHire({ subject: { kind: 'property_address', provider: 'mls', address: { houseNumber: '1' } } }))).status, 'rejected');
    assert.deepEqual(await g.call('/pause', { contractId: 'c-addr' }), { status: 400, body: { error: 'Contract cannot be paused' } }, 'never accepted');
    assert.deepEqual(await g.engine.assign(addressHire()), { contractId: 'c-addr', status: 'accepted' });
    assert.equal(g.store.get('c-addr').status, 'active');
    await g.run('c-addr');
    assert.deepEqual(g.signals().map((s) => s.eventType), ['property_baseline']);

    // revoked row reused: new credential, baseline again
    g.engine.revoke('c-addr');
    assert.equal((await g.engine.assign(addressHire({ credential: 'cred-2' }))).status, 'accepted');
    assert.deepEqual([g.store.get('c-addr').status, g.store.get('c-addr').credential, g.store.get('c-addr').firstRunCompleted], ['active', 'cred-2', false]);
    await g.run('c-addr');
    assert.deepEqual(g.signals().map((s) => [s.eventType, s.credential]).at(-1), ['property_baseline', 'cred-2']);

    // expired (generator noticed before Worthington revoked); revoke keeps it expired; re-hire works
    g.engine.revoke('c-addr');
    await g.engine.assign(addressHire({ credential: 'cred-3', expiresAt: new Date(g.clock.t + DAY).toISOString() }));
    g.clock.t += 2 * DAY;
    assert.equal(g.engine.startScrape('c-addr').state, 'inactive');
    assert.equal(g.engine.revoke('c-addr').status, 'revoked');
    assert.equal(g.store.get('c-addr').status, 'expired', 'an already expired contract stays expired on revoke');
    assert.equal((await g.engine.assign(addressHire({ credential: 'cred-4' }))).status, 'accepted');
    await g.run('c-addr');
    assert.deepEqual(g.signals().map((s) => [s.eventType, s.credential]).at(-1), ['property_baseline', 'cred-4']);

    // a live watch is still never replaced by a second assign
    assert.equal((await g.engine.assign(addressHire({ credential: 'cred-5' }))).status, 'accepted');
    assert.equal(g.store.get('c-addr').credential, 'cred-4');
    assert.deepEqual(Object.keys(g.engine.snapshotMetrics().watches), ['property_address:active']);
  } finally { g.close(); }
});

test('sourceId stays within 512 characters and keeps its changeKey for very long addresses', () => {
  const longKey = `property_address|CA|ON|${'c'.repeat(100)}|${'s'.repeat(200)}|${'9'.repeat(32)}|${'u'.repeat(200)}`;
  const a = makeSourceId({ provider: 'mls', propertyKey: longKey, eventType: 'price_change', key: 'aaaaaaaaaaaaaaaa' });
  const b = makeSourceId({ provider: 'mls', propertyKey: longKey, eventType: 'price_change', key: 'bbbbbbbbbbbbbbbb' });
  assert.ok(a.length <= 512 && b.length <= 512);
  assert.notEqual(a, b);
  assert.ok(a.endsWith(':price_change:aaaaaaaaaaaaaaaa'));
  const other = makeSourceId({ provider: 'mls', propertyKey: `${longKey}x`, eventType: 'price_change', key: 'aaaaaaaaaaaaaaaa' });
  assert.notEqual(a, other, 'different long keys stay distinct');
  assert.equal(makeSourceId({ provider: 'mls', board: 'TREB', mlsNumber: 'X1', eventType: 'listing_new', key: 'k' }), 'mls:TREB:X1:listing_new:k');
});

// ---------------------------------------------------------------- pause / resume / expiry

test('pause, resume and expiry', async () => {
  const g = await setup({ listings: [L()] });
  try {
    await g.engine.assign(addressHire({ expiresAt: new Date(T0 + 30 * DAY).toISOString() }));
    assert.deepEqual((await g.call('/pause', { contractId: 'c-addr' })).body, { contractId: 'c-addr', status: 'paused' });
    assert.deepEqual((await g.call('/pause', { contractId: 'c-addr' })).body, { contractId: 'c-addr', status: 'paused' });
    assert.deepEqual((await g.call('/scrape', { contractId: 'c-addr' })).body, { error: 'Contract is not active' });
    assert.deepEqual((await g.call('/messages', { contractId: 'c-addr', listingId: 'TREB:X1' })).body, { error: 'Contract is not active' });
    assert.equal(g.engine.startScrape('c-addr').state, 'inactive');
    assert.equal(g.store.get('c-addr').credential, 'cred-addr');

    assert.deepEqual((await g.call('/resume', { contractId: 'c-addr' })).body, { contractId: 'c-addr', status: 'active' });
    await g.run('c-addr');
    assert.equal(g.signals().length, 1, 'baseline sent once');
    await g.call('/pause', { contractId: 'c-addr' });
    await g.call('/resume', { contractId: 'c-addr' });
    assert.ok(Date.parse(g.store.get('c-addr').nextDueAt) <= g.clock.t + 120e3, 'scrape due promptly after resume');
    await g.run('c-addr');
    assert.equal(g.signals().length, 1, 'resume does not resend the baseline');

    g.clock.t += 31 * DAY;
    assert.equal(g.engine.startScrape('c-addr').state, 'inactive', 'no scrape past expiresAt');
    assert.equal((await g.call('/resume', { contractId: 'c-addr' })).status, 400);
    assert.deepEqual((await g.call('/pause', { contractId: 'c-addr' })).body, { error: 'Contract cannot be paused' });
    assert.equal((await g.call('/pause', { contractId: 'ghost' })).status, 404);
    assert.equal((await g.call('/pause', {})).status, 400);
    assert.equal((await g.call('/pause', { contractId: 'c-addr' }, { secret: 'x' })).status, 401);
  } finally { g.close(); }
});

// ---------------------------------------------------------------- address watch

test('address watch: baseline, no-op, price change, low priority, retries', async () => {
  const lease = L({ mlsNumber: 'L9', transactionType: 'lease', listPrice: 2900 });
  const g = await setup({ listings: [L(), lease] });
  try {
    await g.engine.assign(addressHire());
    await g.run('c-addr');
    let s = g.signals();
    assert.equal(s.length, 1);
    assert.equal(s[0].eventType, 'property_baseline');
    assert.equal(s[0].relatedListings.length, 1, 'lease omitted');
    assert.equal(s[0].previous, null);
    assert.equal(s[0].request.signalType, 'listing');
    assert.equal(s[0].request.sourceType, 'mls');
    assert.equal(s[0].request.content.propertyId, 'prop-1');
    assert.equal(s[0].request.content.contactId, null);
    assert.equal(s[0].request.content.address, '123 Main St W, Hamilton, ON, CA');
    assert.equal(s[0].request.sender, 'Cedar & Co Realty');
    assert.equal(s[0].credential, 'cred-addr');
    assert.ok(!('userId' in s[0].request));
    assert.equal(s[0].contract.contractId, 'c-addr');
    assert.deepEqual(s[0].contract.binding, { propertyId: 'prop-1' });
    assert.equal(s[0].tier, 'third_party');
    assert.ok(g.store.get('c-addr').firstRunCompleted);
    assert.ok(Date.parse(g.store.get('c-addr').nextDueAt) >= T0 + 7 * DAY, 'next run 7 days out');

    g.clock.t += 7 * DAY;
    await g.run('c-addr');
    assert.equal(g.signals().length, 1, 'no change, no signal');

    g.adapter.state.listings[0].listPrice = 749000;
    g.clock.t += 7 * DAY;
    await g.run('c-addr');
    s = g.signals();
    assert.equal(s.length, 2);
    assert.equal(s[1].eventType, 'price_change');
    assert.equal(s[1].priority, 'normal');
    assert.deepEqual(s[1].diff, [{ path: 'listPrice', from: 799000, to: 749000 }]);
    assert.equal(s[1].previous.listPrice, 799000);
    assert.equal(s[1].listing.listPrice, 749000);
    assert.match(s[1].request.subject, /price change \$799,000 → \$749,000/);
    assert.match(s[1].request.sourceId, /^mls:TREB:X1:price_change:[0-9a-f]{16}$/);

    // same event retried -> duplicate with the same sourceId
    const again = await fetch(`${g.stub.address ? `http://127.0.0.1:${g.stub.address().port}` : ''}/signals`, {
      method: 'POST', headers: { Authorization: 'Bearer cred-addr', 'Content-Type': 'application/json' }, body: JSON.stringify(s[1].request),
    });
    assert.equal(again.status, 200);
    assert.equal((await again.json()).status, 'duplicate');

    g.adapter.state.listings[0].description = 'Bright home, new roof';
    g.adapter.state.listings[0].photoCount = 12;
    g.clock.t += 7 * DAY;
    await g.run('c-addr');
    s = g.signals();
    assert.equal(s[2].eventType, 'listing_updated');
    assert.equal(s[2].priority, 'low');

    g.adapter.state.listings[0].description = 'Bright home, new roof, finished basement';
    g.adapter.state.listings[0].bedrooms = 4;
    g.clock.t += 7 * DAY;
    await g.run('c-addr');
    s = g.signals();
    assert.equal(s[3].eventType, 'listing_updated');
    assert.equal(s[3].priority, 'normal');

    // status + price in one observation -> one status_change carrying both diffs
    Object.assign(g.adapter.state.listings[0], { listingStatus: 'conditional', listingStatusRaw: 'Sold conditional', listPrice: 739000 });
    g.clock.t += 7 * DAY;
    await g.run('c-addr');
    s = g.signals();
    assert.equal(s.length, 5);
    assert.equal(s[4].eventType, 'status_change');
    assert.deepEqual(s[4].diff.map((d) => d.path).sort(), ['listPrice', 'listingStatus', 'listingStatusRaw']);
  } finally { g.close(); }
});

test('address watch: nothing found, then a listing appears as listing_new', async () => {
  const g = await setup({ listings: [] });
  try {
    await g.engine.assign(addressHire());
    await g.run('c-addr');
    assert.equal(g.signals().length, 0);
    assert.ok(g.store.get('c-addr').firstRunCompleted);
    g.adapter.state.listings.push(L());
    g.clock.t += 7 * DAY;
    await g.run('c-addr');
    assert.equal(g.signals()[0].eventType, 'listing_new');
    assert.equal(g.signals()[0].previous, null);
  } finally { g.close(); }
});

test('address watch: oversized baseline splits into thin baseline + inventory', async () => {
  const units = ['101', '102', '103'].map((u, i) => L({ mlsNumber: `U${i}`, address: { addressLine2: u } }));
  const g = await setup({ listings: units, baselineCapBytes: 2000 });
  try {
    await g.engine.assign(addressHire());
    await g.run('c-addr');
    const s = g.signals();
    assert.deepEqual(s.map((x) => x.eventType), ['property_baseline', 'listing_inventory', 'listing_inventory', 'listing_inventory']);
    assert.deepEqual(s[0].relatedListings, []);
    assert.deepEqual(s[0].listing.listingKeys, ['TREB:U0', 'TREB:U1', 'TREB:U2']);
    assert.ok(s.every((x) => x.ambiguousAddress === true), 'no unit on the hire + 3 units -> ambiguous');
    g.clock.t += 7 * DAY;
    await g.run('c-addr');
    assert.equal(g.signals().length, 4, 'no listing_new for baseline keys');
  } finally { g.close(); }
});

test('address watch: two listings without units do not set ambiguousAddress', async () => {
  const g = await setup({ listings: [L(), L({ mlsNumber: 'X2', listingStatus: 'sold' })] });
  try {
    await g.engine.assign(addressHire());
    await g.run('c-addr');
    assert.equal(g.signals()[0].ambiguousAddress, false);
    assert.equal(g.signals()[0].relatedListings.length, 2);
  } finally { g.close(); }
});

// ---------------------------------------------------------------- neighbourhood watch

test('neighbourhood: opening inventory per listing, shared cache, later changes', async () => {
  const inside = [L({ mlsNumber: 'N1' }), L({ mlsNumber: 'N2', coordinates: north(HAMILTON, 1000), address: { houseNumber: '9' } })];
  const g = await setup({ listings: inside, cacheTtlMs: 3600e3 });
  try {
    await g.engine.assign(nbHire());
    await g.engine.assign(nbHire({ contractId: 'c-nb-2', userId: 'user-2', credential: 'cred-nb-2' }));
    await Promise.all([g.run('c-nb'), g.run('c-nb-2')]);
    const s = g.signals();
    assert.equal(s.length, 4, 'two listings x two contracts');
    assert.ok(s.every((x) => x.eventType === 'listing_inventory'));
    assert.equal(s.filter((x) => x.credential === 'cred-nb-2').length, 2);
    assert.equal(g.adapter.state.calls, 1, 'source read once for both contracts');
    for (const x of s) {
      assert.equal(x.request.content.propertyId, null);
      assert.equal(x.request.content.contactId, null);
      assert.equal(x.request.content.opportunityId, null);
      assert.deepEqual(x.relatedListings, []);
      assert.ok(Buffer.byteLength(x.request.content.body) < 256 * 1024);
    }

    // later: one inside sale, one sale 3.1 km away, one lease inside -> one listing_new
    g.adapter.state.listings.push(
      L({ mlsNumber: 'N3', coordinates: north(HAMILTON, 500), address: { houseNumber: '20' } }),
      L({ mlsNumber: 'FAR', coordinates: north(HAMILTON, 3100), address: { houseNumber: '30' } }),
      L({ mlsNumber: 'LEASE', transactionType: 'lease', coordinates: north(HAMILTON, 200), address: { houseNumber: '40' } }),
    );
    g.clock.t += 7 * DAY + 2 * 3600e3; // past the cache TTL
    await g.run('c-nb');
    const later = g.signals().slice(4);
    assert.equal(later.length, 1);
    assert.equal(later[0].eventType, 'listing_new');
    assert.equal(later[0].listing.mlsNumber, 'N3');
  } finally { g.close(); }
});

test('neighbourhood: filters exclude listings outside the floor-area range', async () => {
  const g = await setup({ listings: [L({ mlsNumber: 'BIG', floorAreaSqft: 3000 }), L({ mlsNumber: 'OK', floorAreaSqft: 1200, address: { houseNumber: '5' } })] });
  try {
    await g.engine.assign(nbHire({ subject: { ...nbHire().subject, filters: { floorArea: { max: 2000 } } } }));
    await g.run('c-nb');
    assert.deepEqual(g.signals().map((s) => s.listing.mlsNumber), ['OK']);
  } finally { g.close(); }
});

test('neighbourhood: failed first attempt sends nothing, next success sends inventory', async () => {
  const g = await setup({ listings: [L()] });
  try {
    await g.engine.assign(nbHire());
    g.adapter.state.complete = false;
    await g.run('c-nb');
    assert.equal(g.signals().length, 0);
    assert.equal(g.store.get('c-nb').firstRunCompleted, false);
    assert.equal(g.store.get('c-nb').lastSuccessAt, null);
    assert.ok(Date.parse(g.store.get('c-nb').nextDueAt) - g.clock.t <= 120e3, 'backoff starts at about a minute');
    g.adapter.state.complete = true;
    g.clock.t += 120e3;
    await g.run('c-nb');
    assert.equal(g.signals()[0].eventType, 'listing_inventory');
    assert.ok(g.store.get('c-nb').firstRunCompleted);
  } finally { g.close(); }
});

// ---------------------------------------------------------------- removals & failures

test('removals need two complete misses; failures never remove; board sold is a status change', async () => {
  const keep = L({ mlsNumber: 'K' });
  const flaky = L({ mlsNumber: 'F', address: { houseNumber: '7' }, coordinates: north(HAMILTON, 100) });
  const g = await setup({ listings: [keep, flaky] });
  const week = async () => { g.clock.t += 7 * DAY; await g.run('c-nb'); };
  try {
    await g.engine.assign(nbHire());
    await g.run('c-nb');
    assert.equal(g.signals().length, 2);

    g.adapter.failWith('transient', 'HTTP 500');
    g.adapter.state.listings = [keep];
    await week();
    assert.equal(g.signals().length, 2, 'failed scrape: no removal');
    g.adapter.heal();

    await week(); // miss 1
    assert.equal(g.signals().length, 2, 'one miss is not a removal');
    g.adapter.state.listings = [keep, flaky];
    await week(); // back
    assert.equal(g.signals().length, 2, 'reappeared: no removal, counter reset');

    g.adapter.state.listings = [keep];
    await week(); // miss 1
    await week(); // miss 2
    const removed = g.signals().at(-1);
    assert.equal(removed.eventType, 'listing_removed');
    assert.equal(removed.leftReason, 'not_found');
    assert.equal(removed.listing.mlsNumber, 'F');
    assert.equal(removed.previous?.mlsNumber, 'F', 'previous is the last good snapshot on listing_removed');

    keep.listingStatus = 'sold'; keep.listingStatusRaw = 'Sold';
    await week();
    assert.equal(g.signals().at(-1).eventType, 'status_change');

    // relist with a new MLS number at the sold property
    g.adapter.state.listings = [L({ mlsNumber: 'K2' })];
    await week();
    const [relist, gone] = g.signals().slice(-2);
    assert.equal(relist.eventType, 'relisted');
    assert.equal(relist.previousListingKey, 'TREB:K');
    assert.equal(gone.eventType, 'listing_removed', 'the sold listing left the result set');
    assert.equal(gone.leftReason, 'off_market');
  } finally { g.close(); }
});

test('401 from /signals stops submitting for that contract', async () => {
  const g = await setup({ listings: [L(), L({ mlsNumber: 'X2', address: { houseNumber: '8' } })] });
  try {
    await g.engine.assign(nbHire());
    g.stub.override = () => ({ http: 401, body: { error: 'Unauthorized' } });
    await g.run('c-nb');
    assert.equal(g.engine.metrics.submits[401], 1, 'stopped after the first 401');
    assert.ok(g.store.get('c-nb').credentialRejected);
    assert.equal(g.store.get('c-nb').firstRunCompleted, false);
  } finally { g.close(); }
});

test('partial submit: only accepted listings advance, retry sends the rest', async () => {
  const g = await setup({ listings: [L({ mlsNumber: 'A' }), L({ mlsNumber: 'B', address: { houseNumber: '2' } })] });
  try {
    await g.engine.assign(nbHire());
    let n = 0;
    g.stub.override = () => (++n === 2 ? { http: 503, body: { error: 'enqueue failed' } } : undefined);
    await g.run('c-nb');
    assert.equal(g.signals().length, 1);
    assert.equal(g.store.get('c-nb').firstRunCompleted, false);
    g.stub.override = null;
    g.clock.t += 15 * 60e3;
    await g.run('c-nb');
    assert.deepEqual(g.signals().map((s) => [s.eventType, s.listing.mlsNumber]), [['listing_inventory', 'A'], ['listing_inventory', 'B']]);
    assert.ok(g.store.get('c-nb').firstRunCompleted);
  } finally { g.close(); }
});

// ---------------------------------------------------------------- cross-board listings

/** The same condo posted on two boards, as seen live in Hamilton. */
const crossListed = () => [
  L({ mlsNumber: '40880584', board: 'Cornerstone', listingKey: 'Cornerstone:40880584', listedAt: '2026-11-20T10:00:00Z', address: { addressLine2: '105' }, listPrice: 259000 }),
  L({ mlsNumber: 'X14210560', board: 'TRREB', listingKey: 'TRREB:X14210560', listedAt: '2026-11-21T10:00:00Z', address: { addressLine2: '105' }, listPrice: 259000 }),
];

test('cross-board copies of one home become one listing, and stay one', async () => {
  const g = await setup({ listings: crossListed(), mergeCrossListings: true });
  try {
    await g.engine.assign(nbHire());
    await g.run('c-nb');
    let s = g.signals();
    assert.equal(s.length, 1, 'one signal for the home, not one per board');
    assert.equal(s[0].listing.listingKey, 'Cornerstone:40880584', 'first-listed copy is the stable key');
    assert.deepEqual(s[0].listing.alsoListedAs, [{ listingKey: 'TRREB:X14210560', board: 'TRREB', mlsNumber: 'X14210560' }]);

    // One board raises the price a day early: still one listing, one price_change.
    g.adapter.state.listings[1].listPrice = 265000;
    g.clock.t += 7 * DAY;
    await g.run('c-nb');
    s = g.signals();
    assert.equal(s.length, 1, 'stable copy unchanged, the other copy differing is not a change on its own');

    // The stable copy disappears; the TRREB copy carries on under the same key. No removal, no relist.
    g.adapter.state.listings = [g.adapter.state.listings[1]];
    for (let i = 0; i < 3; i++) { g.clock.t += 7 * DAY; await g.run('c-nb'); }
    s = g.signals();
    assert.deepEqual(s.map((x) => x.eventType), ['listing_inventory', 'price_change']);
    assert.equal(s[1].listing.listingKey, 'Cornerstone:40880584');
    assert.equal(s[1].listing.listPrice, 265000);
    assert.deepEqual(s[1].listing.alsoListedAs, [{ listingKey: 'TRREB:X14210560', board: 'TRREB', mlsNumber: 'X14210560' }], 'the surviving board copy is named');

    // /messages accepts either board's key.
    g.adapter.state.listings[0].listPrice = 255000;
    const r = await g.call('/messages', { contractId: 'c-nb', listingId: 'TRREB:X14210560' });
    assert.deepEqual([r.status, r.body.listingId], [201, 'TRREB:X14210560']);
    assert.equal(g.signals().at(-1).listing.listingKey, 'Cornerstone:40880584');
  } finally { g.close(); }
});

test('board spelling differences still merge; different streets do not', async () => {
  const at = (mls, board, street, unit, beds, price) => L({ mlsNumber: mls, board, listingKey: `${board}:${mls}`, address: { houseNumber: '66', streetName: street, addressLine2: unit }, bedrooms: beds, listPrice: price });
  const g = await setup({ listings: [
    at('1', 'TRREB', 'Bay Street S', '410', 2, 465000), at('2', 'Cornerstone', 'Bay Street', '410', 2, 465000), // missing direction
    at('3', 'TRREB', 'Bay Street S', '0413', 1, 364990), at('4', 'Cornerstone', 'Bay St S', '413', 1, 364990), // leading zero, St
    at('5', 'TRREB', 'Bay Street S', '1104', 2, 589900), at('6', 'Cornerstone', 'Bay Street S', '1104', 3, 589900), // den counted
    at('7', 'TRREB', 'King Street E', '912', 2, 649900), at('8', 'Cornerstone', 'King Street W', '912', 2, 649900), // different street
  ], mergeCrossListings: true });
  try {
    await g.engine.assign(nbHire());
    await g.run('c-nb');
    const homes = g.signals().map((s) => [s.listing.mlsNumber, ...(s.listing.alsoListedAs ?? []).map((c) => c.mlsNumber)].sort().join('+')).sort();
    assert.deepEqual(homes, ['1+2', '3+4', '5+6', '7', '8']);
  } finally { g.close(); }
});

test('different offers at one address are not merged; merging can be switched off', async () => {
  const twoOffers = [L({ mlsNumber: 'A', listPrice: 1000000 }), L({ mlsNumber: 'B', listPrice: 600000, bedrooms: 2 })];
  const g = await setup({ listings: twoOffers, mergeCrossListings: true });
  try {
    await g.engine.assign(nbHire());
    await g.run('c-nb');
    assert.equal(g.signals().length, 2);
  } finally { g.close(); }
  const off = await setup({ listings: crossListed() }); // default
  try {
    await off.engine.assign(nbHire());
    await off.run('c-nb');
    assert.equal(off.signals().length, 2, 'spec default: one signal per board listing');
  } finally { off.close(); }
});

// ---------------------------------------------------------------- dense areas

test('realtor.ca adapter splits a full area into tiles until each read is complete', async () => {
  // 120 fake listings spread over a 3 km circle; the "actor" returns at most 50 per run.
  const centre = { lat: 43.65, lng: -79.38 };
  const pts = Array.from({ length: 120 }, (_, i) => {
    const a = (i * 137.5 * Math.PI) / 180; const d = 2900 * Math.sqrt((i + 0.5) / 120);
    return { lat: centre.lat + (d * Math.sin(a)) / 111320, lng: centre.lng + (d * Math.cos(a)) / (111320 * Math.cos((centre.lat * Math.PI) / 180)) };
  });
  const raw = pts.map((p, i) => ({
    Id: String(1000 + i), MlsNumber: `C${i}`, StatusId: '1', UploadedBy: 'TRREB',
    Building: { Type: 'House', Bedrooms: '3' },
    Property: { PriceUnformattedValue: String(900000 + i), TransactionType: 'For sale', Address: { AddressText: `${i + 1} TEST STREET|Toronto, Ontario M5V1M5`, Latitude: String(p.lat), Longitude: String(p.lng) } },
  }));
  const num = (u, k) => Number(new RegExp(`${k}=([-\\d.]+)`).exec(u)[1]);
  const runs = [];
  const fakeActor = async (_id, input) => {
    const u = input.startUrls[0].url;
    const b = { latMin: num(u, 'LatitudeMin'), latMax: num(u, 'LatitudeMax'), lngMin: num(u, 'LongitudeMin'), lngMax: num(u, 'LongitudeMax') };
    const inside = raw.filter((r) => { const la = +r.Property.Address.Latitude; const lo = +r.Property.Address.Longitude; return la >= b.latMin && la <= b.latMax && lo >= b.lngMin && lo <= b.lngMax; });
    runs.push(inside.length);
    return inside.slice(0, input.maxListings);
  };
  const adapter = createRealtorCaAdapter({ runActor: fakeActor, maxListings: 50, maxSplits: 2 });
  const page = await adapter.findListings({ kind: 'neighbourhood', centre, radiusMeters: 3000 }, {});
  assert.equal(page.complete, true, `complete after splitting (runs: ${runs.join(',')})`);
  assert.equal(page.listings.length, 120, 'every listing found exactly once');
  assert.ok(runs.length > 1);

  const capped = createRealtorCaAdapter({ runActor: fakeActor, maxListings: 50, maxSplits: 0 });
  assert.equal((await capped.findListings({ kind: 'neighbourhood', centre, radiusMeters: 3000 }, {})).complete, false, 'no splits allowed -> incomplete, never a partial inventory');
});

// ---------------------------------------------------------------- spec acceptance gaps

test('geocoded hires: "123 Main St" and "123 Main Street" are one watch; original line is kept', async () => {
  const g = await setup();
  try {
    g.engine.geocoder = {
      id: 'fake',
      async canonicalize(a) {
        return /^main\b/i.test(a.streetName) ? { houseNumber: a.houseNumber, streetName: 'Main Street West', city: 'Hamilton', province: 'ON', postalCode: 'L8P 1A1', country: 'CA', lat: 43.2557, lng: -79.8711, placeId: 'p-1' } : null;
      },
    };
    const hire = (id, streetName, line) => addressHire({ contractId: id, subject: { kind: 'property_address', provider: 'mls', address: { houseNumber: '123', streetName, city: 'Hamilton', ...(line && { line }) } } });
    assert.equal((await g.engine.assign(hire('a', 'Main St W', '123 Main St W, Hamilton'))).status, 'accepted');
    const stored = g.store.get('a').subject.address;
    assert.equal(stored.streetName, 'Main Street West', 'canonical parts from the geocoder');
    assert.equal(stored.line, '123 Main St W, Hamilton', 'hire line kept');
    assert.equal(stored.placeId, 'p-1');
    assert.equal((await g.engine.assign(hire('b', 'Main Street West'))).reason, 'equivalent subject already watched');
  } finally { g.close(); }
});

test('a paused watch still blocks an equivalent hire for the same user', async () => {
  const g = await setup();
  try {
    await g.engine.assign(addressHire());
    await g.call('/pause', { contractId: 'c-addr' });
    assert.equal((await g.engine.assign(addressHire({ contractId: 'c-addr-2' }))).reason, 'equivalent subject already watched');
  } finally { g.close(); }
});

test('expiry deletes the credential, due time and snapshots but keeps the row for pause/resume answers', async () => {
  const g = await setup({ listings: [L()] });
  try {
    await g.engine.assign(addressHire({ expiresAt: new Date(T0 + 10 * DAY).toISOString() }));
    await g.run('c-addr');
    const snapFile = g.store.snapshotPath('c-addr');
    assert.ok(readFileSync(snapFile, 'utf8').length > 0);
    g.clock.t += 11 * DAY;
    assert.equal(g.engine.startScrape('c-addr').state, 'inactive');
    const w = g.store.get('c-addr');
    assert.deepEqual([w.status, w.credential, w.nextDueAt], ['expired', '', null]);
    assert.throws(() => readFileSync(snapFile), /ENOENT/);
    assert.deepEqual((await g.call('/resume', { contractId: 'c-addr' })).body, { error: 'Contract cannot be resumed' });
  } finally { g.close(); }
});

test('listing with no MLS number keys on propertyKey + first-seen date, stable across weeks', async () => {
  const noMls = L({ mlsNumber: undefined, board: undefined });
  noMls.listingKey = `${noMls.propertyKey}:first-seen`;
  const g = await setup({ listings: [noMls] });
  try {
    await g.engine.assign(nbHire());
    await g.run('c-nb');
    assert.equal(g.signals()[0].listing.listingKey, `${noMls.propertyKey}:2026-11-25`);
    assert.match(g.signals()[0].request.sourceId, /^mls:na:property_address\|/);
    g.clock.t += 7 * DAY;
    await g.run('c-nb');
    assert.equal(g.signals().length, 1, 'same key next week: no listing_new');
  } finally { g.close(); }
});

test('relist falls back to listing_new (previous null) when relisted is not in interest', async () => {
  const g = await setup({ listings: [L({ mlsNumber: 'OLD', listingStatus: 'sold' })] });
  try {
    await g.engine.assign(nbHire({ interest: ['listing_inventory', 'listing_new'] }));
    await g.run('c-nb');
    g.adapter.state.listings = [L({ mlsNumber: 'NEW' })];
    g.clock.t += 7 * DAY;
    await g.run('c-nb');
    const s = g.signals().at(-1);
    assert.equal(s.eventType, 'listing_new');
    assert.equal(s.previous, null);
  } finally { g.close(); }
});

test('watch file records the running flag and pending sourceIds, never listing data or feed keys', async () => {
  const g = await setup({ listings: [L(), L({ mlsNumber: 'X2', address: { houseNumber: '8' } })] });
  try {
    await g.engine.assign(nbHire());
    let n = 0;
    g.stub.override = () => (++n === 2 ? { http: 503, body: { error: 'enqueue failed' } } : undefined);
    await g.run('c-nb');
    const w = JSON.parse(readFileSync(join(g.dir, 'watches.json'), 'utf8')).watches['c-nb'];
    assert.equal(w.scrapeRunning, false);
    assert.equal(w.pendingSourceIds.length, 1);
    assert.match(w.pendingSourceIds[0], /^mls:TREB:X2:listing_inventory:/);
    assert.ok(!JSON.stringify(w).includes('Bright home') && !/APIFY/i.test(JSON.stringify(w)));
  } finally { g.close(); }
});

// ---------------------------------------------------------------- deployment

test('config: blank values count as unset, and every missing essential is reported', () => {
  const bad = loadConfig({ API_BASE_URL: '  ', SIGNAL_GENERATOR_ASSIGN_SECRET: '', PORT: '99999', GEOCODER: 'google' });
  assert.ok(bad.errors.some((e) => /API_BASE_URL/.test(e)));
  assert.ok(bad.errors.some((e) => /SIGNAL_GENERATOR_ASSIGN_SECRET/.test(e)));
  assert.ok(bad.errors.some((e) => /PORT/.test(e)));
  assert.ok(bad.errors.some((e) => /GEOCODER/.test(e)));
  assert.ok(bad.errors.some((e) => /feed credential/.test(e)), 'realtor_ca without a token');
  const good = loadConfig({ API_BASE_URL: 'https://worthington.example', SIGNAL_GENERATOR_ASSIGN_SECRET: 'x'.repeat(32), REALTOR_CA_APIFY_TOKEN: 't' });
  assert.deepEqual(good.errors, []);
  assert.equal(good.config.port, 8791);
  assert.equal(good.config.watchFile, 'data/watches.json');
  assert.equal(good.config.mergeCrossListings, false);
  assert.ok(loadConfig({ API_BASE_URL: 'http://worthington.example', SIGNAL_GENERATOR_ASSIGN_SECRET: 'x'.repeat(32), APIFY_TOKEN: 't' }).warnings.some((w) => /unencrypted/.test(w)));
});

test('shutdown drain: no new scrapes, a running one stops at a listing boundary and retries soon', async () => {
  const g = await setup({ listings: [L({ mlsNumber: 'A' }), L({ mlsNumber: 'B', address: { houseNumber: '2' } }), L({ mlsNumber: 'C', address: { houseNumber: '3' } })] });
  try {
    await g.engine.assign(nbHire());
    g.stub.override = () => { g.engine.draining = true; }; // shutdown begins while the first submit is in flight
    await g.run('c-nb');
    assert.equal(g.signals().length, 1, 'the in-flight submit finishes; the rest wait');
    const w = g.store.get('c-nb');
    assert.equal(w.firstRunCompleted, false);
    assert.ok(Date.parse(w.nextDueAt) - g.clock.t <= 15 * 60e3, 'unsent listings are retried in minutes, not 7 days');
    assert.equal(g.engine.startScrape('c-nb').state, 'draining');
    assert.deepEqual((await g.call('/scrape', { contractId: 'c-nb' })).body, { error: 'Signal generator is shutting down' });
    // after restart (new process) the rest of the opening inventory goes out
    g.engine.draining = false; g.stub.override = null; g.clock.t += 16 * 60e3;
    await g.run('c-nb');
    assert.deepEqual(g.signals().map((s) => s.listing.mlsNumber), ['A', 'B', 'C']);
    assert.ok(g.store.get('c-nb').firstRunCompleted);
  } finally { g.close(); }
});

// ---------------------------------------------------------------- routes

test('routes: health, scrape, messages', async () => {
  const g = await setup({ listings: [L()] });
  try {
    const h = await fetch(`${g.base}/health`);
    assert.deepEqual([h.status, await h.json()], [200, { ok: true }]);
    await g.engine.assign(addressHire());

    assert.equal((await g.call('/scrape', {})).status, 400);
    assert.deepEqual((await g.call('/scrape', { contractId: 'c-addr', participants: ['x'] })).body, { error: 'participants is not valid for an MLS contract' });
    assert.equal((await g.call('/scrape', { contractId: 'nope' })).status, 404);
    const first = await g.call('/scrape', { contractId: 'c-addr', days: 30 });
    const second = await g.call('/scrape', { contractId: 'c-addr' });
    assert.deepEqual([first.status, first.body], [202, { accepted: true }]);
    assert.equal(second.status, 409);
    await g.engine.idle();
    assert.equal(g.signals()[0].eventType, 'property_baseline');

    assert.deepEqual((await g.call('/messages', { contractId: 'c-addr' })).body, { error: 'contractId and listingId are required' });
    const unchanged = await g.call('/messages', { contractId: 'c-addr', listingId: 'TREB:X1' });
    assert.deepEqual([unchanged.status, unchanged.body.status], [200, 'duplicate']);
    g.adapter.state.listings[0].listPrice = 780000;
    const changed = await g.call('/messages', { contractId: 'c-addr', listingId: 'TREB:X1' });
    assert.deepEqual([changed.status, changed.body], [201, { status: 'submitted', contractId: 'c-addr', listingId: 'TREB:X1' }]);
    assert.equal(g.signals().at(-1).eventType, 'price_change');
    assert.equal((await g.call('/messages', { contractId: 'c-addr', listingId: 'TREB:NOPE' })).status, 500);
    assert.equal((await g.call('/messages', { contractId: 'ghost', listingId: 'TREB:X1' })).status, 404);

    const watchFile = JSON.parse(readFileSync(join(g.dir, 'watches.json'), 'utf8'));
    assert.ok(!JSON.stringify(watchFile).includes('Bright home'), 'no listing data in the watch file');
  } finally { g.close(); }
});

// ---------------------------------------------------------------- realtor.ca adapter

test('realtor.ca adapter maps Apify output into ListingSnapshot', async () => {
  const raw = JSON.parse(readFileSync(new URL('../samples/realtor-ca-sample.json', import.meta.url), 'utf8'));
  const condo = toSnapshot(raw[0]);
  assert.equal(condo.listingKey, 'Toronto Regional Real Estate Board:TEST0001');
  assert.deepEqual(condo.address, { addressLine2: '1304', houseNumber: '100', streetName: 'Sample Street W', postalCode: 'M5V 1M5', city: 'Toronto', province: 'ON', country: 'CA', lat: 43.6439952, lng: -79.4014727 });
  assert.equal(condo.transactionType, 'sale');
  assert.equal(condo.listingStatus, 'active');
  assert.equal(condo.listPrice, 699000);
  assert.equal(condo.propertyType, 'apartment');
  assert.equal(condo.floorAreaSqft, 600);
  assert.equal(condo.floorAreaSqm, 56);
  assert.equal(condo.taxesAnnual, 2759);
  assert.deepEqual(condo.listingAgent.phones, ['(416) 555-0101']);
  assert.deepEqual(Object.keys(condo.raw), ['id'], 'no source page URL stored');
  assert.equal(toSnapshot(raw[1]).propertyType, 'single_detached');
  assert.equal(toSnapshot(raw[1]).bedrooms, 4);
  assert.equal(toSnapshot(raw[2]).transactionType, 'lease');

  // Formats seen in a live Hamilton scrape.
  const a1 = parseRealtorAddress('11 REBECCA Street Unit# 105|Hamilton, Ontario L8R3H7');
  const a2 = parseRealtorAddress('105 - 11 REBECCA STREET|Hamilton (Beasley), Ontario L8R3H7');
  assert.deepEqual([a1.houseNumber, a1.streetName, a1.addressLine2, a1.city], ['11', 'Rebecca Street', '105', 'Hamilton']);
  assert.equal(addressKey(a1), addressKey(a2), 'cross-board copies of one unit share a propertyKey');
  const range = parseRealtorAddress('267-269 HUGHSON STREET N|Hamilton (Beasley), Ontario L8L4M6');
  assert.deepEqual([range.houseNumber, range.streetName, range.addressLine2], ['267-269', 'Hughson Street N', undefined]);
  assert.equal(lotSqft('under 1/2 acre'), undefined);
  assert.equal(lotSqft('Unknown'), undefined);
  assert.equal(lotSqft('0.06 ac|under 1/2 acre'), 2614);
  assert.equal(lotSqft('24.3 x 121.5 FT'), 2952);

  let input;
  const adapter = createRealtorCaAdapter({ maxListings: 3, runActor: async (_id, i) => { input = i; return raw; } });
  const page = await adapter.findListings({ kind: 'neighbourhood', centre: { lat: 43.65, lng: -79.4 }, radiusMeters: 3000 }, {});
  assert.match(input.startUrls[0].url, /TransactionTypeId=2/);
  assert.equal(page.complete, false, 'hit the maxListings cap -> cannot swear complete');
  await assert.rejects(adapter.findListings({ kind: 'property_address', address: { houseNumber: '1', streetName: 'X', city: 'Y' } }, {}), /no coordinates/);
});

// ---------------------------------------------------------------- geocodio + inventory cap

test('geocodio geocoder: precise hits become canonical addresses; anything else is null', async () => {
  const { geocodioGeocoder } = await import('../src/signal/geo.js');
  assert.throws(() => geocodioGeocoder({}), /GEOCODIO_API_KEY/);
  let seenUrl = null;
  const answer = (body, ok = true) => async (u) => { seenUrl = new URL(u); return { ok, json: async () => body }; };
  const hit = { results: [{ accuracy_type: 'rooftop', location: { lat: 43.2557, lng: -79.8711 },
    address_components: { number: '123', formatted_street: 'Main Street West', city: 'Hamilton', state: 'ON', zip: 'L8P 1A1', country: 'CA' } }] };
  const g = geocodioGeocoder({ apiKey: 'k', fetchImpl: answer(hit) });
  const c = await g.canonicalize({ houseNumber: '123', streetName: 'Main St W', city: 'Hamilton', province: 'ON', addressLine2: '4' });
  assert.deepEqual(c, { houseNumber: '123', streetName: 'Main Street West', addressLine2: '4', city: 'Hamilton', province: 'ON', postalCode: 'L8P 1A1', country: 'CA', lat: 43.2557, lng: -79.8711 });
  assert.equal(seenUrl.searchParams.get('street'), '123 Main St W');
  assert.equal(seenUrl.searchParams.get('country'), 'Canada');
  assert.equal(seenUrl.searchParams.get('state'), 'ON');
  const street = { results: [{ ...hit.results[0], accuracy_type: 'street_center' }] };
  assert.equal(await geocodioGeocoder({ apiKey: 'k', fetchImpl: answer(street) }).canonicalize({ houseNumber: '1', streetName: 'X', city: 'Y' }), null, 'street-level is not precise');
  assert.equal(await geocodioGeocoder({ apiKey: 'k', fetchImpl: answer({}, false) }).canonicalize({ houseNumber: '1', streetName: 'X', city: 'Y' }), null, 'HTTP error');
  assert.equal(await geocodioGeocoder({ apiKey: 'k', fetchImpl: async () => { throw new Error('down'); } }).canonicalize({ houseNumber: '1', streetName: 'X', city: 'Y' }), null, 'network error');
});

test('inventory cap: a too-large opening inventory sends nothing, is flagged, and goes out once it fits', async () => {
  const g = await setup({ listings: [L(), L({ mlsNumber: 'X2', address: { houseNumber: '8' } })] });
  try {
    g.engine.maxInventory = 1;
    await g.engine.assign(nbHire());
    await g.run('c-nb');
    assert.equal(g.signals().length, 0, 'no flood, no partial inventory');
    assert.equal(g.store.get('c-nb').inventoryTooLarge, 2);
    assert.equal(g.store.get('c-nb').firstRunCompleted, false);
    assert.equal(g.engine.snapshotMetrics().inventoryTooLarge, 1);
    g.engine.maxInventory = 5;
    g.clock.t += 8 * DAY;
    await g.run('c-nb');
    assert.deepEqual(g.signals().map((s) => s.eventType), ['listing_inventory', 'listing_inventory']);
    assert.equal(g.store.get('c-nb').inventoryTooLarge, null, 'flag cleared');
    assert.ok(g.store.get('c-nb').firstRunCompleted);
  } finally { g.close(); }
});

test('config: geocodio needs a key; the inventory cap must be 0 or a positive integer', () => {
  const ok = { API_BASE_URL: 'https://w.example', SIGNAL_GENERATOR_ASSIGN_SECRET: 'x'.repeat(32), REALTOR_CA_APIFY_TOKEN: 't' };
  assert.ok(loadConfig({ ...ok, GEOCODER: 'geocodio' }).errors.some((e) => /GEOCODIO_API_KEY/.test(e)));
  assert.deepEqual(loadConfig({ ...ok, GEOCODER: 'geocodio', GEOCODIO_API_KEY: 'k' }).errors, []);
  assert.equal(loadConfig(ok).config.maxInventory, 0, 'off by default');
  assert.ok(loadConfig({ ...ok, MLS_MAX_INVENTORY: '-1' }).errors.some((e) => /MLS_MAX_INVENTORY/.test(e)));
  assert.equal(loadConfig({ ...ok, MLS_MAX_INVENTORY: '1000' }).config.maxInventory, 1000);
});

const hung = (init) => new Promise((_, reject) => {
  const keep = setInterval(() => {}, 1000);
  init.signal.addEventListener('abort', () => { clearInterval(keep); reject(init.signal.reason); });
});

test('submit: a hung /signals times out and is retried; 503 Retry-After is honoured; 400 is not retried', async () => {
  // fetch that never answers until aborted. The interval stands in for the open socket a real hung
  // request holds: AbortSignal.timeout does not keep the process alive by itself (Node 22).
  const hang = (calls) => (url, init) => { calls.push(Date.now()); return hung(init); };
  const calls = [];
  const slow = createSubmitter({ apiBaseUrl: 'http://w', fetchImpl: hang(calls), retryDelaysMs: [10], minIntervalMs: 0, timeoutMs: 50 });
  const r = await slow('cred', { sourceId: 's' });
  assert.equal(r.status, 0, 'timeout counts as a network failure');
  assert.match(r.error, /no answer within 50 ms/);
  assert.equal(calls.length, 2, 'retried once with the same body');

  const reply = (status, headers = {}) => ({ status, headers: new Headers(headers), json: async () => ({}) });
  const times = [];
  let n = 0;
  const busy = createSubmitter({ apiBaseUrl: 'http://w', minIntervalMs: 0, retryDelaysMs: [10], fetchImpl: async () => { times.push(Date.now()); return n++ ? reply(201) : reply(503, { 'Retry-After': '1' }); } });
  assert.equal((await busy('cred', {})).status, 201);
  assert.ok(times[1] - times[0] >= 950, `waited for Retry-After (${times[1] - times[0]} ms)`);

  let bad = 0;
  const reject = createSubmitter({ apiBaseUrl: 'http://w', minIntervalMs: 0, retryDelaysMs: [10, 10], fetchImpl: async () => { bad++; return reply(400); } });
  assert.equal((await reject('cred', {})).status, 400);
  assert.equal(bad, 1, '400 is never retried');

  assert.equal(retryAfterMs('120'), 120_000);
  assert.equal(retryAfterMs(new Date(Date.now() + 5000).toUTCString(), Date.now()) > 3000, true);
  assert.equal(retryAfterMs('soon'), null);
  assert.equal(retryAfterMs(null), null);
});

test('geocoders give up on a hung lookup instead of blocking the hire', async () => {
  const { nominatimGeocoder, geocodioGeocoder } = await import('../src/signal/geo.js');
  const hang = (url, init) => hung(init);
  const a = { houseNumber: '1', streetName: 'Main St', city: 'Hamilton' };
  const t0 = Date.now();
  assert.equal(await nominatimGeocoder({ userAgent: 'test', fetchImpl: hang, timeoutMs: 50 }).canonicalize(a), null);
  assert.equal(await geocodioGeocoder({ apiKey: 'k', fetchImpl: hang, timeoutMs: 50 }).canonicalize(a), null);
  assert.ok(Date.now() - t0 < 3000);
});

test('config: SIGNALS_TIMEOUT_MS defaults to 30 s and must be at least 1 s', async () => {
  const { loadConfig } = await import('../src/signal/config.js');
  const base = { SIGNAL_GENERATOR_ASSIGN_SECRET: 'x'.repeat(32), API_BASE_URL: 'https://api.example.com', MLS_FIXTURE_FILE: 'samples/mls-fixture.json' };
  assert.equal(loadConfig(base).config.signalsTimeoutMs, 30_000);
  assert.ok(loadConfig({ ...base, SIGNALS_TIMEOUT_MS: '500' }).errors.some((e) => /SIGNALS_TIMEOUT_MS/.test(e)));
  assert.deepEqual(loadConfig({ ...base, SIGNALS_TIMEOUT_MS: '5000' }).errors, []);
});

// ---------------------------------------------------------------- dense areas + expiry changes

test('dense area: the opening inventory goes out in pages, then later runs are normal', async () => {
  const many = Array.from({ length: 5 }, (_, i) => L({ mlsNumber: `P${i}`, address: { houseNumber: String(10 + i) } }));
  const g = await setup({ listings: many });
  try {
    g.engine.inventoryPageSize = 2;
    g.engine.inventoryPageIntervalMs = 600e3;
    await g.engine.assign(nbHire());
    const first = await g.run('c-nb');
    assert.equal(first.submitted, 2);
    assert.equal(first.deferred, 3);
    assert.equal(g.store.get('c-nb').firstRunCompleted, false);
    assert.equal(Date.parse(g.store.get('c-nb').nextDueAt) - g.clock.t, 600e3, 'next page in 10 minutes, not 7 days');
    g.clock.t += 600e3;
    assert.equal((await g.run('c-nb')).submitted, 2);
    g.clock.t += 600e3;
    const last = await g.run('c-nb');
    assert.equal(last.submitted, 1);
    assert.equal(last.deferred, 0);
    assert.ok(g.store.get('c-nb').firstRunCompleted);
    const sent = g.signals();
    assert.equal(sent.length, 5);
    assert.ok(sent.every((s) => s.eventType === 'listing_inventory'), 'every page is inventory, never listing_new');
    assert.equal(new Set(sent.map((s) => s.listing.listingKey)).size, 5, 'no listing sent twice');
    assert.ok(Date.parse(g.store.get('c-nb').nextDueAt) - g.clock.t >= 7 * DAY, 'back on the weekly cadence');
    // A change after the inventory is a normal change signal.
    g.adapter.state.listings[0] = { ...many[0], listPrice: 700000 };
    g.clock.t += 8 * DAY;
    await g.run('c-nb');
    assert.equal(g.signals().at(-1).eventType, 'price_change');
  } finally { g.close(); }
});

test('expiry: expiresAt can be changed or cleared after hire, only while active or paused', async () => {
  const g = await setup({ listings: [L()] });
  try {
    await g.engine.assign(nbHire({ expiresAt: new Date(T0 + 30 * DAY).toISOString() }));
    const later = new Date(T0 + 90 * DAY).toISOString();
    assert.deepEqual(await g.call('/expiry', { contractId: 'c-nb', expiresAt: later }), { status: 200, body: { contractId: 'c-nb', status: 'active', expiresAt: later } });
    assert.equal(g.store.get('c-nb').expiresAt, later);
    assert.equal((await g.call('/expiry', { contractId: 'c-nb', expiresAt: null })).body.expiresAt, null, 'null clears it');
    assert.equal((await g.call('/expiry', { contractId: 'c-nb', expiresAt: '2020-01-01T00:00:00Z' })).status, 400, 'past');
    assert.equal((await g.call('/expiry', { contractId: 'c-nb', expiresAt: '2030-01-01T00:00:00' })).status, 400, 'no timezone');
    assert.equal((await g.call('/expiry', { contractId: 'c-nb' })).status, 400, 'expiresAt missing');
    assert.equal((await g.call('/expiry', { contractId: 'nope', expiresAt: null })).status, 404);
    assert.equal((await g.call('/expiry', { contractId: 'c-nb', expiresAt: null }, { secret: 'wrong' })).status, 401);
    await g.call('/pause', { contractId: 'c-nb' });
    assert.equal((await g.call('/expiry', { contractId: 'c-nb', expiresAt: later })).body.status, 'paused', 'allowed while paused');
    // Shortened to the past by time passing: the watch expires and can no longer be changed.
    g.clock.t = Date.parse(later) + 1000;
    assert.equal((await g.call('/expiry', { contractId: 'c-nb', expiresAt: null })).status, 400);
    assert.equal(g.store.get('c-nb').status, 'expired');
  } finally { g.close(); }
});

test('config: inventory paging defaults to 100 listings every 10 minutes', () => {
  const ok = { API_BASE_URL: 'https://w.example', SIGNAL_GENERATOR_ASSIGN_SECRET: 'x'.repeat(32), REALTOR_CA_APIFY_TOKEN: 't' };
  const c = loadConfig(ok).config;
  assert.equal(c.inventoryPageSize, 100);
  assert.equal(c.inventoryPageIntervalMs, 600000);
  assert.ok(loadConfig({ ...ok, MLS_INVENTORY_PAGE_SIZE: '-5' }).errors.some((e) => /MLS_INVENTORY_PAGE_SIZE/.test(e)));
  assert.ok(loadConfig({ ...ok, MLS_CACHE_TTL_MS: '0' }).warnings.some((w) => /costs Apify credit/.test(w)));
  assert.deepEqual(loadConfig({ ...ok, MLS_INVENTORY_PAGE_SIZE: '0' }).errors, []);
});

test('config: a Geocodio key is enough to turn Geocodio on', () => {
  const ok = { API_BASE_URL: 'https://w.example', SIGNAL_GENERATOR_ASSIGN_SECRET: 'x'.repeat(32), REALTOR_CA_APIFY_TOKEN: 't' };
  assert.equal(loadConfig(ok).config.geocoder, 'none');
  assert.equal(loadConfig({ ...ok, GEOCODIO_API_KEY: 'k' }).config.geocoder, 'geocodio');
  assert.equal(loadConfig({ ...ok, GEOCODIO_API_KEY: 'k', GEOCODER: 'none' }).config.geocoder, 'none', 'an explicit GEOCODER wins');
});
