#!/usr/bin/env node
// End-to-end acceptance run: the real generator process against a local copy of Worthington
// (scripts/worthington-sim.js) built from docs/worthington-mls-changes.md. Nothing touches
// Worthington's real servers. Walks the spec's Worthington acceptance tests (1-8; 9 is the mail
// regression, which only Worthington's own code can run) plus inventory and a price change.
//   node scripts/acceptance.js      (npm run acceptance)
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { createWorthingtonSim } from './worthington-sim.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SECRET = 'acceptance-assign-secret-0123456789';
const dir = mkdtempSync(join(tmpdir(), 'mls-accept-'));
const fixture = join(dir, 'fixture.json');
writeFileSync(fixture, readFileSync(join(root, 'samples/mls-fixture.json')));
const freePort = () => new Promise((r) => { const s = createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => r(port)); }); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let passed = 0; let failed = 0;
const check = (name, cond, detail = '') => { if (cond) { passed++; console.log(`✔ ${name}`); } else { failed++; console.log(`✖ ${name}${detail ? ` — ${detail}` : ''}`); } };
const until = async (fn, ms = 15000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await sleep(150); } return false; };

// ---- the Worthington copy and the real generator, wired to each other
const genPort = await freePort();
const genBase = `http://127.0.0.1:${genPort}`;
const creds = new Map();
const sim = createWorthingtonSim({ generatorBaseUrl: genBase, assignSecret: SECRET, expiryTickMs: 500, onCredential: (id, c) => creds.set(id, c) });
const simPort = await freePort();
await new Promise((r) => sim.server.listen(simPort, '127.0.0.1', r));
const W = `http://127.0.0.1:${simPort}`;

let child; let logs = '';
function startGenerator() {
  child = spawn(process.execPath, ['src/signal/index.js'], {
    cwd: root, stdio: ['ignore', 'ignore', 'pipe'],
    env: { ...process.env, PORT: String(genPort), SIGNAL_GENERATOR_ASSIGN_SECRET: SECRET, API_BASE_URL: W,
      MLS_FIXTURE_FILE: fixture, MLS_DEFAULT_ADAPTER: 'fixture', MLS_CACHE_TTL_MS: '0', GEOCODER: 'none',
      GENERATOR_WATCH_FILE: join(dir, 'watches.json'), GENERATOR_SNAPSHOT_DIR: join(dir, 'snaps') },
  });
  child.stderr.on('data', (d) => { logs += d; });
  return until(async () => { try { return (await (await fetch(`${genBase}/health`)).json()).ok; } catch { return false; } });
}
const stopGenerator = () => new Promise((r) => { child.once('exit', r); child.kill(); });

const admin = async (method, path, body) => {
  const res = await fetch(`${W}${path}`, { method, headers: { Authorization: `Bearer ${sim.adminToken}`, 'Content-Type': 'application/json' }, ...(body !== undefined && { body: JSON.stringify(body) }) });
  return { status: res.status, body: await res.json().catch(() => null) };
};
const postSignal = async (cred, req) => {
  const res = await fetch(`${W}/signals`, { method: 'POST', headers: { Authorization: `Bearer ${cred}`, 'Content-Type': 'application/json' }, body: JSON.stringify(req) });
  return { status: res.status, body: await res.json().catch(() => null) };
};
const genMetrics = async () => (await (await fetch(`${genBase}/metrics`, { headers: { Authorization: `Bearer ${SECRET}` } })).json());
const sigs = (contractId) => sim.signals.filter((s) => s.contractId === contractId);
const runNow = async (u, id) => { const r = await admin('POST', `/admin/users/${u}/signal-generators/${id}/scrape`, {}); return r.status === 202 || r.status === 409; };

const ADDRESS = { kind: 'property_address', provider: 'mls', address: { houseNumber: '123', streetName: 'Main St W', city: 'Hamilton', province: 'ON' } };
const NEIGHBOURHOOD = { kind: 'neighbourhood', provider: 'mls', centre: { lat: 43.2557, lng: -79.8711 }, radiusMeters: 1500 };

try {
  check('generator starts against the Worthington copy', await startGenerator(), logs.slice(-300));

  // 1. hire an address watch -> active; the generator holds one active address watch
  const h1 = await admin('POST', '/admin/users/user-1/signal-generators', { generator: 'mls', subject: ADDRESS, binding: { propertyId: 'prop-1' } });
  const addr = h1.body?.contract;
  check('1. address hire → 200 accepted, contract active', h1.status === 200 && h1.body.assignStatus === 'accepted' && addr?.status === 'active', JSON.stringify(h1.body));
  check('1. generator /metrics shows one active address watch', (await genMetrics()).watches?.['property_address:active'] === 1);

  // 2. same subject again -> accepted without calling the generator
  const before = Object.keys((await genMetrics()).watches ?? {}).length;
  const h2 = await admin('POST', '/admin/users/user-1/signal-generators', { generator: 'mls', subject: { ...ADDRESS, address: { ...ADDRESS.address, streetName: '  Main St W ' } } });
  check('2. same subject again → 200 accepted, same contract, generator not re-assigned', h2.status === 200 && h2.body.contract?.contractId === addr.contractId && Object.keys((await genMetrics()).watches).length === before);

  // 3. invalid hires
  const bad = [
    ['radiusMeters 3001', { generator: 'mls', subject: { ...NEIGHBOURHOOD, radiusMeters: 3001 } }],
    ['expiresAt in the past', { generator: 'mls', subject: NEIGHBOURHOOD, expiresAt: '2020-01-01T00:00:00Z' }],
    ['neighbourhood bound to a propertyId', { generator: 'mls', subject: NEIGHBOURHOOD, binding: { propertyId: 'p' } }],
  ];
  for (const [label, b] of bad) { const r = await admin('POST', '/admin/users/user-1/signal-generators', b); check(`3. ${label} → 400`, r.status === 400, JSON.stringify(r.body)); }

  // 4. first scrape -> one property_baseline with the bound propertyId; a repeat is a duplicate
  check('4. admin "run now" reaches the generator', await runNow('user-1', addr.contractId));
  check('4. baseline signal arrives in Worthington', await until(() => sigs(addr.contractId).some((s) => s.eventType === 'property_baseline')));
  const base = sigs(addr.contractId).find((s) => s.eventType === 'property_baseline');
  check('4. baseline is listing/mls, schema v1, tier third_party, bound propertyId', base && base.envelope.schema === 'worthington.mls_signal.v1' && base.envelope.tier === 'third_party' && base.propertyId === 'prop-1' && base.envelope.contract.contractId === addr.contractId);
  const replay = { contractId: addr.contractId, signalType: 'listing', sourceType: 'mls', sourceId: base.sourceId, subject: 'replay', receivedAt: new Date().toISOString(),
    content: { body: JSON.stringify(base.envelope), contactId: null, propertyId: 'prop-1', opportunityId: null, address: base.address } };
  const dup = await postSignal(creds.get(addr.contractId), replay);
  check('4. sending the same sourceId again → 200 duplicate', dup.status === 200 && dup.body?.status === 'duplicate', JSON.stringify(dup.body));
  const msgDup = await admin('POST', `/admin/users/user-1/signal-generators/${addr.contractId}/messages`, { listingId: base.envelope.listing.listingKey ?? 'TEST:X1234567' });
  check('4. admin /messages for an unchanged listing → 200 duplicate with contractId + listingId', msgDup.status === 200 && msgDup.body?.status === 'duplicate' && msgDup.body?.contractId === addr.contractId, JSON.stringify(msgDup.body));

  // 5. wrong signal type and a malformed envelope
  const email = await postSignal(creds.get(addr.contractId), { ...replay, sourceId: 'x-email', signalType: 'email' });
  check('5. signalType email on an MLS contract → 400', email.status === 400, JSON.stringify(email.body));
  const malformed = await postSignal(creds.get(addr.contractId), { ...replay, sourceId: 'x-bad', content: { ...replay.content, body: JSON.stringify({ schema: 'something-else' }) } });
  check('5. malformed envelope → 422 with a listing reason', malformed.status === 422 && /listing envelope is invalid/.test(malformed.body?.message ?? ''), JSON.stringify(malformed.body));
  const wrongBinding = await postSignal(creds.get(addr.contractId), { ...replay, sourceId: 'x-bind', content: { ...replay.content, propertyId: 'someone-else' } });
  check('5. propertyId that does not match the binding → 400', wrongBinding.status === 400);

  // neighbourhood: opening inventory, one signal per listing, null binding ids
  const hn = await admin('POST', '/admin/users/user-2/signal-generators', { generator: 'mls', subject: NEIGHBOURHOOD });
  const nb = hn.body?.contract;
  check('neighbourhood hire → active', hn.status === 200 && nb?.status === 'active', JSON.stringify(hn.body));
  await runNow('user-2', nb.contractId);
  const fixtureCount = JSON.parse(readFileSync(fixture, 'utf8')).length;
  check(`neighbourhood first run → ${fixtureCount} listing_inventory signals`, await until(() => sigs(nb.contractId).filter((s) => s.eventType === 'listing_inventory').length === fixtureCount));
  check('inventory signals carry null binding ids', sigs(nb.contractId).every((s) => s.propertyId === null));

  // a price drop arrives as price_change on the address watch
  const listings = JSON.parse(readFileSync(fixture, 'utf8'));
  listings[0].listPrice -= 50000;
  writeFileSync(fixture, JSON.stringify(listings));
  await runNow('user-1', addr.contractId);
  check('price drop → price_change with the diff', await until(() => sigs(addr.contractId).some((s) => s.eventType === 'price_change' && s.envelope.diff.some((d) => d.path === 'listPrice'))));

  // 6. pause / resume
  const p1 = await admin('POST', `/admin/users/user-1/signal-generators/${addr.contractId}/pause`, {});
  check('6. pause → 200 paused', p1.status === 200 && p1.body.contract?.status === 'paused', JSON.stringify(p1.body));
  const ps = await admin('POST', `/admin/users/user-1/signal-generators/${addr.contractId}/scrape`, {});
  check('6. admin scrape while paused → 400', ps.status === 400 && /not active/.test(ps.body?.error ?? ''));
  const pausedSubmit = await postSignal(creds.get(addr.contractId), { ...replay, sourceId: 'x-paused' });
  check('6. submit while paused → 401', pausedSubmit.status === 401);
  const r1 = await admin('POST', `/admin/users/user-1/signal-generators/${addr.contractId}/resume`, {});
  check('6. resume → 200 active', r1.status === 200 && r1.body.contract?.status === 'active');
  const again = await admin('POST', '/admin/users/user-1/signal-generators', { generator: 'mls', subject: ADDRESS });
  check('2b. while active, the same hire stays accepted (no duplicate contract)', again.status === 200 && again.body.contract?.contractId === addr.contractId);

  // 7. expiry: Worthington flips the row, replaces the hash and revokes on the generator
  const soon = new Date(Date.now() + 3000).toISOString();
  const he = await admin('POST', '/admin/users/user-2/signal-generators', { generator: 'mls', subject: { ...NEIGHBOURHOOD, radiusMeters: 900 }, expiresAt: soon });
  const ex = he.body?.contract;
  check('7. hire with expiresAt a few seconds ahead → active', he.status === 200 && ex?.status === 'active', JSON.stringify(he.body));
  const exCred = creds.get(ex.contractId);
  check('7. after expiresAt the row is expired', await until(async () => (await admin('GET', '/admin/users/user-2/signal-generators')).body.contracts.find((c) => c.contractId === ex.contractId)?.status === 'expired', 10000));
  const gs = await fetch(`${genBase}/scrape`, { method: 'POST', headers: { Authorization: `Bearer ${SECRET}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ contractId: ex.contractId }) });
  check('7. the generator was told: its scrape for that contract → 400 not active', gs.status === 400);
  const exSubmit = await postSignal(exCred, { ...replay, contractId: ex.contractId, sourceId: 'x-exp', content: { ...replay.content, propertyId: null } });
  check('7. submit with the expired credential → 401', exSubmit.status === 401);
  const exResume = await admin('POST', `/admin/users/user-2/signal-generators/${ex.contractId}/resume`, {});
  check('7. resume an expired contract → 400', exResume.status === 400);

  // 8. revoke
  const oldCred = creds.get(nb.contractId);
  const rv = await admin('DELETE', `/admin/users/user-2/signal-generators/${nb.contractId}`);
  check('8. revoke → revoked', rv.status === 200 && rv.body.contract?.status === 'revoked');
  const rvSubmit = await postSignal(oldCred, { ...replay, contractId: nb.contractId, sourceId: 'x-rv', content: { ...replay.content, propertyId: null } });
  check('8. submit with the revoked credential → 401', rvSubmit.status === 401);
  const rehire = await admin('POST', '/admin/users/user-2/signal-generators', { generator: 'mls', subject: NEIGHBOURHOOD });
  check('8. re-hiring the revoked subject reuses the row with a new credential', rehire.status === 200 && rehire.body.contract?.contractId === nb.contractId && creds.get(nb.contractId) !== oldCred, JSON.stringify(rehire.body));

  // 6 (last): generator unreachable -> pause answers 502 and the status does not change
  await stopGenerator();
  const p2 = await admin('POST', `/admin/users/user-1/signal-generators/${addr.contractId}/pause`, {});
  const still = (await admin('GET', '/admin/users/user-1/signal-generators')).body.contracts.find((c) => c.contractId === addr.contractId)?.status;
  check('6. generator down → pause 502 and the contract stays active', p2.status === 502 && still === 'active', `${p2.status} ${still}`);
  const rd = await admin('DELETE', `/admin/users/user-1/signal-generators/${addr.contractId}`);
  check('8. revoke still completes when the generator is down', rd.status === 200 && rd.body.contract?.status === 'revoked');
  console.log('- 9. mail regression: needs Worthington\'s own code (this copy has no mailbox path)');
} catch (e) {
  failed++; console.log(`✖ run aborted: ${e.stack}`);
} finally {
  try { child.kill(); } catch { /* already stopped */ }
  sim.server.close();
  console.log(`\n${passed} passed, ${failed} failed · ${sim.signals.length} signals stored by the Worthington copy`);
  process.exit(failed ? 1 : 0);
}
