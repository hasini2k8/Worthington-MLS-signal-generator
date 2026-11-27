#!/usr/bin/env node
// Local stand-in for Worthington's POST /signals, for building against before Worthington
// accepts listing / mls. Checks the MLS rules from the spec and logs one line per signal.
//   node scripts/stub-signals.js [port=8790]
import { createServer } from 'node:http';

export function createSignalsStub({ credentials = null } = {}) {
  const seen = new Map(); // `${credential}|mls|${sourceId}` -> signal
  const received = [];
  const err = (http, error) => ({ http, body: { error } });
  function handle(auth, body) {
    const cred = /^Bearer (.+)$/.exec(auth ?? '')?.[1];
    if (!cred || (credentials && !credentials.has(cred))) return err(401, 'Unauthorized');
    if (body.signalType !== 'listing') return err(400, 'signalType must be listing for an MLS contract');
    if (body.sourceType !== 'mls') return err(400, 'sourceType must be mls');
    if ('userId' in body || 'handle' in body) return err(400, 'userId and handle are not accepted');
    if (!body.contractId || !body.sourceId || body.sourceId.length > 512) return err(400, 'contractId and sourceId are required');
    if (!/(Z|[+-]\d{2}:?\d{2})$/.test(body.receivedAt ?? '')) return err(400, 'receivedAt must carry a timezone');
    if ((body.subject ?? '').length > 500 || (body.sender ?? '').length > 500) return err(400, 'subject/sender too long');
    const raw = body.content?.body;
    if (typeof raw !== 'string' || Buffer.byteLength(raw) > 256 * 1024) return err(400, 'content.body must be a JSON string under 256 KB');
    let env;
    try { env = JSON.parse(raw); } catch { return { http: 422, body: { error: 'unresolved', message: 'listing envelope is invalid' } }; }
    if (env.schema !== 'worthington.mls_signal.v1' || env.tier !== 'third_party' || !['low', 'normal'].includes(env.priority)) {
      return { http: 422, body: { error: 'unresolved', message: 'listing envelope is invalid' } };
    }
    for (const k of ['contactId', 'propertyId', 'opportunityId']) {
      if (!(k in body.content)) return err(400, `content.${k} must be present`);
    }
    const key = `${cred}|mls|${body.sourceId}`;
    if (seen.has(key)) return { http: 200, body: { status: 'duplicate', signalId: seen.get(key).signalId } };
    const signal = { signalId: `sig-${seen.size + 1}`, credential: cred, request: body, envelope: env };
    seen.set(key, signal);
    received.push(signal);
    return { http: 201, body: { status: 'queued', signalId: signal.signalId } };
  }
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      let r; let body;
      if (req.method !== 'POST' || req.url !== '/signals') r = err(404, 'Not found');
      else {
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { body = null; }
        r = body ? (server.override?.(body) ?? handle(req.headers.authorization, body)) : err(400, 'Invalid JSON');
      }
      res.writeHead(r.http, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(r.body));
      server.onSignal?.(r, r.http === 201 ? received.at(-1) : null, body);
    });
  });
  server.received = received;
  return server;
}

if (import.meta.url === `file://${process.argv[1].replace(/\\/g, '/').replace(/^\/?/, '/')}` || process.argv[1]?.endsWith('stub-signals.js')) {
  const port = Number(process.argv[2] ?? 8790);
  const s = createSignalsStub();
  s.onSignal = (r, sig) => {
    if (r.http !== 201) return console.log(r.http, JSON.stringify(r.body));
    console.log(201, sig.envelope.eventType, sig.envelope.priority, sig.request.subject);
  };
  s.listen(port, () => console.log(`stub POST /signals on http://localhost:${port}/signals`));
}
