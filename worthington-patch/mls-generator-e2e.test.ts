// End to end, in process: Worthington's real admin routes, POST /signals, HTTP gateway and expiry
// use case, against the real MLS generator process (fixture adapter). In-memory repositories.
// Copy to src/__tests__/ in Worthington and run with MLS_GENERATOR_DIR set (see README.md).
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express, { type NextFunction, type Request, type Response } from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ListingSignalProcessor,
  MemorySignalContractRepository,
  SignalProcessorRegistry,
  expireDueSignalContracts,
  type QueueGateway,
  type SignalRecord,
  type SignalRepository,
} from '@project/application';
import type { UserDocument } from '@project/domain';
import { HttpSignalGeneratorGateway } from '../../infrastructure/src/generators/HttpSignalGeneratorGateway';
import { createAdminSignalGeneratorRoutes } from '../api/routes/admin-signal-generators';
import { createSignalsRoutes } from '../api/routes/signals';

// The generator repo (hasini2k8/Worthington-MLS-signal-generator), checked out next to Worthington by default.
const GEN = process.env.MLS_GENERATOR_DIR ?? join(process.cwd(), '..', 'Worthington-MLS-signal-generator');
const SECRET = 'e2e-mls-assign-secret-0123456789abcdef';
const GEN_PORT = 8911;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Posted = { auth: string; body: Record<string, unknown>; status: number };
const posted: Posted[] = [];
const stored = new Map<string, SignalRecord>();
const contracts = new MemorySignalContractRepository();
let assignCalls = 0;

function signalRepository(): SignalRepository {
  const key = (u: string, t: string, id: string) => `${u}|${t}|${id}`;
  return {
    async insert(row) {
      const k = key(row.userId, row.sourceType, row.sourceId);
      if (stored.has(k)) return { conflict: true };
      const rec = { ...row, signalId: `sig-${stored.size + 1}`, interactionId: null, jobId: null, resolution: null, rejectedStage: null, rejectedReason: null } as unknown as SignalRecord;
      stored.set(k, rec);
      return { inserted: rec };
    },
    async findBySource(userId: string, sourceType: string, sourceId: string) { return stored.get(key(userId, sourceType, sourceId)) ?? null; },
    async findById() { return null; },
    async markQueued(_userId: string, signalId: string, jobId: string) { for (const r of stored.values()) if (r.signalId === signalId) Object.assign(r, { jobId, status: "queued" }); },
    async markAccepted() {}, async markRejected() {},
    async createInteraction() { return { interactionId: 'i-1' }; },
    async countInteractions() { return 0; },
    async setInteractionParty() {}, async interactionTone() { return null; }, async setInteractionTone() {},
    async replaceInteractionStakeholders() {},
  } as unknown as SignalRepository;
}
const queue: QueueGateway = { async enqueue(_n, _d, o) { return o?.jobId ?? 'job'; }, async enqueueBulk() { return []; } } as QueueGateway;
const realtor = { id: 'user-1', role: 'user' } as UserDocument;
const admin = { id: 'admin-1', role: 'superuser' } as UserDocument;

let server: ReturnType<express.Express['listen']>;
let base = '';
let gen: ChildProcess | null = null;
let gateway: HttpSignalGeneratorGateway;

async function startGenerator(dir: string) {
  gen = spawn(process.execPath, ['src/signal/index.js'], { cwd: GEN, stdio: 'ignore', env: { ...process.env,
    PORT: String(GEN_PORT), SIGNAL_GENERATOR_ASSIGN_SECRET: SECRET, API_BASE_URL: base, MLS_DEFAULT_ADAPTER: 'fixture',
    MLS_FIXTURE_FILE: join(GEN, 'samples/mls-fixture.json'), MLS_CACHE_TTL_MS: '0', GEOCODER: 'none',
    GENERATOR_WATCH_FILE: join(dir, 'w.json'), GENERATOR_SNAPSHOT_DIR: join(dir, 's') } });
  for (let i = 0; i < 75; i++) {
    try { if ((await (await fetch(`http://127.0.0.1:${GEN_PORT}/health`)).json()).ok) return; } catch { /* starting */ }
    await sleep(200);
  }
  throw new Error('generator did not start');
}
const metrics = async () => (await (await fetch(`http://127.0.0.1:${GEN_PORT}/metrics`, { headers: { authorization: `Bearer ${SECRET}` } })).json()) as { watches: Record<string, number> };

async function adminCall(method: 'GET' | 'POST' | 'DELETE', path: string, body?: unknown) {
  const res = await fetch(`${base}/admin${path}`, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}
async function replay(p: Posted, patch: (b: Record<string, any>) => Record<string, unknown> = (b) => b) {
  const res = await fetch(`${base}/signals`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: p.auth }, body: JSON.stringify(patch(structuredClone(p.body))) });
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}
async function waitFor<T>(fn: () => T | undefined, ms = 15000): Promise<T> {
  for (let t = 0; t < ms; t += 100) { const v = fn(); if (v) return v; await sleep(100); }
  throw new Error('timed out');
}

const address = { kind: 'property_address', provider: 'mls', address: { houseNumber: '123', streetName: 'Main St W', city: 'Hamilton', province: 'ON', country: 'CA' } };
const circle = { kind: 'neighbourhood', provider: 'mls', centre: { lat: 43.2557, lng: -79.8711 }, radiusMeters: 1500 };

beforeAll(async () => {
  const app = express();
  app.use(express.json({ limit: '2mb' }));
  const signals = createSignalsRoutes({
    signalRepository: signalRepository(), queueGateway: queue,
    signalProcessors: new SignalProcessorRegistry({ raw: { signalType: "raw" } as never, email: { signalType: "email" } as never, linkedin: { signalType: "linkedin" } as never, listing: new ListingSignalProcessor() }),
    signalContractRepository: contracts, userRepository: { findById: async (id: string) => (id === 'user-1' ? realtor : null) },
  } as never);
  app.use('/signals', (req: Request, res: Response, next: NextFunction) => {
    const auth = String(req.headers.authorization ?? '');
    (req as any).signalCredential = auth.replace(/^Bearer /, '');
    const json = res.json.bind(res);
    res.json = (b: unknown) => { if (!req.headers['x-replay']) posted.push({ auth, body: req.body, status: res.statusCode }); return json(b); };
    next();
  }, signals);
  gateway = new HttpSignalGeneratorGateway({ baseUrl: `http://127.0.0.1:${GEN_PORT}`, assignSecret: SECRET });
  const counting = Object.assign(Object.create(gateway), { assign: (i: never) => { assignCalls++; return gateway.assign(i); } });
  app.use('/admin', (req: Request, _res: Response, next: NextFunction) => { (req as any).user = admin; next(); },
    createAdminSignalGeneratorRoutes({ userRepository: { findById: async (id: string) => (id === 'user-1' ? realtor : null) } as never, signalContractRepository: contracts, mlsSignalGeneratorGateway: counting }));
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  await startGenerator(mkdtempSync(join(tmpdir(), 'wth-e2e-')));
}, 30000);
afterAll(() => { gen?.kill(); server?.close(); });

describe('MLS generator end to end against Worthington', () => {
  let addressId = '';
  let circleId = '';

  it('1. hires an address watch: Worthington active, generator watching', async () => {
    const res = await adminCall('POST', '/users/user-1/signal-generators', { generator: 'mls', subject: address, binding: { propertyId: 'prop-1' } });
    expect(res.status).toBe(200);
    expect(res.body.contract).toMatchObject({ status: 'active', generator: 'mls', accountId: null });
    addressId = res.body.contract.contractId;
    expect((await metrics()).watches['property_address:active']).toBe(1);
  });

  it('2. the same subject again: 200 accepted, generator not called', async () => {
    const res = await adminCall('POST', '/users/user-1/signal-generators', { generator: 'mls', subject: { ...address, address: { ...address.address, streetName: 'main st w' } }, binding: { propertyId: 'prop-1' } });
    expect(res.status).toBe(200);
    expect(res.body.contract.contractId).toBe(addressId);
    expect(assignCalls).toBe(1);
  });

  it('3. invalid hires: 400, generator not called', async () => {
    for (const body of [
      { generator: 'mls', subject: { ...circle, radiusMeters: 3001 } },
      { generator: 'mls', subject: circle, expiresAt: '2020-01-01T00:00:00Z' },
      { generator: 'mls', subject: circle, binding: { propertyId: 'prop-1' } },
    ]) expect((await adminCall('POST', '/users/user-1/signal-generators', body)).status).toBe(400);
    expect(assignCalls).toBe(1);
  });

  it('4. first scrape: a property_baseline listing signal reaches POST /signals and is queued; a repeat is a duplicate', async () => {
    expect((await adminCall('POST', `/users/user-1/signal-generators/${addressId}/scrape`, {})).status).toBe(200);
    const first = await waitFor(() => posted.find((p) => p.body.contractId === addressId));
    expect(first.status).toBe(201);
    expect(first.body).toMatchObject({ signalType: 'listing', sourceType: 'mls', content: { propertyId: 'prop-1' } });
    const env = JSON.parse((first.body.content as any).body);
    expect(env).toMatchObject({ schema: 'worthington.mls_signal.v1', eventType: 'property_baseline' });
    const again = await replay(first);
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ status: "duplicate" });
  });

  it('5. an MLS signal sent as email: 400; a malformed envelope: 422 with a listing reason', async () => {
    const first = posted.find((p) => p.body.contractId === addressId)!;
    expect((await replay(first, (b) => ({ ...b, sourceId: b.sourceId + 'x', signalType: 'email' }))).status).toBe(400);
    const bad = await replay(first, (b) => ({ ...b, sourceId: b.sourceId + 'y', content: { ...b.content, body: JSON.stringify({ schema: 'nope' }) } }));
    expect(bad.status).toBe(422);
    expect(bad.body.message).toMatch(/listing envelope is invalid/);
  });

  it('6. pause, scrape refused, resume', async () => {
    const paused = await adminCall('POST', `/users/user-1/signal-generators/${addressId}/pause`);
    expect(paused).toMatchObject({ status: 200, body: { contract: { status: 'paused', accountId: null } } });
    expect((await metrics()).watches['property_address:paused']).toBe(1);
    expect((await adminCall('POST', `/users/user-1/signal-generators/${addressId}/scrape`, {})).status).toBe(400);
    const first = posted.find((p) => p.body.contractId === addressId)!;
    expect((await replay(first, (b) => ({ ...b, sourceId: b.sourceId + 'p' }))).status).toBe(401);
    const resumed = await adminCall('POST', `/users/user-1/signal-generators/${addressId}/resume`);
    expect(resumed).toMatchObject({ status: 200, body: { contract: { status: 'active' } } });
  });

  it('7. expiry: after expiresAt the row is expired, the hash replaced, the generator revoked, and submits are 401', async () => {
    const res = await adminCall('POST', '/users/user-1/signal-generators', { generator: 'mls', subject: circle, expiresAt: new Date(Date.now() + 4000).toISOString() });
    expect(res.status).toBe(200);
    circleId = res.body.contract.contractId;
    expect((await adminCall('POST', `/users/user-1/signal-generators/${circleId}/scrape`, {})).status).toBe(200);
    const captured = await waitFor(() => posted.find((p) => p.body.contractId === circleId && p.status === 201));
    const hashBefore = (await contracts.findById(circleId))!.credentialHash;
    await sleep(Math.max(0, new Date(res.body.contract.expiresAt).getTime() - Date.now() + 200));
    const revokedIds: string[] = [];
    const revoking = { revoke: (id: string) => { revokedIds.push(id); return gateway.revoke(id); } };
    const expired = await expireDueSignalContracts({ signalContractRepository: contracts, gatewayFor: () => revoking }, new Date());
    expect(revokedIds).toEqual([circleId]);
    expect(expired.map((c) => c.contractId)).toEqual([circleId]);
    const row = (await contracts.findById(circleId))!;
    expect(row.status).toBe('expired');
    expect(row.credentialHash).not.toBe(hashBefore);
    // The generator also expires the watch on its own clock, and its revoke keeps an expired watch expired.
    const watches = (await metrics()).watches;
    expect(watches['neighbourhood:expired']).toBe(1);
    expect(watches['neighbourhood:active']).toBeUndefined();
    expect((await replay(captured, (b) => ({ ...b, sourceId: b.sourceId + 'e' }))).status).toBe(401);
    expect((await adminCall('POST', `/users/user-1/signal-generators/${circleId}/pause`)).status).toBe(400);
  });

  it('8. revoke: revoked, later submits 401; an expired row stays expired', async () => {
    const first = posted.find((p) => p.body.contractId === addressId)!;
    const res = await adminCall('DELETE', `/users/user-1/signal-generators/${addressId}`);
    expect(res.body.contract.status).toBe('revoked');
    expect((await replay(first, (b) => ({ ...b, sourceId: b.sourceId + 'r' }))).status).toBe(401);
    expect((await adminCall('DELETE', `/users/user-1/signal-generators/${circleId}`)).body.contract.status).toBe('expired');
  });

  it('9. with the generator stopped, pause answers 502 and the status is unchanged', async () => {
    const res = await adminCall('POST', '/users/user-1/signal-generators', { generator: 'mls', subject: { ...circle, radiusMeters: 900 } });
    const id = res.body.contract.contractId;
    gen?.kill(); gen = null;
    await sleep(300);
    const paused = await adminCall('POST', `/users/user-1/signal-generators/${id}/pause`);
    expect(paused).toEqual({ status: 502, body: { error: 'Failed to forward to signal generator' } });
    expect((await contracts.findById(id))!.status).toBe('active');
  });
});
