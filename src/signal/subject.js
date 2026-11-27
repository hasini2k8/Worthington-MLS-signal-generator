// Watch subject validation, normalization and dedupe keys (spec: Watch subjects, Validation,
// Identical-contract dedupe). The same checks run on assign; the generator is the last word.
import { PROPERTY_TYPES, canonicalPropertyType, EVENT_TYPES, DEFAULT_INTEREST } from './vocab.js';

const fail = (reason) => ({ ok: false, reason });
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const unknownKeys = (obj, allowed) => Object.keys(obj).filter((k) => !allowed.includes(k));
const inRange = (n, lo, hi) => typeof n === 'number' && Number.isFinite(n) && n >= lo && n <= hi;

const ADDRESS_KEYS = ['houseNumber', 'streetName', 'addressLine2', 'city', 'province', 'postalCode', 'country', 'line', 'lat', 'lng', 'placeId'];
const MAX = { houseNumber: 32, streetName: 200, addressLine2: 200, city: 100, postalCode: 10, line: 300, placeId: 200 };

export function normalizePostal(p) {
  const s = String(p).trim().toUpperCase().replace(/\s+/g, ' ');
  const m = s.match(/^([A-Z]\d[A-Z])\s?(\d[A-Z]\d)$/);
  return m ? `${m[1]} ${m[2]}` : s;
}

/**
 * Parses a free-text line such as "1304 - 629 King St W, Toronto, ON M5V 1M5" or
 * "123 Main St W, Hamilton, ON". Returns whatever parts it can find.
 */
export function parseAddressLine(line) {
  const parts = String(line).split(',').map((s) => s.trim()).filter(Boolean);
  if (!parts.length) return {};
  const out = {};
  let street = parts[0];
  const unit = street.match(/^(?:(?:unit|suite|apt\.?|#)\s*)?([\w-]+)\s*-\s*(\d.*)$/i);
  if (unit) { out.addressLine2 = unit[1]; street = unit[2]; }
  const m = street.match(/^(\d+[A-Za-z]?(?:-\d+)?)\s+(.+)$/);
  if (m) { out.houseNumber = m[1]; out.streetName = m[2]; }
  if (parts[1]) out.city = parts[1];
  const tail = parts.slice(2).join(' ');
  const postal = tail.match(/[A-Z]\d[A-Z]\s?\d[A-Z]\d/i)?.[0];
  if (postal) out.postalCode = postal;
  const prov = tail.replace(postal ?? '', '').trim().match(/^([A-Za-z]{2})\b/)?.[1];
  if (prov) out.province = prov;
  return out;
}

export function validateAddress(input) {
  if (!isObj(input)) return fail('address is required');
  const extra = unknownKeys(input, ADDRESS_KEYS);
  if (extra.length) return fail(`unknown address keys: ${extra.join(', ')}`);
  let a = { ...input };
  if (typeof a.line === 'string' && (!a.houseNumber || !a.streetName || !a.city)) {
    const parsed = parseAddressLine(a.line);
    for (const k of Object.keys(parsed)) if (a[k] == null || a[k] === '') a[k] = parsed[k];
  }
  const out = {};
  for (const k of ['houseNumber', 'streetName', 'addressLine2', 'city', 'province', 'postalCode', 'country', 'line', 'placeId']) {
    if (a[k] == null) continue;
    if (typeof a[k] !== 'string') return fail(`address.${k} must be a string`);
    const v = a[k].trim().replace(/\s+/g, ' ');
    if (!v) continue;
    if (MAX[k] && v.length > MAX[k]) return fail(`address.${k} is too long`);
    out[k] = v;
  }
  if (!out.houseNumber || !out.streetName || !out.city) {
    return fail('address is incomplete; house number, street name, and city are required');
  }
  if (out.province != null) {
    if (!/^[A-Za-z]{2}$/.test(out.province)) return fail('address.province must be a two-letter code');
    out.province = out.province.toUpperCase();
  }
  out.country = (out.country ?? 'CA').toUpperCase();
  if (!/^[A-Z]{2}$/.test(out.country)) return fail('address.country must be a two-letter code');
  if (out.postalCode) out.postalCode = normalizePostal(out.postalCode);
  if (a.lat != null || a.lng != null) {
    if (!inRange(a.lat, -90, 90) || !inRange(a.lng, -180, 180)) return fail('address.lat and address.lng must be WGS84 coordinates');
    out.lat = a.lat; out.lng = a.lng;
  }
  return { ok: true, address: out };
}

function validateFilters(f) {
  if (f == null) return { ok: true, filters: undefined };
  if (!isObj(f)) return fail('filters must be an object');
  const extra = unknownKeys(f, ['propertyTypes', 'floorArea']);
  if (extra.length) return fail(`unknown filter keys: ${extra.join(', ')}`);
  const out = {};
  if (f.propertyTypes != null) {
    if (!Array.isArray(f.propertyTypes)) return fail('filters.propertyTypes must be an array');
    const set = new Set();
    for (const t of f.propertyTypes) {
      const c = canonicalPropertyType(t);
      if (!c) return fail(`unknown property type: ${typeof t === 'string' ? t : JSON.stringify(t)}`);
      set.add(c);
    }
    if (set.size) out.propertyTypes = PROPERTY_TYPES.filter((t) => set.has(t));
  }
  if (f.floorArea != null) {
    const fa = f.floorArea;
    if (!isObj(fa)) return fail('filters.floorArea must be an object');
    const extraFa = unknownKeys(fa, ['min', 'max', 'unit']);
    if (extraFa.length) return fail(`unknown floorArea keys: ${extraFa.join(', ')}`);
    if (fa.min == null && fa.max == null) return fail('filters.floorArea needs min or max');
    for (const k of ['min', 'max']) {
      if (fa[k] != null && !(Number.isInteger(fa[k]) && fa[k] >= 0)) return fail(`filters.floorArea.${k} must be a non-negative integer`);
    }
    if (fa.min != null && fa.max != null && fa.min > fa.max) return fail('filters.floorArea.min must be <= max');
    const unit = fa.unit ?? 'sqft';
    if (!['sqft', 'sqm'].includes(unit)) return fail('filters.floorArea.unit must be sqft or sqm');
    out.floorArea = { ...(fa.min != null && { min: fa.min }), ...(fa.max != null && { max: fa.max }), unit };
  }
  return { ok: true, filters: Object.keys(out).length ? out : undefined };
}

/**
 * @param subject raw subject from the hire / assign body
 * @param {{ hasProvider: (id: string) => boolean }} opts
 * @returns {{ok: true, subject} | {ok: false, reason}}
 */
export function validateSubject(subject, { hasProvider = () => true } = {}) {
  if (!isObj(subject)) return fail('subject is required');
  const { kind } = subject;
  if (kind !== 'property_address' && kind !== 'neighbourhood') return fail('subject.kind must be property_address or neighbourhood');
  const allowed = kind === 'property_address' ? ['kind', 'provider', 'address'] : ['kind', 'provider', 'centre', 'radiusMeters', 'filters'];
  const extra = unknownKeys(subject, allowed);
  if (extra.length) return fail(`unknown subject keys: ${extra.join(', ')}`);
  const provider = typeof subject.provider === 'string' ? subject.provider.trim() : '';
  if (!provider || provider.length > 64) return fail('subject.provider is required (1-64 characters)');
  if (!hasProvider(provider)) return fail('unknown provider');

  if (kind === 'property_address') {
    const r = validateAddress(subject.address);
    if (!r.ok) return r;
    return { ok: true, subject: { kind, provider, address: r.address } };
  }

  const c = subject.centre;
  if (!isObj(c) || unknownKeys(c, ['lat', 'lng']).length || !inRange(c.lat, -90, 90) || !inRange(c.lng, -180, 180)) {
    return fail('centre.lat and centre.lng must be finite WGS84 coordinates');
  }
  const r = subject.radiusMeters;
  if (!Number.isInteger(r) || r < 1 || r > 3000) return fail('radiusMeters must be an integer from 1 to 3000 (metres)');
  const f = validateFilters(subject.filters);
  if (!f.ok) return f;
  return { ok: true, subject: { kind, provider, centre: { lat: c.lat, lng: c.lng }, radiusMeters: r, ...(f.filters && { filters: f.filters }) } };
}

const lower = (s) => String(s ?? '').trim().toLowerCase().replace(/\s+/g, ' ');

/** Civic key, also used as a listing's propertyKey. */
export function addressKey(a) {
  return ['property_address', a.country ?? 'CA', a.province ?? '', lower(a.city), lower(a.streetName), lower(a.houseNumber), lower(a.addressLine2)].join('|');
}

export function subjectKey(s) {
  if (s.kind === 'property_address') return addressKey(s.address);
  const fa = s.filters?.floorArea;
  return ['neighbourhood', s.centre.lat.toFixed(5), s.centre.lng.toFixed(5), s.radiusMeters,
    [...(s.filters?.propertyTypes ?? [])].sort().join(','), fa?.unit ?? 'sqft', fa?.min ?? '', fa?.max ?? ''].join('|');
}

export function validateInterest(interest, kind) {
  if (!Array.isArray(interest) || !interest.every((x) => typeof x === 'string')) return { ok: true, interest: [...DEFAULT_INTEREST[kind]] };
  const unknown = interest.filter((x) => !EVENT_TYPES.includes(x));
  if (unknown.length) return fail(`unknown interest: ${unknown.join(', ')}`);
  return { ok: true, interest: [...new Set(interest)] };
}

export function validateBinding(binding, kind) {
  if (binding == null) return { ok: true, binding: null };
  if (!isObj(binding)) return fail('binding must be null or an object');
  const extra = unknownKeys(binding, ['contactId', 'propertyId', 'opportunityId']);
  if (extra.length) return fail(`unknown binding keys: ${extra.join(', ')}`);
  for (const [k, v] of Object.entries(binding)) if (v != null && typeof v !== 'string') return fail(`binding.${k} must be a string`);
  if (kind === 'neighbourhood' && binding.propertyId != null) return fail('neighbourhood watches cannot bind to a propertyId');
  return { ok: true, binding };
}

const TZ = /(Z|[+-]\d{2}:?\d{2})$/i;
export function validateExpiresAt(v, now = Date.now()) {
  if (v == null) return { ok: true, expiresAt: null };
  const t = typeof v === 'string' && TZ.test(v) ? Date.parse(v) : NaN;
  if (!Number.isFinite(t) || t <= now) return fail('expiresAt must be a future ISO-8601 timestamp with a timezone');
  return { ok: true, expiresAt: new Date(t).toISOString() };
}

/** "123 Main Street West, Hamilton, ON L8P 1A1, CA" */
export function civicLine(a, { short = false } = {}) {
  if (!a) return null;
  const street = [a.addressLine2 && `${a.addressLine2} -`, a.houseNumber, a.streetName].filter(Boolean).join(' ');
  if (short) return [street, a.city].filter(Boolean).join(', ');
  const region = [a.province, a.postalCode].filter(Boolean).join(' ');
  return [street, a.city, region, a.country].filter(Boolean).join(', ');
}
