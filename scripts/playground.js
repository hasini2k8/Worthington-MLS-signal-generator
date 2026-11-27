#!/usr/bin/env node
// Generator playground: a web page for trying the signal generator by hand.
//   npm run playground   ->   http://localhost:4300
//
// It runs the real generator (src/signal/index.js) as a child process, plays Worthington with the
// signals stand-in, and serves a page that hires watches, runs them, edits sample listings and
// shows every signal. The assign secret and contract credentials stay in this process; the page
// never sees them. State lives in data/playground/ (gitignored) until you press Reset.
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync, rmSync, existsSync, mkdirSync, readdirSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { randomBytes } from 'node:crypto';
import { createServer as netServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { createSignalsStub } from './stub-signals.js';
import { addressKey } from '../src/signal/subject.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.argv[2] ?? 4300);
const WORK = join(root, 'data', 'playground');
const SAMPLE_FILE = join(WORK, 'sample-listings.json');   // editor model (with onMarket)
const FIXTURE_FILE = join(WORK, 'fixture.json');           // what the generator's fixture adapter reads
const SECRET = randomBytes(24).toString('base64url');
const SQFT_PER_SQM = 10.7639104167;

// ---------- sample listings (made up, around downtown Hamilton) ----------
const C = { lat: 43.2557, lng: -79.8711 };
const at = (n, e) => ({ lat: +(C.lat + n / 111320).toFixed(6), lng: +(C.lng + e / (111320 * Math.cos((C.lat * Math.PI) / 180))).toFixed(6) });
const SEED = [
  { mls: 'X1001', board: 'Sample Board A', house: '123', street: 'Main Street West', pos: at(-150, -300), type: 'single_detached', price: 799000, beds: 3, baths: 2, sqft: 1650 },
  { mls: 'X1002', board: 'Sample Board A', house: '45', street: 'King Street East', unit: '1204', pos: at(120, 380), type: 'condo', price: 549000, beds: 2, baths: 2, sqft: 880 },
  { mls: 'C2002', board: 'Sample Board B', house: '45', street: 'King Street East', unit: '1204', pos: at(120, 380), type: 'condo', price: 549000, beds: 2, baths: 2, sqft: 880 },
  { mls: 'X1003', board: 'Sample Board A', house: '88', street: 'James Street South', unit: '305', pos: at(-420, 60), type: 'condo', price: 389900, beds: 1, baths: 1, sqft: 610 },
  { mls: 'X1004', board: 'Sample Board A', house: '12', street: 'Bay Street South', pos: at(-60, -620), type: 'townhouse', price: 689000, beds: 3, baths: 3, sqft: 1480 },
  { mls: 'X1005', board: 'Sample Board A', house: '200', street: 'Main Street East', pos: at(-90, 750), type: 'semi_detached', price: 619000, beds: 3, baths: 2, sqft: 1320 },
  { mls: 'X1006', board: 'Sample Board B', house: '9', street: 'Hughson Street North', pos: at(380, 120), type: 'duplex', price: 899000, beds: 5, baths: 3, sqft: 2400 },
  { mls: 'X1007', board: 'Sample Board A', house: '31', street: 'Caroline Street South', unit: '2', pos: at(-300, -480), type: 'condo', price: 2400, beds: 2, baths: 1, sqft: 820, lease: true },
  { mls: 'X1008', board: 'Sample Board A', house: '500', street: 'Upper James Street', pos: at(-2600, 250), type: 'single_detached', price: 729000, beds: 4, baths: 3, sqft: 1900 },
  { mls: 'X1009', board: 'Sample Board B', house: '77', street: 'Queen Street North', unit: '1204', pos: at(520, -700), type: 'condo', price: 459000, beds: 2, baths: 2, sqft: 900, status: 'conditional' },
];
const RAW = { active: 'For sale', conditional: 'Sold conditional', sold: 'Sold', terminated: 'Terminated', expired: 'Expired', suspended: 'Suspended' };

function seedListings() {
  return SEED.map((s) => {
    const address = { houseNumber: s.house, streetName: s.street, ...(s.unit && { addressLine2: s.unit }), city: 'Hamilton', province: 'ON', country: 'CA' };
    const status = s.status ?? 'active';
    return {
      onMarket: true,
      propertyKey: addressKey(address), listingKey: `${s.board}:${s.mls}`, mlsNumber: s.mls, board: s.board,
      address: { ...address, lat: s.pos.lat, lng: s.pos.lng }, coordinates: s.pos,
      listingStatus: status, listingStatusRaw: RAW[status], transactionType: s.lease ? 'lease' : 'sale',
      listPrice: s.price, propertyType: s.type, floorAreaSqft: s.sqft, floorAreaSqm: Math.round(s.sqft / SQFT_PER_SQM),
      bedrooms: s.beds, bathrooms: s.baths, description: `SAMPLE DATA. ${s.beds}-bedroom ${s.type.replace('_', ' ')} in downtown Hamilton.`,
      photoCount: 12, photoUrls: [], listedAt: '2026-11-20T15:00:00.000Z',
      listingAgent: { name: 'Sample Agent', brokerageName: s.board === 'Sample Board B' ? 'Example Homes Realty' : 'Sample Realty Inc.' },
    };
  });
}
const readJson = (f, fb) => { try { return JSON.parse(readFileSync(f, 'utf8')); } catch { return fb; } };
function writeSamples(listings) {
  writeFileSync(SAMPLE_FILE, JSON.stringify(listings, null, 1));
  writeFileSync(FIXTURE_FILE, JSON.stringify(listings.filter((l) => l.onMarket).map(({ onMarket, ...l }) => l), null, 1));
}

// ---------- Worthington stand-in ----------
const stub = createSignalsStub();
const feed = []; // every /signals answer, newest last
let worthingtonMode = 'normal';
stub.override = () => {
  if (worthingtonMode === 'unavailable') return { http: 503, body: { error: 'Signal could not be queued' } };
  if (worthingtonMode === 'rejected') return { http: 401, body: { error: 'Unauthorized' } };
  return undefined;
};
stub.onSignal = (r, sig, reqBody) => {
  const entry = { at: new Date().toISOString(), status: r.http, body: r.body, contractId: reqBody?.contractId, sourceId: reqBody?.sourceId, subject: reqBody?.subject };
  if (r.http === 201 && sig) Object.assign(entry, { signalId: sig.signalId, request: { ...sig.request, content: { ...sig.request.content, body: undefined } }, envelope: sig.envelope });
  feed.push(entry);
  if (feed.length > 1000) feed.shift();
};
const freePort = () => new Promise((r) => { const s = netServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => r(port)); }); });
const stubPort = await freePort();
await new Promise((r) => stub.listen(stubPort, '127.0.0.1', r));

// ---------- the generator (child process) ----------
// Live realtor.ca by default; `npm run playground -- --sample` uses the editable made-up listings.
const START_LIVE = !process.argv.includes('--sample');
const LIVE = { cacheMinutes: 10, maxListingsPerRun: 1000 };
const MODE_FILE = join(WORK, 'mode.json');
const gen = { child: null, port: null, live: START_LIVE, logs: [], startedAt: null, exited: null };
let seq = 0;
// Per-watch run progress, read from the generator's own structured log lines.
const runs = {}; // contractId -> { startedAt, finishedAt, phase, stats, failure }
function pushLog(line) {
  let obj; try { obj = JSON.parse(line); } catch { obj = { at: new Date().toISOString(), level: 'info', msg: line }; }
  gen.logs.push(obj); if (gen.logs.length > 400) gen.logs.shift();
  const id = obj.contractId;
  if (!id) return;
  const r = (runs[id] ??= {});
  if (obj.msg === 'scrape start') Object.assign(r, { startedAt: obj.at, finishedAt: null, phase: 'reading', failure: null });
  else if (obj.msg === 'submit' && r.phase === 'reading') r.phase = 'sending';
  else if (obj.msg === 'scrape success') {
    const { at, level, msg, contractId, ...stats } = obj;
    Object.assign(r, { finishedAt: at, phase: 'done', stats });
  } else if (obj.msg === 'scrape failure') Object.assign(r, { finishedAt: obj.at, phase: 'failed', failure: obj.reason });
}
async function startGenerator() {
  gen.port = await freePort();
  const env = {
    ...process.env, PORT: String(gen.port), SIGNAL_GENERATOR_ASSIGN_SECRET: SECRET, API_BASE_URL: `http://127.0.0.1:${stubPort}`,
    GENERATOR_WATCH_FILE: join(WORK, 'watches.json'), GENERATOR_SNAPSHOT_DIR: join(WORK, 'snaps'), GEOCODER: 'none',
    MLS_CACHE_TTL_MS: gen.live ? String(LIVE.cacheMinutes * 60e3) : '0',
  };
  if (gen.live) {
    delete env.MLS_FIXTURE_FILE; env.MLS_DEFAULT_ADAPTER = 'realtor_ca';
    // Typed addresses are geocoded (OpenStreetMap Nominatim, 1 request/s); generic UA, no personal details.
    env.GEOCODER = 'nominatim'; env.GEOCODER_USER_AGENT = 'mls-signal-generator-playground/0.1';
    // Cost guard: one Apify run of at most 1,000 listings per read (~$0.80). A fuller area reads as
    // incomplete (no signals, retried) rather than being tiled into several paid runs.
    env.REALTOR_CA_MAX_LISTINGS = String(LIVE.maxListingsPerRun); env.REALTOR_CA_MAX_SPLITS = '0';
  } else { env.MLS_FIXTURE_FILE = FIXTURE_FILE; env.MLS_DEFAULT_ADAPTER = 'fixture'; }
  writeFileSync(MODE_FILE, JSON.stringify({ live: gen.live }));
  const child = spawn(process.execPath, ['src/signal/index.js'], { cwd: root, env, stdio: ['ignore', 'ignore', 'pipe'] });
  gen.child = child; gen.startedAt = new Date().toISOString(); gen.exited = null;
  let buf = '';
  child.stderr.on('data', (d) => { buf += d; const lines = buf.split('\n'); buf = lines.pop(); lines.filter(Boolean).forEach(pushLog); });
  child.on('exit', (code) => { if (gen.child === child) { gen.exited = code; pushLog(JSON.stringify({ at: new Date().toISOString(), level: code ? 'error' : 'info', msg: `generator exited (code ${code})` })); } });
  for (let i = 0; i < 50; i++) {
    try { if ((await (await fetch(`http://127.0.0.1:${gen.port}/health`)).json()).ok) return true; } catch { /* starting */ }
    if (gen.exited != null) return false;
    await new Promise((r) => setTimeout(r, 100));
  }
  return false;
}
async function stopGenerator() {
  const c = gen.child; gen.child = null;
  if (c && c.exitCode == null) { c.kill(); await new Promise((r) => { c.once('exit', r); setTimeout(r, 2000); }); }
}
async function reset(live) {
  await stopGenerator();
  rmSync(WORK, { recursive: true, force: true });
  mkdirSync(WORK, { recursive: true });
  writeSamples(seedListings());
  feed.length = 0; stub.received.length = 0; gen.logs = []; seq = 0;
  for (const k of Object.keys(runs)) delete runs[k];
  gen.live = !!live;
  return startGenerator();
}

async function callGenerator(path, body) {
  const res = await fetch(`http://127.0.0.1:${gen.port}${path}`, { method: 'POST', headers: { Authorization: `Bearer ${SECRET}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return { status: res.status, body: await res.json().catch(() => null) };
}

/** Live mode: every listing the generator has read (from its shared source cache), for the map. */
function liveListings() {
  const dir = join(WORK, 'snaps', 'cache');
  if (!existsSync(dir)) return [];
  const byKey = new Map();
  for (const f of readdirSync(dir)) {
    const hit = readJson(join(dir, f), null);
    for (const l of hit?.page?.listings ?? []) byKey.set(l.listingKey, l);
  }
  return [...byKey.values()].slice(0, 3000).map(({ description, photoUrls, raw, listingAgent, ...l }) => l);
}

function watches() {
  const all = readJson(join(WORK, 'watches.json'), { watches: {} }).watches ?? {};
  return Object.values(all).map(({ credential, ...w }) => ({
    ...w,
    status: w.expiresAt && Date.parse(w.expiresAt) <= Date.now() ? 'expired' : w.status,
    signals: feed.filter((f) => f.status === 201 && f.request?.contractId === w.contractId).length,
    run: runs[w.contractId] ? {
      ...runs[w.contractId],
      sentThisRun: runs[w.contractId].startedAt ? feed.filter((f) => f.status === 201 && f.request?.contractId === w.contractId && f.at >= runs[w.contractId].startedAt).length : 0,
    } : null,
  })).sort((a, b) => String(a.acceptedAt).localeCompare(String(b.acceptedAt)));
}

// ---------- HTTP ----------
const page = () => readFileSync(join(root, 'scripts', 'playground.html'));
const readBody = async (req) => { const chunks = []; for await (const c of req) chunks.push(c); try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { return {}; } };
const send = (res, code, body, type = 'application/json') => { res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store' }); res.end(type === 'application/json' ? JSON.stringify(body) : body); };

createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  try {
    if (req.method === 'GET' && url.pathname === '/') return send(res, 200, page(), 'text/html; charset=utf-8');
    if (req.method === 'GET' && url.pathname === '/api/state') {
      let healthy = false;
      try { healthy = !!gen.child && (await (await fetch(`http://127.0.0.1:${gen.port}/health`, { signal: AbortSignal.timeout(800) })).json()).ok; } catch { /* down */ }
      return send(res, 200, {
        generator: { healthy, live: gen.live, startedAt: gen.startedAt, exited: gen.exited },
        worthingtonMode, watches: watches(), feed: feed.slice(-300),
        listings: gen.live ? null : readJson(SAMPLE_FILE, []), liveListings: gen.live ? liveListings() : null, liveInfo: LIVE,
        logs: gen.logs.slice(-120),
      });
    }
    if (req.method !== 'POST') return send(res, 404, { error: 'not found' });
    const body = await readBody(req);
    switch (url.pathname) {
      case '/api/assign': {
        const n = ++seq;
        const payload = { ...body, contractId: body.contractId?.trim() || `watch-${n}`, userId: body.userId?.trim() || 'playground-user', credential: `cred-${randomBytes(9).toString('base64url')}` };
        return send(res, 200, { request: { ...payload, credential: '(hidden)' }, ...(await callGenerator('/assign', payload)) });
      }
      case '/api/scrape': case '/api/pause': case '/api/resume': case '/api/revoke': case '/api/messages':
        return send(res, 200, await callGenerator(url.pathname.slice(4), body));
      case '/api/listings': {
        if (!Array.isArray(body.listings)) return send(res, 400, { error: 'listings must be an array' });
        writeSamples(body.listings);
        return send(res, 200, { saved: body.listings.length });
      }
      case '/api/listings/reset': writeSamples(seedListings()); return send(res, 200, { saved: SEED.length });
      case '/api/worthington': worthingtonMode = ['normal', 'unavailable', 'rejected'].includes(body.mode) ? body.mode : 'normal'; return send(res, 200, { worthingtonMode });
      case '/api/reset': return send(res, 200, { ok: await reset(!!body.live) });
      default: return send(res, 404, { error: 'not found' });
    }
  } catch (e) { return send(res, 500, { error: e.message }); }
}).listen(PORT, async () => {
  mkdirSync(WORK, { recursive: true });
  // Watches made against sample listings must not be diffed against live ones (and vice versa).
  const prev = readJson(MODE_FILE, null);
  if (prev && prev.live !== gen.live) await reset(gen.live);
  else { if (!existsSync(SAMPLE_FILE)) writeSamples(seedListings()); await startGenerator(); }
  console.log(`Generator playground on http://localhost:${PORT}`);
});

for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, async () => { await stopGenerator(); process.exit(0); });
