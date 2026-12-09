// HTTP surface of the MLS signal generator (Signal generator API + MLS extensions).
//   GET  /health                       no auth
//   POST /assign /revoke /scrape /messages /pause /resume /expiry   Bearer SIGNAL_GENERATOR_ASSIGN_SECRET
//   GET  /metrics                      Bearer SIGNAL_GENERATOR_ASSIGN_SECRET (generator-local, not used by Worthington)
import { createServer } from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';

const BODY_LIMIT = 1024 * 1024;

/** Constant-time compare (hashing first so lengths never leak). Empty secret is always 401. */
export function bearerOk(header, secret) {
  if (!secret) return false;
  const m = /^Bearer (.+)$/.exec(header ?? '');
  if (!m) return false;
  const a = createHash('sha256').update(m[1]).digest();
  const b = createHash('sha256').update(secret).digest();
  return timingSafeEqual(a, b);
}

/** radiusMeters written as 3.0 parses to 3; keep the source text so it is rejected as not-an-integer. */
const reviver = (key, value, ctx) => (key === 'radiusMeters' && typeof value === 'number' && /[.eE]/.test(ctx?.source ?? '') ? ctx.source : value);

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > BODY_LIMIT) { reject(Object.assign(new Error('too large'), { http: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text.trim()) return resolve({});
      try { resolve(JSON.parse(text, reviver)); } catch { reject(Object.assign(new Error('bad json'), { http: 400 })); }
    });
    req.on('error', reject);
  });
}

export function createHandler({ engine, assignSecret, log = () => {} }) {
  const routes = {
    async '/assign'(body) {
      return { http: 200, body: await engine.assign(body) };
    },
    async '/revoke'(body) {
      if (!body.contractId) return { http: 400, body: { error: 'contractId is required' } };
      return { http: 200, body: engine.revoke(String(body.contractId)) };
    },
    async '/pause'(body) {
      if (!body.contractId) return { http: 400, body: { error: 'contractId is required' } };
      return engine.pause(String(body.contractId));
    },
    async '/resume'(body) {
      if (!body.contractId) return { http: 400, body: { error: 'contractId is required' } };
      return engine.resume(String(body.contractId));
    },
    async '/expiry'(body) {
      if (!body.contractId) return { http: 400, body: { error: 'contractId is required' } };
      if (!('expiresAt' in body)) return { http: 400, body: { error: 'expiresAt is required (null clears it)' } };
      return engine.setExpiry(String(body.contractId), body.expiresAt);
    },
    async '/scrape'(body) {
      if (!body.contractId) return { http: 400, body: { error: 'contractId is required' } };
      if (body.participants !== undefined) return { http: 400, body: { error: 'participants is not valid for an MLS contract' } };
      // { contractId, days } from the mail-shaped admin client is accepted; days is ignored.
      const r = engine.startScrape(String(body.contractId), 'admin');
      if (r.state === 'missing') return { http: 404, body: { error: 'Contract is not watched' } };
      if (r.state === 'inactive') return { http: 400, body: { error: 'Contract is not active' } };
      if (r.state === 'busy') return { http: 409, body: { error: 'A scrape is already running for this contract' } };
      if (r.state === 'draining') return { http: 503, body: { error: 'Signal generator is shutting down' } };
      return { http: 202, body: { accepted: true } };
    },
    async '/messages'(body) {
      if (!body.contractId || !body.listingId) return { http: 400, body: { error: 'contractId and listingId are required' } };
      const w = engine.store.get(String(body.contractId));
      if (!w) return { http: 404, body: { error: 'Contract is not watched' } };
      engine.expireIfDue(w);
      if (!engine.isActive(w)) return { http: 400, body: { error: 'Contract is not active' } };
      return engine.submitOne(String(body.contractId), String(body.listingId));
    },
  };

  return async function handler(req, res) {
    const send = (http, body) => {
      res.writeHead(http, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    const path = new URL(req.url, 'http://x').pathname;
    try {
      if (req.method === 'GET' && path === '/health') return send(200, { ok: true });
      if (req.method === 'GET' && path === '/metrics') {
        if (!bearerOk(req.headers.authorization, assignSecret)) return send(401, { error: 'Unauthorized' });
        return send(200, engine.snapshotMetrics());
      }
      const route = req.method === 'POST' ? routes[path] : null;
      if (!route) return send(404, { error: 'Not found' });
      if (!bearerOk(req.headers.authorization, assignSecret)) return send(401, { error: 'Unauthorized' });
      let body;
      try { body = await readBody(req); } catch (e) {
        return send(e.http ?? 400, { error: e.http === 413 ? 'Body too large' : 'Invalid JSON' });
      }
      if (body === null || typeof body !== 'object' || Array.isArray(body)) body = {};
      const r = await route(body);
      return send(r.http, r.body);
    } catch (e) {
      log('error', 'route failed', { path, reason: e.message });
      return send(500, { error: 'Internal error' });
    }
  };
}

export function createHttpServer(opts) {
  return createServer(createHandler(opts));
}
