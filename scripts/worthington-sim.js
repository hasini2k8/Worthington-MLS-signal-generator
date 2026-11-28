#!/usr/bin/env node
// A local, in-memory copy of the Worthington side of the MLS contract, built from
// docs/worthington-mls-changes.md. It never talks to Worthington's real servers. It lets the real
// generator be tested end to end against a Worthington that already has the MLS changes:
//   admin hire / list / revoke, pause / resume / scrape / messages (forwarded to the generator),
//   POST /signals with credential, binding and listing-envelope checks, idempotency, and the
//   expiry job. Run alone:  node scripts/worthington-sim.js  (used by scripts/acceptance.js)
import { createServer } from 'node:http';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { validateSubject, validateBinding, validateExpiresAt, validateInterest, subjectKey } from '../src/signal/subject.js';
import { EVENT_TYPES } from '../src/signal/vocab.js';

const sha = (s) => createHash('sha256').update(s).digest('hex');
const BODY_CAP = 256 * 1024;
const LEFT_REASONS = ['off_market', 'outside_radius', 'outside_filters', 'not_found'];

/**
 * @param {{ generatorBaseUrl: string, assignSecret: string, adminToken?: string, users?: string[],
 *           expiryTickMs?: number, now?: () => number, log?: Function }} o
 */
export function createWorthingtonSim({ generatorBaseUrl, assignSecret, adminToken = 'sim-admin', users = ['user-1', 'user-2'],
  expiryTickMs = 1000, now = () => Date.now(), log = () => {}, onCredential = () => {} }) {
  const contracts = new Map(); // contractId -> row
  const signals = [];          // stored signal rows
  const gen = generatorBaseUrl.replace(/\/+$/, '');

  const publicRow = (c) => ({
    contractId: c.contractId, status: c.status, accountId: null, generator: 'mls', subject: c.subject, binding: c.binding,
    interest: c.interest, expiresAt: c.expiresAt, rejectedReason: c.rejectedReason ?? null, updatedAt: c.updatedAt,
  });
  const touch = (c, patch) => Object.assign(c, patch, { updatedAt: new Date(now()).toISOString() });
  const mint = () => { const cred = randomBytes(32).toString('base64url'); return { cred, hash: sha(cred) }; };
  const isExpired = (c) => c.expiresAt && Date.parse(c.expiresAt) <= now();

  /** Calls the generator with the assign secret. Returns { status, body } or { status: 0 } on a network error. */
  async function callGen(path, body) {
    try {
      const res = await fetch(`${gen}${path}`, { method: 'POST', headers: { Authorization: `Bearer ${assignSecret}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      return { status: res.status, body: await res.json().catch(() => null) };
    } catch { return { status: 0, body: null }; }
  }

  // ---------------------------------------------------------------- admin: hire
  async function hire(userId, b) {
    if (!users.includes(userId)) return [404, { error: 'User not found' }];
    if (b?.generator !== 'mls') return [400, { error: 'generator must be mls (mailbox hires are not part of this copy)' }];
    const s = validateSubject(b.subject, { hasProvider: () => true });
    if (!s.ok) return [400, { error: s.reason }];
    const bind = validateBinding(b.binding, s.subject.kind);
    if (!bind.ok) return [400, { error: bind.reason }];
    const exp = validateExpiresAt(b.expiresAt, now());
    if (!exp.ok) return [400, { error: exp.reason }];
    const intr = validateInterest(b.interest, s.subject.kind);
    if (!intr.ok) return [400, { error: intr.reason }];
    const key = subjectKey(s.subject);

    let row = [...contracts.values()].find((c) => c.userId === userId && c.subjectKey === key);
    if (row?.status === 'active' && !isExpired(row)) return [200, { assignStatus: 'accepted', contract: publicRow(row) }]; // generator not called
    if (row?.status === 'paused') return [409, { error: 'A paused contract already exists for this subject', contract: publicRow(row) }];
    const { cred, hash } = mint();
    if (row) touch(row, { status: 'pending', credentialHash: hash, subject: s.subject, binding: bind.binding, interest: intr.interest, expiresAt: exp.expiresAt, rejectedReason: null });
    else {
      row = touch({ contractId: randomUUID(), userId, generator: 'mls', subjectKey: key, subject: s.subject, binding: bind.binding,
        interest: intr.interest, expiresAt: exp.expiresAt, status: 'pending', credentialHash: hash }, {});
      contracts.set(row.contractId, row);
    }
    onCredential(row.contractId, cred); // test hook only: Worthington itself keeps just the hash
    const r = await callGen('/assign', { contractId: row.contractId, userId, credential: cred, subject: row.subject, binding: row.binding, interest: row.interest, ...(row.expiresAt && { expiresAt: row.expiresAt }) });
    if (r.status === 200 && r.body?.status === 'accepted') { touch(row, { status: 'active' }); return [200, { assignStatus: 'accepted', contract: publicRow(row) }]; }
    if (r.status === 200 && r.body?.status === 'rejected') {
      touch(row, { status: 'rejected', rejectedReason: r.body.reason ?? null, credentialHash: mint().hash });
      return [202, { assignStatus: 'rejected', contract: publicRow(row) }];
    }
    return [202, { assignStatus: 'pending', contract: publicRow(row) }];
  }

  // ---------------------------------------------------------------- admin: revoke / pause / resume / scrape / messages
  async function revoke(row) {
    await callGen('/revoke', { contractId: row.contractId }); // best effort: the row is revoked even if the generator is down
    touch(row, { status: row.status === 'expired' || isExpired(row) ? 'expired' : 'revoked', credentialHash: mint().hash });
    return [200, { contract: publicRow(row) }];
  }
  async function pauseResume(row, op) {
    if (isExpired(row)) return [400, { error: op === 'pause' ? 'Contract cannot be paused' : 'Contract cannot be resumed' }];
    if (op === 'pause' && !['active', 'paused'].includes(row.status)) return [400, { error: 'Contract cannot be paused' }];
    if (op === 'resume' && row.status !== 'paused') return [400, { error: 'Contract cannot be resumed' }];
    const r = await callGen(`/${op}`, { contractId: row.contractId });
    if (r.status === 0) return [502, { error: 'Failed to forward to signal generator' }]; // status unchanged
    const want = op === 'pause' ? 'paused' : 'active';
    if (r.status !== 200 || r.body?.status !== want) return [502, { error: 'Failed to forward to signal generator', generator: r.body }];
    touch(row, { status: want });
    return [200, { contract: { contractId: row.contractId, status: want, accountId: null, expiresAt: row.expiresAt } }];
  }
  async function scrape(row) {
    if (row.status !== 'active' || isExpired(row)) return [400, { error: 'Signal generator contract is not active' }];
    const r = await callGen('/scrape', { contractId: row.contractId });
    if (r.status === 202) return [202, { status: 'queued' }];
    if (r.status === 409) return [409, { error: 'A scrape is already running for this contract' }];
    return [r.status === 0 ? 502 : r.status, r.body ?? { error: 'Failed to forward to signal generator' }];
  }
  async function messages(row, listingId) {
    if (row.status !== 'active' || isExpired(row)) return [400, { error: 'Signal generator contract is not active' }];
    if (!listingId) return [400, { error: 'listingId is required' }];
    const r = await callGen('/messages', { contractId: row.contractId, listingId });
    if ((r.status === 200 || r.status === 201) && r.body?.contractId !== row.contractId) return [502, { error: 'generator answered without contractId' }];
    if ((r.status === 200 || r.status === 201) && r.body?.listingId !== listingId) return [502, { error: 'generator answered without listingId' }];
    return [r.status === 0 ? 502 : r.status, r.body];
  }

  // ---------------------------------------------------------------- POST /signals and the listing gate
  function listingGate(body, contractId) {
    let env;
    try { env = JSON.parse(body); } catch { return 'listing envelope is invalid: not JSON'; }
    if (env?.schema !== 'worthington.mls_signal.v1') return 'listing envelope is invalid: schema';
    if (env.tier !== 'third_party') return 'listing envelope is invalid: tier';
    if (!['low', 'normal'].includes(env.priority)) return 'listing envelope is invalid: priority';
    if (!EVENT_TYPES.includes(env.eventType)) return 'listing envelope is invalid: eventType';
    if (env.contract?.contractId !== contractId) return 'listing envelope is invalid: contract.contractId';
    if (!env.listing || typeof env.listing !== 'object') return 'listing envelope is invalid: listing';
    if (env.eventType === 'listing_removed' && !LEFT_REASONS.includes(env.leftReason)) return 'listing envelope is invalid: leftReason';
    return null;
  }
  function submit(auth, req) {
    const m = /^Bearer (.+)$/.exec(auth ?? '');
    const row = m && [...contracts.values()].find((c) => c.credentialHash === sha(m[1]));
    if (!row || row.status !== 'active' || isExpired(row)) return [401, { error: 'Unauthorized' }];
    if (req?.contractId !== row.contractId) return [400, { error: 'contractId does not match the credential' }];
    if (req.userId != null && req.userId !== row.userId) return [400, { error: 'userId does not match the credential' }];
    if (req.signalType !== 'listing') return [400, { error: 'signalType must be listing for an MLS contract' }];
    if (req.sourceType !== 'mls') return [400, { error: 'sourceType must be mls for an MLS contract' }];
    if (typeof req.sourceId !== 'string' || req.sourceId.length < 1 || req.sourceId.length > 512) return [400, { error: 'sourceId must be 1-512 characters' }];
    for (const k of ['subject', 'sender']) if (req[k] != null && (typeof req[k] !== 'string' || req[k].length > 500)) return [400, { error: `${k} is too long` }];
    if (typeof req.receivedAt !== 'string' || !/(Z|[+-]\d{2}:?\d{2})$/.test(req.receivedAt)) return [400, { error: 'receivedAt must be ISO-8601 with a timezone' }];
    const c = req.content;
    if (!c || typeof c.body !== 'string') return [400, { error: 'content.body is required' }];
    if (Buffer.byteLength(c.body) > BODY_CAP) return [400, { error: 'content.body is over 256 KB' }];
    for (const k of ['contactId', 'propertyId', 'opportunityId']) {
      if (!(k in c)) return [400, { error: `content.${k} is required (null when unbound)` }];
      const want = row.subject.kind === 'neighbourhood' ? null : (row.binding?.[k] ?? null);
      if (c[k] !== null && c[k] !== want) return [400, { error: `content.${k} does not match the binding` }];
    }
    const dup = signals.find((x) => x.userId === row.userId && x.sourceType === 'mls' && x.sourceId === req.sourceId);
    if (dup) return [200, { status: 'duplicate', signalId: dup.signalId }];
    const reason = listingGate(c.body, row.contractId);
    if (reason) return [422, { error: 'unresolved', message: reason }];
    const env = JSON.parse(c.body);
    const s = { signalId: randomUUID(), userId: row.userId, contractId: row.contractId, sourceType: 'mls', sourceId: req.sourceId, status: 'queued',
      eventType: env.eventType, priority: env.priority, subject: req.subject, address: c.address, propertyId: c.propertyId, envelope: env, receivedAt: req.receivedAt };
    signals.push(s);
    log('signal', { contractId: row.contractId, eventType: env.eventType, sourceId: req.sourceId });
    return [201, { signalId: s.signalId, status: 'queued' }];
  }

  // ---------------------------------------------------------------- expiry job
  const expiryTimer = setInterval(async () => {
    for (const row of contracts.values()) {
      if ((row.status === 'active' || row.status === 'paused') && isExpired(row)) {
        touch(row, { status: 'expired', credentialHash: mint().hash });
        await callGen('/revoke', { contractId: row.contractId });
        log('expired', { contractId: row.contractId });
      }
    }
  }, expiryTickMs);
  expiryTimer.unref?.();

  // ---------------------------------------------------------------- HTTP
  const readJson = (req) => new Promise((resolve) => {
    let s = ''; req.on('data', (d) => { s += d; }); req.on('end', () => { try { resolve(s ? JSON.parse(s) : {}); } catch { resolve(undefined); } });
  });
  const server = createServer(async (req, res) => {
    const send = (code, body) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
    const url = new URL(req.url, 'http://x');
    const p = url.pathname;
    try {
      if (req.method === 'GET' && p === '/health') return send(200, { status: 'ok' });
      const body = req.method === 'POST' ? await readJson(req) : {};
      if (body === undefined) return send(400, { error: 'Invalid JSON' });
      if (req.method === 'POST' && p === '/signals') return send(...submit(req.headers.authorization, body));
      // admin routes: a simple bearer token stands in for an admin session with administration.connections
      if (req.headers.authorization !== `Bearer ${adminToken}`) return send(403, { error: 'Forbidden' });
      if (req.method === 'GET' && p === '/admin/signals') return send(200, { signals: signals.map(({ envelope, ...s }) => s) });
      let m = /^\/admin\/users\/([^/]+)\/signal-generators$/.exec(p);
      if (m && req.method === 'POST') return send(...await hire(decodeURIComponent(m[1]), body));
      if (m && req.method === 'GET') return send(200, { accounts: [], contracts: [...contracts.values()].filter((c) => c.userId === decodeURIComponent(m[1])).map(publicRow) });
      m = /^\/admin\/users\/([^/]+)\/signal-generators\/([^/]+)(?:\/(pause|resume|scrape|messages))?$/.exec(p);
      if (m) {
        const row = contracts.get(decodeURIComponent(m[2]));
        if (!row || row.userId !== decodeURIComponent(m[1])) return send(404, { error: 'Contract not found' });
        if (!m[3] && req.method === 'DELETE') return send(...await revoke(row));
        if (m[3] === 'pause' || m[3] === 'resume') return send(...await pauseResume(row, m[3]));
        if (m[3] === 'scrape') return send(...await scrape(row));
        if (m[3] === 'messages') return send(...await messages(row, body.listingId));
      }
      return send(404, { error: 'Not found' });
    } catch (e) { return send(500, { error: e.message }); }
  });
  server.on('close', () => clearInterval(expiryTimer));
  return { server, contracts, signals, adminToken };
}

// Run standalone: node scripts/worthington-sim.js
if (process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/').split('/').pop())) {
  const port = Number(process.env.PORT ?? 8890);
  const sim = createWorthingtonSim({
    generatorBaseUrl: process.env.SIGNAL_GENERATOR_BASE_URL ?? 'http://127.0.0.1:8791',
    assignSecret: process.env.SIGNAL_GENERATOR_ASSIGN_SECRET ?? '',
    adminToken: process.env.SIM_ADMIN_TOKEN ?? 'sim-admin',
    log: (msg, f) => console.error(JSON.stringify({ msg, ...f })),
  });
  sim.server.listen(port, () => console.error(`Worthington copy on http://127.0.0.1:${port} (admin token: Bearer ${sim.adminToken})`));
}
