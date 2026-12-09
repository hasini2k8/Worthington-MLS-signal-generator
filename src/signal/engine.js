// Generator core: watch lifecycle, scraping, diffs, event choice and submits.
// The adapter only reads the source. Everything else (geocoding, lease filtering, the circle,
// interest, pause/expiry, the shared cache, POST /signals) lives here.
import { distanceMeters, nullGeocoder } from './geo.js';
import {
  validateSubject, validateBinding, validateExpiresAt, validateInterest, subjectKey, addressKey,
} from './subject.js';
import {
  diffSnapshots, diffCandidates, pickEvent, snapshotHash, changeKey, makeSourceId, canonicalJson,
} from './diff.js';
import { buildEnvelope, buildRequest } from './envelope.js';
import { OFF_MARKET, SQFT_PER_SQM } from './vocab.js';
import { AdapterError } from './adapters/errors.js';
import { mergeCrossListings, stableKeyFor } from './crosslist.js';

const DAY = 86400e3;
const FIRST_RUN_TYPES = new Set(['property_baseline', 'listing_inventory']);
const NO_PREVIOUS = new Set(['property_baseline', 'listing_inventory', 'listing_new']);
const FIRST_SEEN = ':first-seen';

/**
 * Spec: with no MLS number, listingKey is {propertyKey}:{listedAt or first-seen date}. Adapters
 * cannot know the first-seen date, so they end the key with ":first-seen" and the generator
 * fills in the date it first saw that property without an MLS number (kept in the snapshot).
 */
export function withFirstSeenKeys(listings, snap, observedAt) {
  snap.firstSeen ??= {};
  return listings.map((l) => {
    if (!l.listingKey?.endsWith(FIRST_SEEN)) return l;
    const day = (snap.firstSeen[l.propertyKey] ??= observedAt.slice(0, 10));
    return { ...l, listingKey: `${l.propertyKey}:${day}` };
  });
}

export function passesFilters(l, filters) {
  if (!filters) return true;
  if (filters.propertyTypes?.length && !filters.propertyTypes.includes(l.propertyType)) return false;
  const fa = filters.floorArea;
  if (fa) {
    const v = fa.unit === 'sqm'
      ? l.floorAreaSqm ?? (l.floorAreaSqft != null ? Math.round(l.floorAreaSqft / SQFT_PER_SQM) : null)
      : l.floorAreaSqft ?? (l.floorAreaSqm != null ? Math.round(l.floorAreaSqm * SQFT_PER_SQM) : null);
    if (v == null) return false; // unknown size cannot be shown to be in range
    if (fa.min != null && v < fa.min) return false;
    if (fa.max != null && v > fa.max) return false;
  }
  return true;
}

export class Engine {
  /**
   * @param {object} o
   * @param {import('./store.js').Store} o.store
   * @param {Map<string, object>} o.adapters  adapter id -> MlsProviderAdapter
   * @param {string} o.defaultAdapterId       used when subject.provider is "mls"
   * @param {(credential: string, request: object) => Promise<{status: number, body: any}>} o.submit
   */
  constructor(o) {
    Object.assign(this, {
      geocoder: nullGeocoder,
      cadenceMs: 7 * DAY,
      jitterMs: 3600e3,
      firstRunJitterMs: 120e3,
      backoffMs: [60e3, 300e3, 900e3, 3600e3],
      submitRetryMs: 900e3,
      maxConcurrent: 2,
      // Off by default: the spec sends one signal per listing, and a cross-board copy is its own
      // listing (own board + MLS number). MLS_MERGE_CROSS_LISTINGS=true turns merging on.
      mergeCrossListings: false,
      // Opening-inventory cap for very dense circles: 0 = no cap, which is what the contract says.
      maxInventory: 0,
      // Dense circles: the opening inventory goes out in pages of this many listings, one page per
      // run, with the next run inventoryPageIntervalMs later (the shared cache makes those re-reads
      // free). 0 = send it all in one run.
      inventoryPageSize: 100,
      inventoryPageIntervalMs: 600e3,
      baselineCapBytes: 200 * 1024,
      scrapeTimeoutMs: 45 * 60e3,
      now: () => Date.now(),
      random: Math.random,
      log: () => {},
    }, o);
    this.running = new Map();
    this.inflight = new Map();
    this.slots = 0;
    this.waiters = [];
    this.metrics = { submits: {}, source429: 0, skippedRemovals: 0, lastInventorySize: null, scrapes: { ok: 0, failed: 0 } };
  }

  iso(t = this.now()) { return new Date(t).toISOString(); }

  // ---------- adapters & status ----------
  adapterId(provider) { return provider === 'mls' ? this.defaultAdapterId : provider; }
  hasProvider(provider) { const id = this.adapterId(provider); return !!id && this.adapters.has(id); }
  adapterFor(w) { return this.adapters.get(this.adapterId(w.subject.provider)) ?? null; }
  isExpired(w) { return !!w.expiresAt && Date.parse(w.expiresAt) <= this.now(); }
  isActive(w) { return !!w && w.status === 'active' && !this.isExpired(w); }

  /**
   * The generator stops at expiresAt even before Worthington flips the row and revokes.
   * Spec (Storage): on expiry, delete the credential, due time and per-contract snapshots. The
   * row itself stays as a tombstone so pause/resume can answer "cannot be resumed" until revoke.
   */
  expireIfDue(w) {
    if (w && this.isExpired(w) && (w.status === 'active' || w.status === 'paused')) {
      this.store.update(w.contractId, { status: 'expired', expiredAt: this.iso(), credential: '', nextDueAt: null, pendingSourceIds: [] });
      this.store.removeSnapshot(w.contractId);
      this.log('info', 'expiry stop', { contractId: w.contractId });
    }
  }

  // ---------- lifecycle ----------
  async assign(body) {
    const id = body?.contractId;
    const existing = typeof id === 'string' && id ? this.store.get(id) : null;
    if (existing) this.expireIfDue(existing);
    // A live watch is never replaced. A tombstone (rejected, revoked or expired) is Worthington
    // reusing that row with a new credential: it is a new hire, including a new first run.
    if (existing && (existing.status === 'active' || existing.status === 'paused')) return { contractId: id, status: 'accepted' };
    if (existing) this.store.remove(id);
    const rej = (reason) => {
      // Remember the refusal so /pause and /resume can answer "cannot be paused" (spec), not 404.
      if (typeof id === 'string' && id) this.store.put(this.tombstone(id, 'rejected', { userId: typeof body?.userId === 'string' ? body.userId : null, rejectedReason: reason }));
      return { contractId: typeof id === 'string' ? id : null, status: 'rejected', reason };
    };
    if (typeof id !== 'string' || !id || typeof body.userId !== 'string' || !body.userId || !body.subject?.kind) return rej('invalid assign body');

    const s = validateSubject(body.subject, { hasProvider: (p) => this.hasProvider(p) });
    if (!s.ok) return rej(s.reason);
    const kind = s.subject.kind;
    const b = validateBinding(body.binding, kind);
    if (!b.ok) return rej(b.reason);
    const e = validateExpiresAt(body.expiresAt, this.now());
    if (!e.ok) return rej(e.reason);
    const i = validateInterest(body.interest, kind);
    if (!i.ok) return rej(i.reason);
    if (typeof body.credential !== 'string' || !body.credential) return rej('credential is required');

    let subject = s.subject;
    let geocodePending = false;
    if (kind === 'property_address') {
      const canonical = await this.geocode(subject.address);
      if (canonical) subject = { ...subject, address: canonical };
      else geocodePending = this.geocoder !== nullGeocoder;
    }
    const canonicalKey = subjectKey(subject);
    const clash = this.store.all().find((x) => x.userId === body.userId && x.contractId !== id && x.canonicalKey === canonicalKey
      && (x.status === 'active' || x.status === 'paused') && !this.isExpired(x));
    if (clash) return rej('equivalent subject already watched');

    this.store.put({
      contractId: id, userId: body.userId, credential: body.credential, subject, binding: b.binding,
      interest: i.interest, expiresAt: e.expiresAt, acceptedAt: this.iso(), status: 'active', pausedAt: null,
      nextDueAt: this.iso(this.now() + this.random() * this.firstRunJitterMs),
      lastSuccessAt: null, lastFailureAt: null, lastFailureReason: null, failureCount: 0,
      firstRunCompleted: false, ambiguousAddress: false, geocodePending, canonicalKey, credentialRejected: false,
    });
    this.log('info', 'assign', { contractId: id, kind, provider: subject.provider });
    return { contractId: id, status: 'accepted' };
  }

  async geocode(address) {
    const c = await this.geocoder.canonicalize(address).catch(() => null);
    if (!c?.houseNumber || !c?.streetName || !c?.city) return null;
    return { ...c, ...(address.addressLine2 && !c.addressLine2 && { addressLine2: address.addressLine2 }), ...(address.line && { line: address.line }) };
  }

  /** A row with no credential, due time or snapshots, kept only so later calls get the spec's answers. */
  tombstone(contractId, status, extra = {}) {
    return { contractId, status, credential: '', nextDueAt: null, pendingSourceIds: [], scrapeRunning: false, [`${status}At`]: this.iso(), ...extra };
  }

  /**
   * Spec: drop the credential, due time and per-contract snapshots (shared cache stays). The row is
   * kept as a "revoked" tombstone so /pause, /resume, /scrape and /messages answer 400, not 404. An
   * already expired watch stays "expired". A rejected tombstone is simply dropped.
   */
  revoke(contractId) {
    const w = this.store.get(contractId);
    if (w) {
      this.expireIfDue(w);
      this.store.removeSnapshot(contractId);
      if (w.status === 'active' || w.status === 'paused') {
        const { contractId: _, credential, ...rest } = w;
        this.store.put({ ...rest, ...this.tombstone(contractId, 'revoked') });
      } else if (w.status === 'rejected') this.store.remove(contractId);
      this.log('info', 'revoke', { contractId });
    }
    return { contractId, status: 'revoked' };
  }

  pause(contractId) {
    const w = this.store.get(contractId);
    if (!w) return { http: 404, body: { error: 'Contract is not watched' } };
    this.expireIfDue(w);
    if (w.status === 'paused') return { http: 200, body: { contractId, status: 'paused' } };
    if (w.status !== 'active') return { http: 400, body: { error: 'Contract cannot be paused' } };
    this.store.update(contractId, { status: 'paused', pausedAt: this.iso() });
    this.log('info', 'pause', { contractId });
    return { http: 200, body: { contractId, status: 'paused' } };
  }

  /**
   * Changes or clears expiresAt after hire (beyond the v1 contract, which only takes it on assign).
   * Allowed while active or paused; an expired, revoked or rejected watch cannot be changed.
   */
  setExpiry(contractId, expiresAt) {
    const w = this.store.get(contractId);
    if (!w) return { http: 404, body: { error: 'Contract is not watched' } };
    this.expireIfDue(w);
    const cur = this.store.get(contractId);
    if (cur.status !== 'active' && cur.status !== 'paused') return { http: 400, body: { error: 'Contract cannot be changed' } };
    const e = validateExpiresAt(expiresAt, this.now());
    if (!e.ok) return { http: 400, body: { error: e.reason } };
    this.store.update(contractId, { expiresAt: e.expiresAt });
    this.log('info', 'expiry changed', { contractId, expiresAt: e.expiresAt });
    return { http: 200, body: { contractId, status: cur.status, expiresAt: e.expiresAt } };
  }

  resume(contractId) {
    const w = this.store.get(contractId);
    if (!w) return { http: 404, body: { error: 'Contract is not watched' } };
    this.expireIfDue(w);
    if (w.status === 'active') return { http: 200, body: { contractId, status: 'active' } };
    if (w.status !== 'paused') return { http: 400, body: { error: 'Contract cannot be resumed' } };
    // No repeat of inventory / baseline; next scrape is due promptly.
    this.store.update(contractId, { status: 'active', pausedAt: null, nextDueAt: this.iso(this.now() + this.random() * this.firstRunJitterMs) });
    this.log('info', 'resume', { contractId });
    return { http: 200, body: { contractId, status: 'active' } };
  }

  // ---------- scrape lock & concurrency ----------
  async withSlot(fn) {
    while (this.slots >= this.maxConcurrent) await new Promise((r) => this.waiters.push(r));
    this.slots++;
    try { return await fn(); } finally { this.slots--; this.waiters.shift()?.(); }
  }

  /** @returns {{state: 'missing'|'inactive'|'busy'|'draining'|'started', promise?: Promise}} */
  startScrape(contractId, reason = 'cadence') {
    const w = this.store.get(contractId);
    if (!w) return { state: 'missing' };
    if (this.draining) return { state: 'draining' };
    this.expireIfDue(w);
    if (!this.isActive(w)) return { state: 'inactive' };
    if (this.running.has(contractId)) return { state: 'busy' };
    this.store.update(contractId, { scrapeRunning: true });
    const promise = this.withSlot(() => this.scrape(contractId, reason))
      .catch((e) => this.log('error', 'scrape crashed', { contractId, reason: e.message }))
      .finally(() => { this.running.delete(contractId); this.store.update(contractId, { scrapeRunning: false }); });
    this.running.set(contractId, promise);
    return { state: 'started', promise };
  }

  async idle() { while (this.running.size) await Promise.allSettled([...this.running.values()]); }

  // ---------- reading the source (shared cache) ----------
  queryKey(adapter, subject) {
    return subject.kind === 'property_address'
      ? `${adapter.id}|${addressKey(subject.address)}`
      : `${adapter.id}|nb|${subject.centre.lat.toFixed(5)}|${subject.centre.lng.toFixed(5)}|${subject.radiusMeters}`;
  }

  async read(adapter, subject) {
    const key = this.queryKey(adapter, subject);
    const cached = this.store.getCached(key, this.now());
    if (cached) return cached;
    if (this.inflight.has(key)) return this.inflight.get(key);
    const query = subject.kind === 'property_address'
      ? { kind: subject.kind, address: subject.address }
      : { kind: subject.kind, centre: subject.centre, radiusMeters: subject.radiusMeters, filters: subject.filters };
    const p = (async () => {
      const page = await adapter.findListings(query, { deadlineAt: new Date(Date.now() + this.scrapeTimeoutMs).toISOString() });
      if (page?.complete) this.store.putCached(key, page, this.now());
      return page;
    })().finally(() => this.inflight.delete(key));
    this.inflight.set(key, p);
    return p;
  }

  // ---------- one scrape ----------
  async scrape(contractId, reason) {
    let w = this.store.get(contractId);
    this.log('info', 'scrape start', { contractId, reason });
    const adapter = this.adapterFor(w);
    if (!adapter) return this.fail(w, new AdapterError('config', 'adapter is not loaded'));
    if (w.subject.kind === 'property_address' && w.geocodePending) {
      const canonical = await this.geocode(w.subject.address);
      if (canonical) w = this.store.update(contractId, { subject: { ...w.subject, address: canonical }, geocodePending: false, canonicalKey: addressKey(canonical) });
    }
    let page;
    try { page = await this.read(adapter, w.subject); } catch (e) { return this.fail(w, e); }
    if (!page || !page.complete) {
      if (Object.keys(this.store.loadSnapshot(contractId).listings).length) this.metrics.skippedRemovals++;
      return this.fail(w, new AdapterError('transient', `incomplete result${page?.warnings?.length ? `: ${page.warnings.join('; ')}` : ''}`));
    }
    w = this.store.get(contractId);
    if (!this.isActive(w)) return; // revoked, paused or expired while reading
    const r = await this.process(w, adapter, page);
    this.metrics.scrapes.ok++;
    const now = this.now();
    this.store.update(contractId, {
      lastSuccessAt: this.iso(now), failureCount: 0, lastFailureReason: null,
      // Anything left unsubmitted (failed, or cut short by pause/shutdown) is retried soon, not in 7 days.
      nextDueAt: this.iso(r.failures || r.counts.unsent ? now + this.submitRetryMs
        : r.counts.deferred ? now + this.inventoryPageIntervalMs
          : now + this.cadenceMs + this.random() * this.jitterMs),
      ...(r.firstRunDone && { firstRunCompleted: true }),
    });
    this.log('info', 'scrape success', { contractId, ...r.counts });
    return r.counts;
  }

  fail(w, err) {
    const n = (w.failureCount ?? 0) + 1;
    const base = this.backoffMs[Math.min(n - 1, this.backoffMs.length - 1)];
    const delay = Math.max(base, err.retryAfterMs ?? 0) * (1 + this.random() * 0.2);
    if (err.kind === 'rate_limited') this.metrics.source429++;
    this.metrics.scrapes.failed++;
    this.store.update(w.contractId, {
      failureCount: n, lastFailureAt: this.iso(), lastFailureReason: `${err.kind ?? 'error'}: ${String(err.message).slice(0, 300)}`,
      nextDueAt: this.iso(this.now() + delay),
    });
    this.log('warn', 'scrape failure', { contractId: w.contractId, kind: err.kind ?? 'error', reason: String(err.message).slice(0, 300) });
  }

  async process(w, adapter, page) {
    const id = w.contractId;
    const kind = w.subject.kind;
    const observedAt = this.iso();
    const snap = this.store.loadSnapshot(id);
    const sale = withFirstSeenKeys(page.listings.filter((l) => l.transactionType !== 'lease'), snap, observedAt);
    const leasesDropped = page.listings.length - sale.length;

    const outside = new Map();
    let inSet = sale;
    if (kind === 'neighbourhood') {
      inSet = [];
      for (const l of sale) {
        if (!l.coordinates || distanceMeters(w.subject.centre, l.coordinates) > w.subject.radiusMeters) outside.set(l.listingKey, 'outside_radius');
        else if (!passesFilters(l, w.subject.filters)) outside.set(l.listingKey, 'outside_filters');
        else inSet.push(l);
      }
    }
    inSet = [...new Map(inSet.map((l) => [l.listingKey, l])).values()];
    const boardCopies = inSet.length;
    if (this.mergeCrossListings) inSet = mergeCrossListings(inSet, snap, outside);
    const seen = new Set(inSet.map((l) => l.listingKey));
    const firstRun = !w.firstRunCompleted;

    // Optional hard cap (off by default; paging below usually suffices): a neighbourhood whose opening inventory
    // is larger than maxInventory sends nothing rather than a flood or a partial inventory. The
    // watch is flagged for staff to narrow, and the inventory goes out on a later run that fits.
    if (firstRun && kind === 'neighbourhood' && this.maxInventory > 0) {
      if (inSet.length > this.maxInventory) {
        this.store.update(id, { inventoryTooLarge: inSet.length });
        this.metrics.inventoryTooLarge = (this.metrics.inventoryTooLarge ?? 0) + 1;
        this.log('warn', 'inventory too large', { contractId: id, listings: inSet.length, cap: this.maxInventory });
        this.store.saveSnapshot(id, snap); // keeps first-seen dates only; no listing is marked sent
        return { counts: { seen: sale.length, leasesDropped, inSet: inSet.length, submitted: 0, duplicates: 0, skipped: inSet.length, failures: 0, unsent: 0 }, failures: 0, firstRunDone: false };
      }
      if (w.inventoryTooLarge) this.store.update(id, { inventoryTooLarge: null });
    }

    let ambiguous = !!w.ambiguousAddress;
    const units = [...new Set(inSet.map((l) => l.address?.addressLine2?.trim().toLowerCase()).filter(Boolean))];
    if (kind === 'property_address' && !w.subject.address.addressLine2 && units.length >= 2 && !ambiguous) {
      ambiguous = true;
      this.store.update(id, { ambiguousAddress: true });
      this.log('info', 'ambiguous address', { contractId: id, units });
    }

    const present = (l) => () => {
      const prev = snap.listings[l.listingKey];
      snap.listings[l.listingKey] = { snapshot: l, hash: snapshotHash(l), state: 'present', missCount: 0, firstSeenAt: prev?.firstSeenAt ?? observedAt, updatedAt: observedAt };
    };
    const removed = (key, leftReason) => () => Object.assign(snap.listings[key], { state: 'removed', removedAt: observedAt, leftReason });

    const items = [];
    const isPresent = (key) => snap.listings[key]?.state === 'present';

    // Address first run: one property_baseline, split only when the body cap requires it.
    if (firstRun && kind === 'property_address' && inSet.length && !snap.baselineAccepted) {
      const fresh = inSet.filter((l) => !isPresent(l.listingKey));
      const primary = inSet.find((l) => l.listingStatus === 'active') ?? inSet[0];
      const hash = snapshotHash({ keys: inSet.map((l) => snapshotHash(l)).sort().join() });
      const full = { firstRun: true, candidates: ['property_baseline'], listing: primary, relatedListings: inSet, hash, property: true,
        commit: () => { inSet.forEach((l) => present(l)()); snap.baselineAccepted = true; } };
      const size = Buffer.byteLength(JSON.stringify(buildEnvelope({ watch: w, eventType: 'property_baseline', observedAt, listing: primary, relatedListings: inSet, page, adapterId: adapter.id })));
      if (size <= this.baselineCapBytes) items.push(full);
      else {
        const thin = {
          propertyKey: primary.propertyKey, address: w.subject.address, coordinates: primary.coordinates,
          propertyType: primary.propertyType, listingKeys: inSet.map((l) => l.listingKey), units,
        };
        items.push({ firstRun: true, candidates: ['property_baseline'], listing: thin, relatedListings: [], hash, property: true, commit: () => { snap.baselineAccepted = true; } });
        for (const l of fresh) items.push({ firstRun: true, candidates: ['listing_inventory'], listing: l, commit: present(l) });
      }
    } else if (firstRun && kind === 'property_address' && snap.baselineAccepted) {
      // Retry of a split first run: only listings not yet accepted.
      for (const l of inSet) if (!isPresent(l.listingKey)) items.push({ firstRun: true, candidates: ['listing_inventory'], listing: l, commit: present(l) });
    }

    const missingNow = new Set(Object.keys(snap.listings).filter((k) => isPresent(k) && !seen.has(k)));
    for (const l of inSet) {
      const rec = snap.listings[l.listingKey];
      if (rec?.state === 'present') {
        rec.missCount = 0;
        const diff = diffSnapshots(rec.snapshot, l);
        if (diff.length) items.push({ candidates: diffCandidates(diff), listing: l, previous: rec.snapshot, diff, commit: present(l) });
        continue;
      }
      if (firstRun) {
        if (kind === 'neighbourhood') items.push({ firstRun: true, candidates: ['listing_inventory'], listing: l, commit: present(l) });
        continue; // address first run is covered by the baseline above
      }
      const prior = Object.entries(snap.listings).find(([k, r]) => k !== l.listingKey && r.snapshot.propertyKey === l.propertyKey
        && (r.state === 'removed' || OFF_MARKET.has(r.snapshot.listingStatus) || missingNow.has(k)));
      if (prior) {
        items.push({ candidates: ['relisted', 'listing_new'], listing: l, previous: prior[1].snapshot, previousListingKey: prior[0], commit: present(l) });
      } else items.push({ candidates: ['listing_new'], listing: l, commit: present(l) });
    }

    // Removals: never on a failed scrape (we only get here on complete reads).
    for (const key of missingNow) {
      const rec = snap.listings[key];
      let leftReason = outside.get(key) ?? (OFF_MARKET.has(rec.snapshot.listingStatus) ? 'off_market' : null);
      if (!leftReason) {
        if (rec.missRetrievedAt !== page.retrievedAt) { rec.missCount = (rec.missCount ?? 0) + 1; rec.missRetrievedAt = page.retrievedAt; }
        if (rec.missCount >= 2) leftReason = 'not_found';
      }
      // Spec: for listing_removed both listing and previous are the last good snapshot.
      if (leftReason) items.push({ candidates: ['listing_removed'], listing: rec.snapshot, previous: rec.snapshot, leftReason, commit: removed(key, leftReason) });
    }

    const counts = { seen: sale.length, leasesDropped, inSet: inSet.length, crossListingsMerged: boardCopies - inSet.length, submitted: 0, duplicates: 0, skipped: 0, failures: 0, unsent: 0, deferred: 0 };
    const paged = firstRun && kind === 'neighbourhood' && this.inventoryPageSize > 0;
    let pageSent = 0;
    let firstRunOpen = 0;
    let stopped = false;
    for (const it of items) {
      const type = pickEvent(it.candidates, w.interest);
      if (!type) { it.commit(); counts.skipped++; continue; }
      // Paused, expired, revoked or shutting down mid-run: stop at this listing boundary. What was
      // not submitted stays on the last good snapshot and goes out on the next run.
      if (stopped || this.draining || !this.isActive(this.store.get(id))) { stopped = true; counts.unsent++; if (it.firstRun) firstRunOpen++; continue; }
      // A full page waits for the next run; it stays off the snapshot, so it is still inventory then.
      if (paged && it.firstRun && pageSent >= this.inventoryPageSize) { counts.deferred++; firstRunOpen++; continue; }
      const r = await this.send(w, snap, adapter, page, observedAt, type, it, ambiguous);
      if (paged && it.firstRun) pageSent++;
      if (r === 'ok' || r === 'duplicate') { counts[r === 'ok' ? 'submitted' : 'duplicates']++; continue; }
      counts.failures++;
      if (it.firstRun) firstRunOpen++;
      if (r === 'unauthorized') stopped = true;
    }

    if (kind === 'property_address') {
      snap.property = {
        propertyKey: addressKey(w.subject.address), address: w.subject.address,
        listingKeys: Object.keys(snap.listings).filter(isPresent), units, ambiguousAddress: ambiguous,
      };
      if (firstRun && !inSet.length) this.log('info', 'empty address result', { contractId: id });
    }
    this.store.saveSnapshot(id, snap);
    this.store.update(id, { pendingSourceIds: Object.values(snap.pending).map((p) => p.sourceId) });
    if (firstRun && kind === 'neighbourhood') this.metrics.lastInventorySize = inSet.length;
    return { counts, failures: counts.failures, firstRunDone: firstRun && firstRunOpen === 0 && !stopped };
  }

  /** Builds, records (for retries) and submits one signal. */
  async send(w, snap, adapter, page, observedAt, eventType, it, ambiguous) {
    const l = it.listing;
    const pendingKey = `${it.property ? '__property__' : l.listingKey}|${eventType}`;
    const envelope = buildEnvelope({
      // Spec: previous is null on property_baseline, listing_inventory and listing_new (also when a
      // relist falls back to listing_new because relisted is not in interest).
      watch: w, eventType, observedAt, listing: l, previous: NO_PREVIOUS.has(eventType) ? null : (it.previous ?? null), diff: it.diff ?? [],
      relatedListings: it.relatedListings ?? [], leftReason: it.leftReason ?? null,
      previousListingKey: it.previousListingKey ?? null, ambiguousAddress: ambiguous, page, adapterId: adapter.id,
    });
    let sourceId = FIRST_RUN_TYPES.has(eventType) ? snap.pending[pendingKey]?.sourceId : null;
    if (!sourceId) {
      const listingKey = it.property ? l.propertyKey : l.listingKey;
      const key = FIRST_RUN_TYPES.has(eventType)
        ? changeKey({ listingKey, eventType, snapshotHash: it.hash ?? snapshotHash(l) })
        : changeKey({ listingKey, eventType, diff: eventType === 'listing_removed' ? [{ path: 'leftReason', from: null, to: it.leftReason }] : (it.diff ?? []) });
      sourceId = makeSourceId({ provider: w.subject.provider, board: l.board, mlsNumber: it.property ? null : l.mlsNumber, propertyKey: l.propertyKey, eventType, key });
    }
    let request;
    try { request = buildRequest({ watch: w, envelope, sourceId }); } catch (e) {
      this.log('error', 'envelope too large', { contractId: w.contractId, listingKey: l.listingKey, eventType });
      return 'failed';
    }
    snap.pending[pendingKey] = { sourceId, eventType, listingKey: l.listingKey, request, listing: l, removal: eventType === 'listing_removed' ? it.leftReason : null };
    this.store.saveSnapshot(w.contractId, snap);
    const r = await this.post(w, request);
    this.log('info', 'submit', { contractId: w.contractId, listingKey: l.listingKey, eventType, status: r.status });
    if (r.status === 201 || r.status === 200) {
      it.commit();
      delete snap.pending[pendingKey];
      snap.accepted[it.property ? '__property__' : l.listingKey] = sourceId;
      return r.status === 201 ? 'ok' : 'duplicate';
    }
    if (r.status === 400 || r.status === 422) delete snap.pending[pendingKey]; // not retryable
    return r.status === 401 ? 'unauthorized' : 'failed';
  }

  async post(w, request) {
    const r = await this.submit(w.credential, request);
    this.metrics.submits[r.status] = (this.metrics.submits[r.status] ?? 0) + 1;
    if (r.status === 401) {
      this.store.update(w.contractId, { credentialRejected: true });
      this.log('warn', 'credential rejected', { contractId: w.contractId });
    }
    return r;
  }

  // ---------- POST /messages ----------
  async submitOne(contractId, listingId) {
    if (this.draining) return { http: 503, body: { error: 'Signal generator is shutting down' } };
    while (this.running.has(contractId)) await this.running.get(contractId);
    const p = this.withSlot(() => this._submitOne(contractId, listingId));
    this.running.set(contractId, p.catch(() => {}));
    try { return await p; } finally { this.running.delete(contractId); }
  }

  async _submitOne(contractId, requestedId) {
    const w = this.store.get(contractId);
    const out = (http, status, extra = {}) => ({ http, body: { status, contractId, listingId: requestedId, ...extra } });
    if (!this.isActive(w)) return { http: 400, body: { error: 'Contract is not active' } };
    const adapter = this.adapterFor(w);
    const snap = this.store.loadSnapshot(contractId);
    const listingId = stableKeyFor(snap, requestedId); // any board copy of a merged listing works
    const pending = Object.entries(snap.pending).find(([, p]) => p.listingKey === listingId);
    const resend = async () => {
      const [key, p] = pending;
      const r = await this.post(w, p.request);
      if (r.status !== 201 && r.status !== 200) return out(500, 'failed', { reason: `POST /signals returned ${r.status}` });
      if (p.removal) Object.assign(snap.listings[listingId] ?? {}, { state: 'removed', removedAt: this.iso(), leftReason: p.removal });
      else snap.listings[listingId] = { snapshot: p.listing, hash: snapshotHash(p.listing), state: 'present', missCount: 0, updatedAt: this.iso() };
      delete snap.pending[key];
      snap.accepted[listingId] = p.sourceId;
      this.store.saveSnapshot(contractId, snap);
      return r.status === 201 ? out(201, 'submitted') : out(200, 'duplicate');
    };

    let page = null; let listing = null;
    try {
      page = await this.read(adapter, w.subject);
      const sale = withFirstSeenKeys((page?.listings ?? []).filter((l) => l.transactionType !== 'lease'), snap, this.iso());
      const pool = this.mergeCrossListings ? mergeCrossListings(sale, snap) : sale;
      listing = pool.find((l) => l.listingKey === listingId) ?? await adapter.getListing(listingId, {});
    } catch (e) {
      if (pending) return resend(); // source down: resubmit only, never invent a change
      return out(500, 'failed', { reason: String(e.message).slice(0, 200) });
    }
    if (!listing) return pending ? resend() : out(500, 'failed', { reason: 'listing not found at the source' });
    if (listing.transactionType === 'lease') return out(500, 'failed', { reason: 'lease listings are not watched' });

    const rec = snap.listings[listingId];
    let candidates = ['listing_new']; let previous = null; let diff = [];
    if (rec?.state === 'present') {
      diff = diffSnapshots(rec.snapshot, listing);
      if (!diff.length) return pending ? resend() : out(200, 'duplicate');
      candidates = diffCandidates(diff);
      previous = rec.snapshot;
    }
    const type = pickEvent(candidates, w.interest);
    if (!type) return out(200, 'duplicate');
    const it = { candidates, listing, previous, diff, commit: () => {
      snap.listings[listingId] = { snapshot: listing, hash: snapshotHash(listing), state: 'present', missCount: 0, firstSeenAt: rec?.firstSeenAt ?? this.iso(), updatedAt: this.iso() };
    } };
    const r = await this.send(w, snap, adapter, page, this.iso(), type, it, !!w.ambiguousAddress);
    this.store.saveSnapshot(contractId, snap);
    this.store.update(contractId, { pendingSourceIds: Object.values(snap.pending).map((p) => p.sourceId) });
    if (r === 'ok') return out(201, 'submitted');
    if (r === 'duplicate') return out(200, 'duplicate');
    return out(500, 'failed', { reason: r === 'unauthorized' ? 'credential rejected' : 'submit failed' });
  }

  // ---------- observability ----------
  snapshotMetrics() {
    const watches = {};
    let oldest = null;
    for (const w of this.store.all()) {
      const live = w.status === 'active' || w.status === 'paused';
      const k = `${w.subject?.kind ?? 'unknown'}:${live && this.isExpired(w) ? 'expired' : w.status}`;
      watches[k] = (watches[k] ?? 0) + 1;
      if (w.lastSuccessAt && (!oldest || w.lastSuccessAt < oldest)) oldest = w.lastSuccessAt;
    }
    return {
      watches, scrapesInFlight: this.running.size,
      oldestLastSuccessAgeMs: oldest ? this.now() - Date.parse(oldest) : null,
      ...this.metrics,
    };
  }
}

export { canonicalJson };
