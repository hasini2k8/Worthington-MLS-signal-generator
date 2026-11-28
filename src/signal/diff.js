// Change detection, event choice, priority and stable ids (spec: Change detection, Event types, sourceId).
import { createHash } from 'node:crypto';
import { EVENT_ORDER } from './vocab.js';

const ADDRESS_PARTS = ['houseNumber', 'streetName', 'addressLine2', 'city', 'province', 'postalCode', 'country'];

export const TRACKED = [
  'listingStatus', 'listingStatusRaw', 'listPrice', 'soldPrice', 'propertyType', 'floorAreaSqft', 'floorAreaSqm',
  'bedrooms', 'fullBathCount', 'halfBathCount', 'bathrooms', 'parkingSpaces', 'lotSqft', 'lotSqm', 'taxesAnnual',
  'listedAt', 'conditionalAt', 'soldAt', 'expiredAt', 'terminatedAt', 'description', 'photoCount', 'coordinates',
  ...ADDRESS_PARTS.map((p) => `address.${p}`),
];

const get = (o, path) => path.split('.').reduce((v, k) => (v == null ? undefined : v[k]), o);

/** Deterministic JSON: object keys sorted at every level. */
export function canonicalJson(v) {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => `${JSON.stringify(k)}:${canonicalJson(v[k])}`).join(',')}}`;
  }
  return JSON.stringify(v ?? null);
}

const sha256 = (s) => createHash('sha256').update(s).digest('hex');

/** Hash of the tracked fields only, so photo order, raw and agent contacts never count as a change. */
export function snapshotHash(s) {
  const o = {};
  for (const p of TRACKED) o[p] = get(s, p) ?? null;
  return sha256(canonicalJson(o));
}

export const changeKey = (obj) => sha256(canonicalJson(obj)).slice(0, 16);

export function diffSnapshots(prev, next) {
  const out = [];
  for (const path of TRACKED) {
    const a = get(prev, path) ?? null;
    const b = get(next, path) ?? null;
    if (canonicalJson(a) !== canonicalJson(b)) out.push({ path, from: a, to: b });
  }
  return out;
}

/** Event types an existing listing's diff can produce, before interest is applied. */
export function diffCandidates(diff) {
  const paths = new Set(diff.map((d) => d.path));
  const c = [];
  if (paths.has('listingStatus')) c.push('status_change');
  if (paths.has('listPrice') || paths.has('soldPrice')) c.push('price_change');
  const other = [...paths].filter((p) => !['listingStatus', 'listPrice', 'soldPrice'].includes(p));
  if (other.length) c.push('listing_updated');
  return c;
}

/** First candidate in EVENT_ORDER that the contract is interested in, else null (skip). */
export function pickEvent(candidates, interest) {
  const set = new Set(candidates);
  return EVENT_ORDER.find((t) => set.has(t) && interest.includes(t)) ?? null;
}

const LOW_PATHS = new Set(['description', 'photoCount']);
export function priorityFor(eventType, diff) {
  if (eventType === 'listing_updated' && diff?.length && diff.every((d) => LOW_PATHS.has(d.path))) return 'low';
  return 'normal';
}

export const SOURCE_ID_MAX = 512;

/**
 * {provider}:{board or "na"}:{mlsNumber or propertyKey}:{eventType}:{changeKey}, at most 512 characters.
 * A long propertyKey (long street + unit, no MLS number) is shortened in the middle segment and
 * ends in a hash of the full key, so the changeKey at the end is never cut off (cutting it would
 * make two different events share one sourceId and the second be swallowed as a duplicate).
 */
export function makeSourceId({ provider, board, mlsNumber, propertyKey, eventType, key }) {
  const head = `${provider}:${board || 'na'}:`;
  const tail = `:${eventType}:${key}`;
  let mid = String(mlsNumber || propertyKey);
  const room = SOURCE_ID_MAX - head.length - tail.length;
  if (mid.length > room) {
    const h = `~${sha256(mid).slice(0, 16)}`;
    mid = `${mid.slice(0, Math.max(0, room - h.length))}${h}`;
  }
  return `${head}${mid}${tail}`.slice(0, SOURCE_ID_MAX);
}
