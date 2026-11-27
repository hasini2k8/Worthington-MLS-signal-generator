// Generator-side storage (spec: Storage). Nothing here touches Worthington's database.
//   watch file      GENERATOR_WATCH_FILE   (0600)  contracts + plaintext credentials, no listing data
//   snapshot dir    GENERATOR_SNAPSHOT_DIR (0700)  per-contract last good snapshots, pending submits
//   snapshot dir/cache                             shared upstream query cache across contracts
import { mkdirSync, readFileSync, writeFileSync, renameSync, rmSync, existsSync, chmodSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createHash } from 'node:crypto';

const sha = (s) => createHash('sha256').update(s).digest('hex');

function writeJson(path, data, mode) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 1), { mode });
  renameSync(tmp, path);
  try { chmodSync(path, mode); } catch { /* not supported on every filesystem */ }
}

function readJson(path, fallback) {
  try { return JSON.parse(readFileSync(path, 'utf8')); } catch (e) {
    if (e.code === 'ENOENT') return fallback;
    throw e;
  }
}

export class Store {
  constructor({ watchFile = 'data/watches.json', snapshotDir = 'data/mls-snapshots', cacheTtlMs = 12 * 3600e3 } = {}) {
    this.watchFile = watchFile;
    this.snapshotDir = snapshotDir;
    this.cacheTtlMs = Math.min(cacheTtlMs, 7 * 86400e3); // never longer than the cadence
    mkdirSync(snapshotDir, { recursive: true, mode: 0o700 });
    try { chmodSync(snapshotDir, 0o700); } catch { /* ignore */ }
    this.watches = readJson(watchFile, { version: 1, watches: {} }).watches;
    for (const w of Object.values(this.watches)) w.scrapeRunning = false; // a crash leaves no lock behind
  }

  // ---------- watches ----------
  get(contractId) { return this.watches[contractId] ?? null; }
  all() { return Object.values(this.watches); }
  put(watch) { this.watches[watch.contractId] = watch; this.saveWatches(); }
  update(contractId, patch) {
    const w = this.watches[contractId];
    if (!w) return null;
    Object.assign(w, patch);
    this.saveWatches();
    return w;
  }
  saveWatches() {
    writeJson(this.watchFile, { version: 1, watches: this.watches }, 0o600);
  }
  /** Revoke / expiry: drop credential, due time and per-contract snapshots. Shared cache stays. */
  remove(contractId) {
    delete this.watches[contractId];
    this.saveWatches();
    this.removeSnapshot(contractId);
  }
  removeSnapshot(contractId) { rmSync(this.snapshotPath(contractId), { force: true }); }

  // ---------- per-contract snapshots ----------
  snapshotPath(contractId) { return join(this.snapshotDir, 'contracts', `${sha(contractId).slice(0, 32)}.json`); }
  emptySnapshot(contractId) {
    return { contractId, listings: {}, property: null, pending: {}, accepted: {} };
  }
  loadSnapshot(contractId) { return readJson(this.snapshotPath(contractId), null) ?? this.emptySnapshot(contractId); }
  saveSnapshot(contractId, snap) { writeJson(this.snapshotPath(contractId), snap, 0o600); }

  // ---------- shared upstream cache ----------
  cachePath(queryKey) { return join(this.snapshotDir, 'cache', `${sha(queryKey).slice(0, 32)}.json`); }
  getCached(queryKey, now = Date.now()) {
    const hit = readJson(this.cachePath(queryKey), null);
    return hit && now - hit.storedAt < this.cacheTtlMs ? hit.page : null;
  }
  putCached(queryKey, page, now = Date.now()) { writeJson(this.cachePath(queryKey), { storedAt: now, page }, 0o600); }
  hasCache(queryKey) { return existsSync(this.cachePath(queryKey)); }
}
