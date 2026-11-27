// Listing envelope (content.body) and the POST /signals request (spec: Submitting a signal).
import { civicLine } from './subject.js';
import { priorityFor } from './diff.js';

export const BODY_CAP = 256 * 1024;
const cap500 = (s) => (s == null ? undefined : String(s).slice(0, 500));
const money = (n) => (n == null ? '—' : `$${Math.round(n).toLocaleString('en-CA')}`);
const label = (s) => String(s).replace(/_/g, ' ');

export function buildEnvelope({ watch, eventType, observedAt, listing, previous = null, diff = [], relatedListings = [],
  leftReason = null, previousListingKey = null, ambiguousAddress = false, page, adapterId }) {
  return {
    schema: 'worthington.mls_signal.v1',
    tier: 'third_party',
    priority: priorityFor(eventType, diff),
    eventType,
    observedAt,
    provider: watch.subject.provider,
    board: listing?.board ?? null,
    ambiguousAddress,
    leftReason,
    previousListingKey,
    contract: {
      contractId: watch.contractId,
      userId: watch.userId,
      subject: watch.subject,
      binding: watch.binding,
      interest: watch.interest,
      expiresAt: watch.expiresAt,
    },
    listing,
    previous,
    diff,
    relatedListings,
    provenance: { adapter: adapterId, retrievedAt: page?.retrievedAt ?? observedAt, sourceName: page?.sourceName ?? adapterId },
  };
}

function title(env, line) {
  const l = env.listing ?? {};
  const d = (p) => env.diff.find((x) => x.path === p);
  switch (env.eventType) {
    case 'price_change': {
      const p = d('listPrice') ?? d('soldPrice');
      return `${line} — price change ${money(p?.from)} → ${money(p?.to)}`;
    }
    case 'status_change': {
      const s = d('listingStatus');
      return `${line} — status ${label(s?.from ?? 'unknown')} → ${label(s?.to ?? 'unknown')}`;
    }
    case 'listing_new': return `${line} — new listing ${money(l.listPrice)}`;
    case 'listing_inventory': return `${line} — on market ${money(l.listPrice)}`;
    case 'relisted': return `${line} — relisted ${money(l.listPrice)}`;
    case 'listing_removed': return `${line} — removed (${label(env.leftReason ?? 'not_found')})`;
    case 'property_baseline': return `${line} — baseline (${env.relatedListings.length || l.listingKeys?.length || 1} listing${(env.relatedListings.length || 1) === 1 ? '' : 's'})`;
    default: return `${line} — updated (${env.diff.map((x) => x.path).join(', ')})`;
  }
}

/** Strips anything that can be dropped to fit the 256 KB body cap. */
function fit(env) {
  let body = JSON.stringify(env);
  if (Buffer.byteLength(body) <= BODY_CAP) return body;
  const strip = (s) => (s ? (({ raw, ...rest }) => rest)(s) : s);
  env = { ...env, listing: strip(env.listing), previous: strip(env.previous), relatedListings: env.relatedListings.map(strip) };
  body = JSON.stringify(env);
  if (Buffer.byteLength(body) <= BODY_CAP) return body;
  const noPhotos = (s) => (s ? (({ photoUrls, ...rest }) => rest)(s) : s);
  env = { ...env, listing: noPhotos(env.listing), previous: noPhotos(env.previous), relatedListings: env.relatedListings.map(noPhotos) };
  body = JSON.stringify(env);
  if (Buffer.byteLength(body) > BODY_CAP) throw new Error('listing envelope exceeds the 256 KB content.body cap');
  return body;
}

export function buildRequest({ watch, envelope, sourceId }) {
  const l = envelope.listing ?? {};
  const addr = l.address ?? (watch.subject.kind === 'property_address' ? watch.subject.address : null);
  const line = civicLine(addr, { short: true }) ?? l.mlsNumber ?? 'Listing';
  // Neighbourhood submits send null for all three binding ids.
  const b = watch.subject.kind === 'neighbourhood' ? {} : (watch.binding ?? {});
  const sender = cap500(l.listingAgent?.brokerageName ?? l.listingAgent?.name);
  return {
    contractId: watch.contractId,
    signalType: 'listing',
    sourceType: 'mls',
    sourceId,
    ...(sender && { sender }),
    subject: cap500(title(envelope, line)),
    receivedAt: envelope.observedAt,
    content: {
      body: fit(envelope),
      contactId: b.contactId ?? null,
      propertyId: b.propertyId ?? null,
      opportunityId: b.opportunityId ?? null,
      address: civicLine(addr),
      property: cap500(civicLine(addr, { short: true }) ?? l.mlsNumber),
    },
  };
}
