// Canonical vocabularies from the MLS scraper signal generator spec.

export const EVENT_TYPES = [
  'property_baseline', 'listing_inventory', 'listing_new', 'price_change',
  'status_change', 'relisted', 'listing_updated', 'listing_removed',
];

/** When one observation yields several events, the first one in this order wins. */
export const EVENT_ORDER = [
  'relisted', 'listing_new', 'listing_inventory', 'status_change',
  'price_change', 'listing_updated', 'listing_removed', 'property_baseline',
];

export const DEFAULT_INTEREST = {
  property_address: ['property_baseline', 'listing_inventory', 'listing_new', 'price_change', 'status_change', 'relisted', 'listing_updated', 'listing_removed'],
  neighbourhood: ['listing_inventory', 'listing_new', 'price_change', 'status_change', 'relisted', 'listing_updated', 'listing_removed'],
};

export const PROPERTY_TYPES = [
  'single_detached', 'semi_detached', 'townhouse', 'condo', 'apartment',
  'duplex', 'multi_family', 'land', 'other',
];

const PROPERTY_TYPE_ALIASES = {
  detached: 'single_detached', single_detached: 'single_detached',
  semi: 'semi_detached', semi_detached: 'semi_detached',
  townhouse: 'townhouse', townhome: 'townhouse', town_house: 'townhouse', row_house: 'townhouse',
  condo: 'condo', condominium: 'condo',
  apartment: 'apartment',
  duplex: 'duplex',
  multi_family: 'multi_family', multiplex: 'multi_family',
  land: 'land',
  other: 'other',
};

/** "Semi-Detached" -> "semi_detached"; unknown -> null. */
export function canonicalPropertyType(input) {
  if (typeof input !== 'string') return null;
  const key = input.trim().toLowerCase().replace(/[\s-]+/g, '_');
  return PROPERTY_TYPE_ALIASES[key] ?? null;
}

export const LISTING_STATUSES = ['active', 'conditional', 'sold', 'terminated', 'expired', 'suspended', 'unknown'];

/** Board / public wording -> listingStatus (typical Ontario mappings). */
export function canonicalListingStatus(raw) {
  const s = String(raw ?? '').trim().toLowerCase();
  if (!s) return 'unknown';
  if (/conditional|pending/.test(s)) return 'conditional';
  if (/\bsold\b|closed/.test(s)) return 'sold';
  if (/suspend|held off|temporarily withdrawn/.test(s)) return 'suspended';
  if (/terminat|cancel|withdrawn/.test(s)) return 'terminated';
  if (/expired/.test(s)) return 'expired';
  if (/^new$|active|for sale|price change/.test(s)) return 'active';
  return 'unknown';
}

/** Statuses after which a new listing key at the same property counts as a relist. */
export const OFF_MARKET = new Set(['sold', 'expired', 'terminated', 'suspended']);

export const SQFT_PER_SQM = 10.7639104167;
