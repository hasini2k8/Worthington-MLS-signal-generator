#!/usr/bin/env node
// End-to-end check of the real generator process over HTTP, against a stand-in for Worthington's
// POST /signals. Uses fixture listings, so it is free and needs no credentials.   npm run e2e
//
// Walks the spec's lifecycle: assign (address + neighbourhood) -> first run (baseline, inventory)
// -> a price change -> /messages duplicate -> pause/resume -> revoke, checking each answer.
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { createSignalsStub } from './stub-signals.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SECRET = 'e2e-assign-secret-0123456789abcdef';
const dir = mkdtempSync(join(tmpdir(), 'mls-e2e-'));
const fixture = join(dir, 'fixture.json');
writeFileSync(fixture, readFileSync(join(root, 'samples/mls-fixture.json')));

const freePort = () => new Promise((r) => { const s = createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => r(port)); }); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let passed = 0; let failed = 0;
function check(name, cond, detail = '') {
  if (cond) { passed++; console.log(`✔ ${name}`); } else { failed++; console.log(`✖ ${name}${detail ? ` — ${detail}` : ''}`); }
}

const stub = createSignalsStub();
const stubPort = await freePort();
await new Promise((r) => stub.listen(stubPort, '127.0.0.1', r));
const port = await freePort();
const base = `http://127.0.0.1:${port}`;

const child = spawn(process.execPath, ['src/signal/index.js'], {
  cwd: root,
  env: {
    ...process.env,
    PORT: String(port), SIGNAL_GENERATOR_ASSIGN_SECRET: SECRET, API_BASE_URL: `http://127.0.0.1:${stubPort}`,
    MLS_FIXTURE_FILE: fixture, MLS_DEFAULT_ADAPTER: 'fixture', MLS_CACHE_TTL_MS: '0', GEOCODER: 'none',
    GENERATOR_WATCH_FILE: join(dir, 'watches.json'), GENERATOR_SNAPSHOT_DIR: join(dir, 'snaps'),
  },
  stdio: ['ignore', 'ignore', 'pipe'],
});
let logs = '';
child.stderr.on('data', (d) => { logs += d; });

const call = async (path, body, secret = SECRET) => {
  const res = await fetch(`${base}${path}`, { method: 'POST', headers: { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return { status: res.status, body: await res.json().catch(() => null) };
};
const until = async (fn, ms = 10000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await sleep(100); } return false; };
const signals = () => stub.received.map((s) => ({ ...JSON.parse(s.request.content.body), request: s.request, credential: s.credential }));

try {
  check('process starts and /health answers', await until(async () => { try { return (await (await fetch(`${base}/health`)).json()).ok; } catch { return false; } }), logs.slice(-400));
  check('wrong secret gets 401', (await call('/assign', {}, 'nope')).status === 401);

  const nb = await call('/assign', { contractId: 'e2e-nb', userId: 'u1', credential: 'cred-nb', subject: { kind: 'neighbourhood', provider: 'mls', centre: { lat: 43.2557, lng: -79.8711 }, radiusMeters: 1000, filters: { propertyTypes: ['Detached', 'condo'] } } });
  check('neighbourhood assign accepted', nb.body?.status === 'accepted', JSON.stringify(nb.body));
  const ad = await call('/assign', { contractId: 'e2e-addr', userId: 'u1', credential: 'cred-addr', subject: { kind: 'property_address', provider: 'mls', address: { line: '123 Main St W, Hamilton, ON L8P1A1' } }, binding: { propertyId: 'prop-e2e' } });
  check('address assign (free-text line) accepted', ad.body?.status === 'accepted', JSON.stringify(ad.body));
  const bad = await call('/assign', { contractId: 'e2e-bad', userId: 'u1', credential: 'c', subject: { kind: 'neighbourhood', provider: 'mls', centre: { lat: 43.2, lng: -79.8 }, radiusMeters: 3001 } });
  check('radius over 3 km rejected with a reason', bad.body?.status === 'rejected' && /radiusMeters/.test(bad.body.reason));

  check('/scrape neighbourhood → 202', (await call('/scrape', { contractId: 'e2e-nb' })).status === 202);
  check('/scrape address → 202 (days ignored)', (await call('/scrape', { contractId: 'e2e-addr', days: 30 })).status === 202);
  await until(() => stub.received.length >= 3);
  let s = signals();
  const inv = s.filter((x) => x.eventType === 'listing_inventory');
  const base1 = s.find((x) => x.eventType === 'property_baseline');
  check('opening inventory: one listing_inventory per listing in the circle', inv.length === 2, `got ${inv.length}`);
  check('inventory uses the neighbourhood credential and null binding ids', inv.every((x) => x.credential === 'cred-nb' && x.request.content.propertyId === null));
  check('address first run: one property_baseline with the bound propertyId', base1?.request.content.propertyId === 'prop-e2e' && base1?.credential === 'cred-addr');
  check('every body is worthington.mls_signal.v1, listing/mls, tier third_party', s.every((x) => x.schema === 'worthington.mls_signal.v1' && x.tier === 'third_party' && x.request.signalType === 'listing' && x.request.sourceType === 'mls'));

  // A week later: the source shows a price drop.
  const listings = JSON.parse(readFileSync(fixture, 'utf8'));
  listings[0].listPrice = 749000;
  writeFileSync(fixture, JSON.stringify(listings));
  await call('/scrape', { contractId: 'e2e-nb' });
  await until(() => stub.received.length >= 4);
  const pc = signals().at(-1);
  check('price drop → price_change with the diff', pc?.eventType === 'price_change' && pc.diff?.[0]?.path === 'listPrice' && pc.diff[0].to === 749000, JSON.stringify(pc?.diff));
  // Fixture reads finish instantly, so the overlap is not guaranteed here; the unit tests pin 409.
  check('concurrent /scrape calls answer 202 or 409, never an error', await (async () => { const a = call('/scrape', { contractId: 'e2e-nb' }); const b = call('/scrape', { contractId: 'e2e-nb' }); const r = await Promise.all([a, b]); return r.some((x) => x.status === 409) || r.every((x) => x.status === 202); })());
  await sleep(300);

  const msg = await call('/messages', { contractId: 'e2e-nb', listingId: listings[0].listingKey });
  check('/messages on an unchanged listing → 200 duplicate', msg.status === 200 && msg.body?.status === 'duplicate', JSON.stringify(msg));

  check('/pause → paused', (await call('/pause', { contractId: 'e2e-nb' })).body?.status === 'paused');
  check('/scrape while paused → 400 Contract is not active', (await call('/scrape', { contractId: 'e2e-nb' })).body?.error === 'Contract is not active');
  check('/resume → active', (await call('/resume', { contractId: 'e2e-nb' })).body?.status === 'active');
  check('/revoke → revoked', (await call('/revoke', { contractId: 'e2e-nb' })).body?.status === 'revoked');
  check('/scrape after revoke → 400 Contract is not active', await (async () => {
    const r = await call('/scrape', { contractId: 'e2e-nb' });
    return r.status === 400 && r.body?.error === 'Contract is not active';
  })());
  check('/scrape for a contract never watched → 404', (await call('/scrape', { contractId: 'e2e-never' })).status === 404);

  const metrics = await (await fetch(`${base}/metrics`, { headers: { Authorization: `Bearer ${SECRET}` } })).json();
  check('metrics count the accepted submits', (metrics.submits?.['201'] ?? 0) >= 4, JSON.stringify(metrics.submits));
  check('logs never contain a credential or a listing description', !/cred-nb|cred-addr|SAMPLE DATA/.test(logs));
} catch (e) {
  failed++; console.log(`✖ crashed: ${e.message}`);
} finally {
  child.kill();
  stub.close();
  await sleep(200);
  rmSync(dir, { recursive: true, force: true });
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
