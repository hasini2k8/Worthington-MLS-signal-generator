#!/usr/bin/env node
// MLS scraper signal generator process. Start with: npm run generator  (check first: npm run doctor)
// Every setting is described in .env.example and validated in config.js.
import { Store } from './store.js';
import { Engine } from './engine.js';
import { createSubmitter } from './submit.js';
import { createHttpServer } from './server.js';
import { startScheduler } from './scheduler.js';
import { nullGeocoder, nominatimGeocoder, geocodioGeocoder } from './geo.js';
import { createRealtorCaAdapter } from './adapters/realtorCaApify.js';
import { createFixtureAdapter } from './adapters/fixture.js';
import { loadConfig } from './config.js';

try { process.loadEnvFile?.('.env'); } catch { /* optional */ }

function log(level, msg, fields = {}) {
  // contractId / listingKey / eventType only, never envelopes, credentials or feed keys.
  process.stderr.write(`${JSON.stringify({ at: new Date().toISOString(), level, msg, ...fields })}\n`);
}

const { config, errors, warnings } = loadConfig();
for (const w of warnings) log('warn', w);
if (errors.length) {
  for (const e of errors) log('error', e);
  log('error', 'not starting; fix the settings above (npm run doctor shows every check)');
  process.exit(1);
}

const adapters = new Map();
const realtorCa = createRealtorCaAdapter({ log, maxListings: config.realtorCa.maxListings, maxSplits: config.realtorCa.maxSplits });
adapters.set(realtorCa.id, realtorCa);
if (config.fixtureFile) { const f = createFixtureAdapter({ file: config.fixtureFile }); adapters.set(f.id, f); }

const geocoder = config.geocoder === 'nominatim' ? nominatimGeocoder({ userAgent: config.geocoderUserAgent })
  : config.geocoder === 'geocodio' ? geocodioGeocoder({ apiKey: config.geocodioApiKey })
    : nullGeocoder;
const store = new Store({ watchFile: config.watchFile, snapshotDir: config.snapshotDir, cacheTtlMs: config.cacheTtlMs });
const engine = new Engine({
  store, adapters, defaultAdapterId: config.defaultAdapter, geocoder, submit: createSubmitter({ apiBaseUrl: config.apiBaseUrl, timeoutMs: config.signalsTimeoutMs }), log,
  // Spec default: one signal per board listing. "true" sends one per home instead (see crosslist.js).
  mergeCrossListings: config.mergeCrossListings,
  maxInventory: config.maxInventory,
  inventoryPageSize: config.inventoryPageSize,
  inventoryPageIntervalMs: config.inventoryPageIntervalMs,
});
const server = createHttpServer({ engine, assignSecret: config.assignSecret, log });
server.listen(config.port, () => log('info', 'listening', {
  port: config.port, defaultAdapter: config.defaultAdapter, geocoder: geocoder.id, watches: store.all().length, mergeCrossListings: config.mergeCrossListings,
}));
const scheduler = startScheduler(engine);

// Graceful shutdown (docker stop, platform redeploys): stop taking work, let in-flight scrapes stop
// at the next listing boundary, persist, exit. Anything not yet accepted stays pending and is
// retried with the same sourceId after restart. A second signal exits at once.
let stopping = false;
async function shutdown(sig) {
  if (stopping) { log('warn', 'second signal, exiting now', { sig }); process.exit(1); }
  stopping = true;
  log('info', 'shutting down', { sig, scrapesInFlight: engine.running.size });
  scheduler.stop();
  engine.draining = true;
  server.close();
  const timer = setTimeout(() => { log('warn', 'shutdown timeout; exiting with scrapes in flight (they resume after restart)'); process.exit(0); }, config.shutdownTimeoutMs);
  timer.unref();
  await engine.idle();
  log('info', 'stopped cleanly');
  process.exit(0);
}
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => shutdown(sig));
