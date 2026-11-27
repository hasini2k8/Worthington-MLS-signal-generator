// Provider adapter: realtor.ca public listing pages via the Apify actor scrapemind/realtor-ca-scraper.
// Reads the source and maps into ListingSnapshot. It does not call Worthington, read the watch
// file, write snapshots, or download photo binaries. Credential: APIFY_TOKEN (or REALTOR_CA_APIFY_TOKEN).
import { runActor as defaultRunActor } from '../../apify.js';
import { num, areaSqft, pick, provinceCode } from '../../schema.js';
import { canonicalListingStatus, SQFT_PER_SQM } from '../vocab.js';
import { normalizePostal, addressKey } from '../subject.js';
import { AdapterError } from './errors.js';
import { distanceMeters } from '../geo.js';

export const ACTOR_ID = 'scrapemind/realtor-ca-scraper';
const DESC_CAP = 8 * 1024;
const PHOTO_CAP = 50;

/** .NET ticks ("638...") or any date string -> ISO-8601, else undefined. */
function iso(v) {
  if (v == null || v === '') return undefined;
  const s = String(v);
  if (/^\d{17,}$/.test(s)) return new Date((Number(s) - 621355968000000000) / 1e4).toISOString();
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
}

function capBytes(s, bytes) {
  if (!s) return undefined;
  const t = String(s).trim();
  const buf = Buffer.from(t, 'utf8');
  return buf.length <= bytes ? t : buf.subarray(0, bytes).toString('utf8').replace(/�$/, '');
}

function beds(v) {
  if (v == null || v === '') return undefined;
  const parts = String(v).split('+').map(num).filter((x) => x != null);
  return parts.length ? parts.reduce((a, b) => a + b, 0) : undefined;
}

/** "1304 - 629 KING STREET W|Toronto (Waterfront Communities), Ontario M5V1M5" */
export function parseRealtorAddress(text, fallback = {}) {
  const [streetRaw = '', rest = ''] = String(text ?? '').split('|');
  const out = {};
  let street = streetRaw.trim().replace(/\s+/g, ' ');
  // Two board styles for the same unit: "105 - 11 REBECCA STREET" and "11 REBECCA Street Unit# 105".
  // The unit prefix needs spaces round the dash so "267-269 HUGHSON STREET N" stays a house range.
  const prefix = street.match(/^(\w+) - (\d.*)$/);
  const suffix = street.match(/^(.*?)\s+(?:unit|suite|apt\.?)\s*#?\s*([\w-]+)$/i);
  if (prefix) { out.addressLine2 = prefix[1]; street = prefix[2]; } else if (suffix) { out.addressLine2 = suffix[2]; street = suffix[1]; }
  const m = street.match(/^(\d+[A-Za-z]?(?:-\d+[A-Za-z]?)?)\s+(.+)$/);
  if (m) { out.houseNumber = m[1]; out.streetName = titleCase(m[2]); } else if (street) out.streetName = titleCase(street);
  const postal = rest.match(/[A-Z]\d[A-Z]\s?\d[A-Z]\d\s*$/i)?.[0];
  if (postal) out.postalCode = normalizePostal(postal);
  const [cityPart, provPart = ''] = rest.replace(postal ?? '', '').split(',');
  const city = (fallback.city ?? cityPart ?? '').replace(/\s*\(.*\)\s*/, '').trim();
  if (city) out.city = city;
  const prov = provinceCode(fallback.province ?? provPart.trim());
  if (prov && /^[A-Z]{2}$/.test(prov)) out.province = prov;
  out.country = 'CA';
  return out;
}

/**
 * Land.SizeTotal is either a measurement ("24.3 x 121.5 FT", "0.06 ac") or a band the board
 * picked ("under 1/2 acre", "1/2 - 1.99 acres", "Unknown"), sometimes both joined by "|".
 * Bands are not a size, so they map to undefined.
 */
export function lotSqft(v) {
  if (v == null || v === '') return undefined;
  const first = String(v).split('|')[0].trim();
  if (!first || /unknown|under|over|\bto\b|^\d+(?:\/\d+)?\s*-\s*\d|\d+\/\d+/i.test(first)) return undefined;
  return areaSqft(first) ?? undefined;
}

function titleCase(s) {
  return s.toLowerCase().replace(/\b([a-z])/g, (c) => c.toUpperCase()).replace(/\b(Nw|Ne|Sw|Se)\b/g, (c) => c.toUpperCase());
}

export function mapPropertyType(r) {
  const b = String(pick(r, 'Building.Type') ?? '').toLowerCase();
  const p = String(pick(r, 'Property.Type') ?? '').toLowerCase();
  const own = String(pick(r, 'Property.OwnershipType') ?? '').toLowerCase();
  const style = String(pick(r, 'Building.ConstructionStyleAttachment') ?? '').toLowerCase();
  if (/land/.test(p) || /land/.test(b)) return 'land';
  if (/duplex/.test(b)) return 'duplex';
  if (/triplex|fourplex|multi/.test(b) || /multi/.test(p)) return 'multi_family';
  if (/row|town/.test(b)) return 'townhouse';
  if (/apartment/.test(b)) return /condo/.test(own) ? 'condo' : 'apartment';
  if (/semi/.test(style) || /semi/.test(b)) return 'semi_detached';
  if (/house/.test(b)) return /attached/.test(style) && !/detached/.test(style) ? 'townhouse' : 'single_detached';
  return b || p ? 'other' : undefined;
}

function transaction(r) {
  const tx = String(pick(r, 'Property.TransactionType', 'TransactionType') ?? '').toLowerCase();
  if (/lease|rent/.test(tx) || pick(r, 'Property.LeaseRent') != null) return 'lease';
  if (/sale|sold/.test(tx)) return 'sale';
  return 'unknown';
}

function phone(p) {
  if (!p) return null;
  return [p.AreaCode && `(${p.AreaCode})`, p.PhoneNumber].filter(Boolean).join(' ') || null;
}

/** Realtor.ca record -> ListingSnapshot. */
export function toSnapshot(r, adapterId = 'realtor_ca') {
  const addrText = pick(r, 'Property.Address.AddressText', 'AddressText');
  const address = parseRealtorAddress(addrText, {
    city: pick(r, 'Property.Address.City'),
    province: pick(r, 'Property.Address.ProvinceCode', 'Property.Address.Province'),
  });
  const lat = num(pick(r, 'Property.Address.Latitude', 'Latitude'));
  const lng = num(pick(r, 'Property.Address.Longitude', 'Longitude'));
  const board = pick(r, 'UploadedBy', 'Board');
  const mlsNumber = pick(r, 'MlsNumber') ?? undefined;
  const propertyKey = addressKey(address);
  const listedAt = iso(pick(r, 'InsertedDateUTC', 'ListingDate'));
  const statusRaw = String(pick(r, 'StatusText', 'Property.TransactionType', 'TransactionType') ?? '') || undefined;
  const sqft = areaSqft(pick(r, 'Building.SizeInterior', 'SizeInterior')) ?? undefined;
  const lot = lotSqft(pick(r, 'Land.SizeTotal'));
  const photos = (pick(r, 'Property.Photo') ?? []).map?.((p) => (typeof p === 'string' ? p : p.HighResPath || p.MedResPath || p.LowResPath)).filter(Boolean) ?? [];
  const agent = Array.isArray(r.Individual) ? r.Individual[0] : null;
  const half = num(pick(r, 'Building.HalfBathTotal')) ?? undefined;
  const total = num(pick(r, 'Building.BathroomTotal')) ?? undefined;
  const parking = num(pick(r, 'Property.ParkingSpaceTotal')) ?? undefined;
  const sold = transaction(r) === 'sale' && /sold/i.test(statusRaw ?? '');

  const snap = {
    propertyKey,
    listingKey: mlsNumber ? `${board ?? adapterId}:${mlsNumber}` : `${propertyKey}:${listedAt ?? 'first-seen'}`,
    mlsNumber,
    board: board ? String(board) : undefined,
    address: { ...address, ...(lat != null && lng != null && { lat, lng }) },
    coordinates: lat != null && lng != null ? { lat, lng } : undefined,
    listingStatus: sold ? 'sold' : (String(pick(r, 'StatusId')) === '1' ? 'active' : canonicalListingStatus(statusRaw)),
    listingStatusRaw: statusRaw,
    transactionType: transaction(r),
    listPrice: num(pick(r, 'Property.PriceUnformattedValue', 'Property.Price')) ?? undefined,
    propertyType: mapPropertyType(r),
    propertyTypeRaw: [pick(r, 'Building.Type'), pick(r, 'Property.Type'), pick(r, 'Property.OwnershipType')].filter(Boolean).join(' / ') || undefined,
    floorAreaSqft: sqft,
    floorAreaSqm: sqft != null ? Math.round(sqft / SQFT_PER_SQM) : undefined,
    bedrooms: beds(pick(r, 'Building.Bedrooms')),
    bathrooms: total,
    halfBathCount: half,
    fullBathCount: total != null && half != null ? total - half : undefined,
    parkingSpaces: parking,
    lotSqft: lot,
    lotSqm: lot != null ? Math.round(lot / SQFT_PER_SQM) : undefined,
    taxesAnnual: num(pick(r, 'Property.TaxAmount')) ?? undefined,
    listedAt,
    updatedAt: iso(pick(r, 'LastUpdated')),
    description: capBytes(pick(r, 'PublicRemarks'), DESC_CAP),
    photoCount: photos.length,
    photoUrls: photos.slice(0, PHOTO_CAP),
    listingAgent: agent ? {
      name: agent.Name ?? undefined,
      position: agent.Position ?? undefined,
      brokerageName: agent.Organization?.Name ?? undefined,
      agentId: agent.IndividualID != null ? String(agent.IndividualID) : undefined,
      officeId: agent.Organization?.OrganizationID != null ? String(agent.Organization.OrganizationID) : undefined,
      phones: (agent.Phones ?? []).map(phone).filter(Boolean),
    } : undefined,
    // Debug id only. No page URL: the spec keeps source URLs out until the source's terms allow it.
    raw: { id: pick(r, 'Id') ?? undefined },
  };
  return JSON.parse(JSON.stringify(snap)); // drop undefined keys
}

/** Bounding box around a circle, padded slightly so edge listings come back for the haversine check. */
export function bbox({ lat, lng }, radiusMeters) {
  const r = radiusMeters * 1.05;
  const dLat = r / 111320;
  const dLng = r / (111320 * Math.cos((lat * Math.PI) / 180));
  return { latMin: lat - dLat, latMax: lat + dLat, lngMin: lng - dLng, lngMax: lng + dLng };
}

export function mapUrl(b) {
  const f = (n) => n.toFixed(6);
  return 'https://www.realtor.ca/map#ZoomLevel=14'
    + `&Center=${f((b.latMin + b.latMax) / 2)}%2C${f((b.lngMin + b.lngMax) / 2)}`
    + `&LatitudeMax=${f(b.latMax)}&LongitudeMax=${f(b.lngMax)}&LatitudeMin=${f(b.latMin)}&LongitudeMin=${f(b.lngMin)}`
    + '&Sort=6-D&PropertyTypeGroupID=1&TransactionTypeId=2&PropertySearchTypeId=0&Currency=CAD';
}

export function quadrants(b) {
  const latMid = (b.latMin + b.latMax) / 2;
  const lngMid = (b.lngMin + b.lngMax) / 2;
  return [
    { latMin: b.latMin, latMax: latMid, lngMin: b.lngMin, lngMax: lngMid },
    { latMin: b.latMin, latMax: latMid, lngMin: lngMid, lngMax: b.lngMax },
    { latMin: latMid, latMax: b.latMax, lngMin: b.lngMin, lngMax: lngMid },
    { latMin: latMid, latMax: b.latMax, lngMin: lngMid, lngMax: b.lngMax },
  ];
}

/** True when the tile touches the circle (closest point of the tile is within the radius). */
function touches(b, centre, radiusMeters) {
  const p = { lat: Math.min(Math.max(centre.lat, b.latMin), b.latMax), lng: Math.min(Math.max(centre.lng, b.lngMin), b.lngMax) };
  return distanceMeters(centre, p) <= radiusMeters * 1.05;
}

const same = (a, b) => String(a ?? '').trim().toLowerCase() === String(b ?? '').trim().toLowerCase();
const streetStem = (s) => String(s ?? '').toLowerCase().split(/\s+/)[0];

/**
 * @param {object} o
 * @param {number} o.maxListings  per Apify run. A run that comes back full is split into four
 *   tiles and re-read, up to maxSplits levels (2 -> at most 16 tiles), so a dense 3 km circle
 *   still gets a complete read. If the deepest tile is still full, the page is complete: false.
 */
export function createRealtorCaAdapter({ id = 'realtor_ca', runActor = defaultRunActor, maxListings = 500, maxSplits = 2, addressRadiusMeters = 150, log = () => {} } = {}) {
  async function runTile(b, ctx) {
    const timeoutSec = ctx?.deadlineAt ? Math.max(60, Math.floor((Date.parse(ctx.deadlineAt) - Date.now()) / 1000)) : 1800;
    try {
      // Feed credential namespaced by adapter id (spec), with the shared APIFY_TOKEN as a fallback.
      // A missing token surfaces from the Apify client as "APIFY_TOKEN is not set" -> config error.
      const token = process.env.REALTOR_CA_APIFY_TOKEN || process.env.APIFY_TOKEN || undefined;
      return await runActor(ACTOR_ID, {
        startUrls: [{ url: mapUrl(b) }],
        maxListings, numberOfWorkers: 3, getDetails: true, simplifyOutput: false,
      }, { timeoutSec, log: () => {}, token });
    } catch (e) {
      const msg = String(e.message);
      if (/APIFY_TOKEN is not set/.test(msg)) throw new AdapterError('config', msg);
      if (/-> 401|-> 403/.test(msg)) throw new AdapterError('auth', 'Apify rejected the token');
      if (/-> 429/.test(msg)) throw new AdapterError('rate_limited', 'Apify rate limited the request', { retryAfterMs: 60e3 });
      throw new AdapterError('transient', msg.slice(0, 300));
    }
  }

  async function read(centre, radiusMeters, ctx) {
    const items = new Map(); // realtor.ca Id -> record (tiles overlap at their edges)
    const warnings = [];
    let truncated = 0;
    let runs = 0;
    const walk = async (b, depth) => {
      const got = await runTile(b, ctx);
      runs++;
      if (got.length >= maxListings) {
        if (depth < maxSplits) {
          for (const q of quadrants(b)) if (touches(q, centre, radiusMeters)) await walk(q, depth + 1);
          return;
        }
        truncated++;
      }
      for (const r of got) items.set(String(pick(r, 'Id') ?? pick(r, 'MlsNumber') ?? items.size), r);
    };
    await walk(bbox(centre, radiusMeters), 0);

    const listings = [];
    for (const r of items.values()) {
      try { listings.push(toSnapshot(r, id)); } catch { warnings.push('unparsable record skipped'); }
    }
    if (truncated) warnings.push(`${truncated} tile(s) still hit the ${maxListings}-listing cap after ${maxSplits} splits`);
    const complete = !truncated && !warnings.length;
    log('info', 'adapter read', { adapter: id, runs, items: items.size, complete });
    return { listings, complete, retrievedAt: new Date().toISOString(), sourceName: 'realtor.ca public listings (Apify)', warnings, runs };
  }

  return {
    id,
    async findListings(query, ctx) {
      if (query.kind === 'neighbourhood') return read(query.centre, query.radiusMeters, ctx);
      const a = query.address;
      if (a.lat == null || a.lng == null) {
        throw new AdapterError('config', 'address has no coordinates; configure GEOCODER or hire with address.lat/lng');
      }
      const page = await read({ lat: a.lat, lng: a.lng }, addressRadiusMeters, ctx);
      page.listings = page.listings.filter((l) => same(l.address.houseNumber, a.houseNumber)
        && streetStem(l.address.streetName) === streetStem(a.streetName)
        && same(l.address.city, a.city)
        && (!a.addressLine2 || same(l.address.addressLine2, a.addressLine2)));
      return page;
    },
    // Realtor.ca has no by-MLS-number lookup in this actor; the generator re-reads the watch query.
    async getListing() { return null; },
  };
}

