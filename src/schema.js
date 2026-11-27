// Unified MLS-style listing record. Field names loosely follow RESO Data Dictionary
// naming so the output can be mapped to an MLS/IDX feed later with little friction.

export const FIELDS = [
  ['uid', 'Stable key: <source>:<sourceId>'],
  ['source', 'realtor_ca | zillow | redfin | realtor_com | other'],
  ['sourceId', 'ID on the source site'],
  ['country', 'CA | US'],
  ['mlsNumber', 'ListingId / MLS number when the source exposes it'],
  ['status', 'Active | Pending | Sold | Leased | ForRent | Unknown'],
  ['transactionType', 'Sale | Lease'],
  ['listPrice', 'Number, local currency'],
  ['soldPrice', 'Number, local currency (sold records only)'],
  ['soldDate', 'ISO date (sold records only)'],
  ['currency', 'CAD | USD'],
  ['propertyType', 'e.g. Single Family, Condo, Townhouse'],
  ['buildingType', 'e.g. House, Apartment, Row / Townhouse'],
  ['streetAddress', 'Unit + street line'],
  ['city', ''],
  ['stateOrProvince', 'Two-letter code'],
  ['postalCode', ''],
  ['latitude', 'Number'],
  ['longitude', 'Number'],
  ['bedrooms', 'Number'],
  ['bathrooms', 'Number (total)'],
  ['livingAreaSqft', 'Interior size in square feet (converted from m² when needed)'],
  ['lotSizeSqft', 'Lot size in square feet'],
  ['yearBuilt', 'Number'],
  ['daysOnMarket', 'Number'],
  ['hoaFee', 'Monthly maintenance / HOA fee'],
  ['taxAnnual', 'Annual property tax'],
  ['heating', ''],
  ['parking', ''],
  ['description', 'Public remarks'],
  ['photos', 'Array of image URLs'],
  ['listingUrl', 'Link back to the source listing'],
  ['agentName', ''],
  ['agentPhone', ''],
  ['brokerage', ''],
  ['board', 'Real estate board / MLS that supplied the listing'],
  ['lastUpdated', 'ISO timestamp from the source'],
  ['ingestedAt', 'ISO timestamp when we stored it'],
];

export const FIELD_NAMES = FIELDS.map(([n]) => n);

export const STATUSES = ['Active', 'Pending', 'Sold', 'Leased', 'ForRent', 'Unknown'];

/** Fill in missing keys with null and validate a few invariants. */
export function finalize(rec) {
  const out = {};
  for (const name of FIELD_NAMES) out[name] = rec[name] ?? null;
  out.photos = Array.isArray(rec.photos) ? rec.photos.filter(Boolean) : [];
  if (!out.source || !out.sourceId) throw new Error('Listing is missing source/sourceId');
  out.uid = `${out.source}:${out.sourceId}`;
  if (!STATUSES.includes(out.status)) out.status = 'Unknown';
  out.ingestedAt = new Date().toISOString();
  return out;
}

// ---------- shared parsing helpers ----------

/** "$699,000" -> 699000, "1,250 sqft" -> 1250, 3 -> 3, "" -> null */
export function num(v) {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  const m = String(v).replace(/,/g, '').match(/-?\d+(\.\d+)?/);
  return m ? Number(m[0]) : null;
}

const SQFT_PER_M2 = 10.7639;
const SQFT_PER_ACRE = 43560;

/** Parses sizes like "55.7414 m2", "1200 sqft", "0.25 ac", "1,000 - 1,199 sqft" to square feet. */
export function areaSqft(v) {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v === 'number') return Math.round(v);
  const s = String(v).toLowerCase().replace(/,/g, '');
  const dims = s.match(/(\d+(?:\.\d+)?)\s*(?:x|×|by)\s*(\d+(?:\.\d+)?)/); // "30 x 120 FT" frontage x depth
  if (dims) {
    const a = Number(dims[1]) * Number(dims[2]);
    return Math.round(/\bm\b|metre|meter/.test(s) ? a * SQFT_PER_M2 : a);
  }
  const n = num(s);
  if (n === null) return null;
  if (/m2|m²|sq\.?\s*m|square met/.test(s)) return Math.round(n * SQFT_PER_M2);
  if (/\bac(re)?s?\b/.test(s)) return Math.round(n * SQFT_PER_ACRE);
  return Math.round(n);
}

/** Converts many date shapes (ISO, epoch ms, "2025-04-19 1:02:15 AM") into ISO strings. */
export function isoDate(v) {
  if (v === null || v === undefined || v === '') return null;
  const d = typeof v === 'number' ? new Date(v < 1e12 ? v * 1000 : v) : new Date(String(v));
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/** Safe nested getter: get(obj, 'a.b.0.c') */
export function get(obj, path) {
  return path.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);
}

/** Returns the first non-empty value among several candidate paths. */
export function pick(obj, ...paths) {
  for (const p of paths) {
    const v = get(obj, p);
    if (v !== undefined && v !== null && v !== '') return v;
  }
  return null;
}

const PROVINCES = {
  alberta: 'AB', 'british columbia': 'BC', manitoba: 'MB', 'new brunswick': 'NB',
  'newfoundland and labrador': 'NL', newfoundland: 'NL', 'nova scotia': 'NS', ontario: 'ON',
  'prince edward island': 'PE', quebec: 'QC', québec: 'QC', saskatchewan: 'SK',
  'northwest territories': 'NT', nunavut: 'NU', yukon: 'YT',
};

export function provinceCode(name) {
  if (!name) return null;
  const s = String(name).trim();
  if (/^[A-Z]{2}$/.test(s)) return s;
  return PROVINCES[s.toLowerCase()] ?? s;
}
