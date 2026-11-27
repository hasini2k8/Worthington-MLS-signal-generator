// Maps US listing/sold records into the unified schema.
// US Apify actors are community-built and their field names drift, so this adapter
// detects the source (Zillow / Redfin / Realtor.com) and resolves each field from a
// list of known aliases. Add aliases here when you switch actors.
import { finalize, num, areaSqft, isoDate, pick } from '../schema.js';

export function detectSource(r) {
  if (isMultisource(r)) return 'us_multi';
  if (isHomeHarvest(r)) return 'realtor_com';
  if (r.zpid || pick(r, 'hdpData.homeInfo.zpid') || /zillow\.com/.test(r.detailUrl ?? r.url ?? '')) return 'zillow';
  if (r.property_id || pick(r, 'location.address.line') || /realtor\.com/.test(r.href ?? r.url ?? '')) return 'realtor_com';
  if (r.propertyId || r.listingId || r.mlsId || /redfin\.com/.test(r.url ?? r.URL ?? '')) return 'redfin';
  return 'other';
}

function status(raw, soldPrice) {
  const s = String(raw ?? '').toLowerCase().replace(/[\s-]+/g, '_');
  if (soldPrice || /sold|closed/.test(s)) return 'Sold';
  if (/pending|contingent|under_contract/.test(s)) return 'Pending';
  if (/rent|lease/.test(s)) return 'ForRent';
  if (/sale|active|coming_soon|new/.test(s)) return 'Active';
  return 'Unknown';
}

function photos(r) {
  const list = pick(r, 'photos', 'images', 'photoUrls', 'carouselPhotos') ?? [];
  const arr = Array.isArray(list) ? list : [list];
  const urls = arr.map((p) => (typeof p === 'string' ? p : p?.href || p?.url)).filter(Boolean);
  const primary = pick(r, 'imgSrc', 'primary_photo.href', 'image', 'photo');
  return primary && !urls.includes(primary) ? [primary, ...urls] : urls;
}

// ---- jonn/us-realestate-multisource: one deduplicated row per property across sites ----
export const MULTISOURCE_ACTOR = 'jonn/us-realestate-multisource';
const SITE_LABEL = { zillow: 'Zillow', realtor: 'Realtor.com', redfin: 'Redfin' };

const isMultisource = (r) => r.foundOnSources != null || r.sourceIds != null || r.priceBySource != null;

/** listingUrls / sourceIds may be {site: value} or [value] or [{source, url}] — the docs don't show the shape. */
function firstValue(v, key = 'url') {
  if (!v) return null;
  if (typeof v === 'string') return v;
  if (Array.isArray(v)) return v.map((x) => (typeof x === 'string' ? x : x?.[key])).find(Boolean) ?? null;
  if (typeof v === 'object') return Object.values(v).map((x) => (typeof x === 'string' ? x : x?.[key])).find(Boolean) ?? null;
  return null;
}

function mapMultisource(r) {
  const sites = (Array.isArray(r.foundOnSources) ? r.foundOnSources : Object.keys(r.sourceIds ?? {})).map(String);
  const st = status(r.listingStatus, null);
  const price = num(r.price ?? r.priceFormatted);
  // The actor documents no separate sold-price/sold-date fields: for listingType "sold"
  // runs, `price` is treated as the sale price and soldDate stays empty.
  const lot = num(r.lotSize);
  return finalize({
    source: 'us_multi',
    sourceId: String(r.id ?? firstValue(r.sourceIds, 'id') ?? firstValue(r.listingUrls) ?? ''),
    country: 'US',
    status: st,
    transactionType: st === 'ForRent' ? 'Lease' : 'Sale',
    listPrice: price,
    soldPrice: st === 'Sold' ? num(pick(r, 'soldPrice', 'salePrice')) ?? price : null,
    soldDate: isoDate(pick(r, 'soldDate', 'dateSold', 'lastSoldDate')),
    currency: 'USD',
    propertyType: r.propertyType,
    streetAddress: r.streetAddress ?? (typeof r.address === 'string' ? r.address.split(',')[0] : null),
    city: r.city,
    stateOrProvince: r.state,
    postalCode: r.zipcode != null ? String(r.zipcode) : null,
    latitude: num(r.latitude),
    longitude: num(r.longitude),
    bedrooms: num(r.bedrooms),
    bathrooms: num(r.bathrooms),
    livingAreaSqft: areaSqft(r.sqft),
    // lotSize units aren't documented; small bare numbers are almost certainly acres.
    lotSizeSqft: typeof r.lotSize === 'number' && lot < 100 ? Math.round(lot * 43560) : areaSqft(r.lotSize),
    yearBuilt: num(r.yearBuilt),
    daysOnMarket: num(r.daysOnMarket),
    description: typeof r.description === 'string' ? r.description : null,
    photos: (Array.isArray(r.images) ? r.images : []).map((p) => (typeof p === 'string' ? p : p?.url)),
    listingUrl: firstValue(r.listingUrls),
    agentName: pick(r, 'agent.name'),
    agentPhone: pick(r, 'agent.phone'),
    brokerage: pick(r, 'agent.brokerage'),
    board: sites.length ? `Found on ${sites.map((s) => SITE_LABEL[s] ?? s).join(', ')}` : null,
    lastUpdated: isoDate(r.scrapedAt),
  });
}

// ---- HomeHarvest (free, open source, Realtor.com) — flat snake_case columns ----
const isHomeHarvest = (r) => 'zip_code' in r || 'full_street_line' in r || 'days_on_mls' in r || 'alt_photos' in r;

function mapHomeHarvest(r) {
  // Non-disclosure states (TX, UT, ID, WY, NM, ...) publish no sale prices: leave soldPrice
  // empty rather than copying the list price. Sheets/comps then label the list price as such.
  const soldPrice = num(r.sold_price) ?? num(r.last_sold_price);
  const st = status(r.status, null);
  const phones = Array.isArray(r.agent_phones) ? r.agent_phones : [];
  const phone = (phones.find((p) => p?.primary) ?? phones[0])?.number;
  const full = num(r.full_baths);
  const half = num(r.half_baths);
  const street = r.full_street_line ?? [r.street, r.unit].filter(Boolean).join(' ');
  const alt = Array.isArray(r.alt_photos) ? r.alt_photos : String(r.alt_photos ?? '').split(',').map((s) => s.trim());
  return finalize({
    source: 'realtor_com',
    sourceId: String(r.property_id ?? r.listing_id ?? r.property_url ?? ''),
    country: 'US',
    mlsNumber: r.mls_id ?? null,
    status: st,
    transactionType: st === 'ForRent' ? 'Lease' : 'Sale',
    listPrice: num(r.list_price),
    soldPrice: st === 'Sold' ? soldPrice : null,
    soldDate: st === 'Sold' ? isoDate(r.last_sold_date) : null,
    currency: 'USD',
    propertyType: r.style ?? null,
    streetAddress: street || (typeof r.formatted_address === 'string' ? r.formatted_address.split(',')[0] : null),
    city: r.city,
    stateOrProvince: r.state,
    postalCode: r.zip_code != null ? String(r.zip_code).padStart(5, '0') : null,
    latitude: num(r.latitude),
    longitude: num(r.longitude),
    bedrooms: num(r.beds),
    bathrooms: full != null || half != null ? (full ?? 0) + (half ?? 0) * 0.5 : num(r.baths),
    livingAreaSqft: areaSqft(r.sqft),
    lotSizeSqft: areaSqft(r.lot_sqft),
    yearBuilt: num(r.year_built),
    daysOnMarket: num(r.days_on_mls),
    hoaFee: num(r.hoa_fee),
    description: r.text ?? null,
    photos: [r.primary_photo, ...alt].filter((u) => typeof u === 'string' && u.startsWith('http')),
    listingUrl: r.property_url ?? null,
    agentName: r.agent_name ?? r.agent ?? null,
    agentPhone: phone ? String(phone).replace(/^(\d{3})(\d{3})(\d{4})$/, '($1) $2-$3') : r.agent_phone ?? null,
    brokerage: r.office_name ?? r.broker_name ?? r.broker ?? null,
    board: r.mls ?? null,
    lastUpdated: isoDate(r.last_update_date ?? r.list_date),
  });
}

export function mapUs(r) {
  if (isMultisource(r)) return mapMultisource(r);
  if (isHomeHarvest(r)) return mapHomeHarvest(r);
  const src = detectSource(r);
  const soldPrice = num(pick(r,
    'soldPrice', 'sold_price', 'last_sold_price', 'hdpData.homeInfo.lastSoldPrice', 'salePrice', 'closePrice'));
  const rawStatus = pick(r,
    'statusType', 'homeStatus', 'hdpData.homeInfo.homeStatus', 'status', 'listingStatus', 'mlsStatus', 'searchStatus');
  const st = status(rawStatus, soldPrice);
  const listPrice = num(pick(r, 'unformattedPrice', 'list_price', 'listPrice', 'hdpData.homeInfo.price', 'price', 'PRICE'));
  // Zillow/Redfin sold results usually put the sale price in the plain price field.
  const salePrice = soldPrice ?? (st === 'Sold' ? listPrice : null);
  const url = pick(r, 'detailUrl', 'url', 'URL', 'href', 'permalink', 'listingUrl');

  return finalize({
    source: src,
    sourceId: String(pick(r, 'zpid', 'property_id', 'propertyId', 'listingId', 'listing_id', 'mlsId', 'id', 'url') ?? ''),
    country: 'US',
    mlsNumber: pick(r, 'mlsId', 'mls_id', 'mlsNumber', 'source.listing_id', 'MLS#'),
    status: st,
    transactionType: st === 'ForRent' ? 'Lease' : 'Sale',
    listPrice,
    soldPrice: salePrice,
    soldDate: isoDate(pick(r, 'soldDate', 'dateSold', 'sold_date', 'last_sold_date', 'hdpData.homeInfo.dateSold', 'closeDate', 'SOLD DATE')),
    currency: 'USD',
    propertyType: pick(r, 'homeType', 'hdpData.homeInfo.homeType', 'description.type', 'propertyType', 'PROPERTY TYPE'),
    streetAddress: pick(r, 'addressStreet', 'streetAddress', 'location.address.line', 'address.streetAddress', 'hdpData.homeInfo.streetAddress', 'ADDRESS')
      ?? (typeof r.address === 'string' ? r.address.split(',')[0] : null),
    city: pick(r, 'addressCity', 'city', 'location.address.city', 'address.city', 'hdpData.homeInfo.city', 'CITY'),
    stateOrProvince: pick(r, 'addressState', 'state', 'location.address.state_code', 'address.state', 'hdpData.homeInfo.state', 'STATE OR PROVINCE'),
    postalCode: pick(r, 'addressZipcode', 'zipcode', 'zip', 'postalCode', 'location.address.postal_code', 'address.zipcode', 'hdpData.homeInfo.zipcode', 'ZIP OR POSTAL CODE'),
    latitude: num(pick(r, 'latitude', 'latLong.latitude', 'location.address.coordinate.lat', 'hdpData.homeInfo.latitude', 'lat', 'LATITUDE')),
    longitude: num(pick(r, 'longitude', 'latLong.longitude', 'location.address.coordinate.lon', 'hdpData.homeInfo.longitude', 'lng', 'lon', 'LONGITUDE')),
    bedrooms: num(pick(r, 'beds', 'bedrooms', 'description.beds', 'hdpData.homeInfo.bedrooms', 'BEDS')),
    bathrooms: num(pick(r, 'baths', 'bathrooms', 'description.baths', 'hdpData.homeInfo.bathrooms', 'BATHS')),
    livingAreaSqft: areaSqft(pick(r, 'area', 'livingArea', 'sqft', 'sqFt', 'description.sqft', 'hdpData.homeInfo.livingArea', 'SQUARE FEET')),
    lotSizeSqft: areaSqft(pick(r, 'lotAreaValue', 'lotSize', 'description.lot_sqft', 'hdpData.homeInfo.lotAreaValue', 'LOT SIZE')),
    yearBuilt: num(pick(r, 'yearBuilt', 'description.year_built', 'hdpData.homeInfo.yearBuilt', 'YEAR BUILT')),
    daysOnMarket: num(pick(r, 'daysOnZillow', 'hdpData.homeInfo.daysOnZillow', 'dom', 'daysOnMarket', 'list_date_days', 'DAYS ON MARKET')),
    hoaFee: num(pick(r, 'hoaFee', 'hoa.fee', 'monthlyHoaFee', 'HOA/MONTH')),
    taxAnnual: num(pick(r, 'taxAnnualAmount', 'tax_history.0.tax', 'annualTax')),
    description: pick(r, 'description.text', 'remarks', 'publicRemarks', 'listingRemarks')
      ?? (typeof r.description === 'string' ? r.description : null),
    photos: photos(r),
    listingUrl: url ? (String(url).startsWith('http') ? url : `https://www.${src === 'redfin' ? 'redfin' : src === 'zillow' ? 'zillow' : 'realtor'}.com${url}`) : null,
    agentName: pick(r, 'agentName', 'listingAgent.name', 'advertisers.0.name', 'brokerName'),
    agentPhone: pick(r, 'agentPhone', 'listingAgent.phone', 'advertisers.0.phones.0.number'),
    brokerage: pick(r, 'brokerName', 'brokerage', 'branding.0.name', 'listingBroker'),
    board: pick(r, 'mlsName', 'source.name', 'SOURCE'),
    lastUpdated: isoDate(pick(r, 'lastUpdated', 'last_update_date', 'timeOnZillow')),
  });
}
