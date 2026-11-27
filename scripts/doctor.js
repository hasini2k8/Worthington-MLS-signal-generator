#!/usr/bin/env node
// Pre-flight check for a generator deployment. Prints every problem it finds and exits 1 if any
// check fails. Never prints secrets.   npm run doctor
import { mkdirSync, writeFileSync, rmSync, readFileSync, statSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { loadConfig } from '../src/signal/config.js';

try { process.loadEnvFile('.env'); } catch { /* optional */ }

const results = [];
const ok = (m) => results.push(['ok', m]);
const warn = (m) => results.push(['warn', m]);
const fail = (m) => results.push(['fail', m]);
const timeout = (ms) => AbortSignal.timeout(ms);

// 1. Runtime
const [maj, min] = process.versions.node.split('.').map(Number);
if (maj > 22 || (maj === 22 && min >= 13)) ok(`Node ${process.versions.node}`);
else fail(`Node ${process.versions.node}; need 22.13 or newer`);

// 2. Settings
const { config, errors, warnings } = loadConfig();
if (!errors.length) ok('settings are valid');
errors.forEach(fail);
warnings.forEach(warn);

// 3. Storage: both locations writable; watch file readable; permissions tight on POSIX
for (const [label, dir] of [['watch file folder', dirname(config.watchFile)], ['snapshot folder', config.snapshotDir]]) {
  try {
    mkdirSync(dir, { recursive: true });
    const probe = join(dir, `.doctor-${process.pid}`);
    writeFileSync(probe, 'ok'); rmSync(probe);
    ok(`${label} is writable (${dir})`);
  } catch (e) { fail(`${label} is not writable (${dir}): ${e.code ?? e.message}`); }
}
if (existsSync(config.watchFile)) {
  try {
    const watches = Object.values(JSON.parse(readFileSync(config.watchFile, 'utf8')).watches ?? {});
    const by = watches.reduce((m, w) => { const k = `${w.subject?.kind}/${w.status}`; m[k] = (m[k] ?? 0) + 1; return m; }, {});
    ok(`watch file has ${watches.length} watch(es)${watches.length ? `: ${Object.entries(by).map(([k, n]) => `${n} ${k}`).join(', ')}` : ''}`);
    const rejected = watches.filter((w) => w.credentialRejected).length;
    if (rejected) warn(`${rejected} watch(es) had their credential rejected by Worthington (401) and are not submitting`);
    if (process.platform !== 'win32' && (statSync(config.watchFile).mode & 0o077)) warn('watch file is readable by group/others; it holds contract credentials (chmod 600)');
  } catch (e) { fail(`watch file ${config.watchFile} is not readable JSON: ${e.message}`); }
} else ok('no watch file yet (created on first assign)');

// 4. Feed credential (only when the live adapter is in use)
if (config.defaultAdapter === 'realtor_ca' && config.realtorCa.hasToken) {
  const token = (process.env.REALTOR_CA_APIFY_TOKEN || process.env.APIFY_TOKEN || '').trim();
  try {
    const res = await fetch('https://api.apify.com/v2/users/me', { headers: { Authorization: `Bearer ${token}` }, signal: timeout(10000) });
    if (res.ok) ok('Apify accepts the feed credential');
    else if (res.status === 401 || res.status === 403) fail('Apify rejected the feed credential (401/403)');
    else warn(`Apify answered ${res.status}; could not confirm the credential`);
  } catch (e) { fail(`could not reach Apify: ${e.cause?.code ?? e.message}`); }
}

// 5. Worthington reachable (any HTTP answer from its origin counts; nothing is submitted)
if (config.apiBaseUrl) {
  try {
    const res = await fetch(config.apiBaseUrl, { method: 'GET', signal: timeout(10000) });
    ok(`Worthington origin answers (HTTP ${res.status})`);
  } catch (e) { fail(`cannot reach API_BASE_URL: ${e.cause?.code ?? e.message}`); }
}

// 6. Is a generator already running on this port?
try {
  const res = await fetch(`http://127.0.0.1:${config.port}/health`, { signal: timeout(2000) });
  const body = await res.json().catch(() => null);
  if (body?.ok) ok(`a generator is running on port ${config.port}`);
  else warn(`port ${config.port} answers, but not like a generator`);
} catch { ok(`port ${config.port} is free (generator not running)`); }

const icon = { ok: '✔', warn: '!', fail: '✖' };
for (const [k, m] of results) console.log(`${icon[k]} ${m}`);
const failed = results.filter(([k]) => k === 'fail').length;
console.log(failed ? `\n${failed} check(s) failed.` : '\nReady.');
process.exit(failed ? 1 : 0);
