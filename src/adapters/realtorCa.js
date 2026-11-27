// Maps records from the Apify actor `scrapemind/realtor-ca-scraper` into the unified schema.
// Handles both the nested default output and the flat `simplifyOutput: true` / summary keys.
import { finalize, num, areaSqft, isoDate, pick, provinceCode } from '../schema.js';

export const ACTOR_ID = 'scrapemind/realtor-ca-scraper';

function phoneText(p) {
  if (!p) return null;
  if (typeof p === 'string') return p;
  return [p.AreaCode && `(${p.AreaCode})`, p.PhoneNumber].filter(Boolean).join(' ') || null;
}

function status(r) {
  const tx = String(pick(r, 'Property.TransactionType', 'TransactionType') ?? '').toLowerCase();
  const statusId = String(pick(r, 'StatusId') ?? '');
  if (/sold/.test(tx)) return 'Sold';
  if (/lease|rent/.test(tx)) return 'ForRent';
  if (statusId === '1' || /sale/.test(tx)) return 'Active';
  return 'Unknown';
}

/** Realtor.ca writes "3 + 1" for 3 above-grade + 1 below-grade bedrooms; count both. */
function beds(v) {
  if (v == null || v === '') return null;
  const parts = String(v).split('+').map(num).filter((x) => x != null);
  return parts.length ? parts.reduce((a, b) => a + b, 0) : null;
}

/** "1304 - 629 KING STREET W|Toronto (Waterfront Communities), Ontario M5V1M5" */
function splitAddress(text) {
  if (!text) return {};
  const [street, rest = ''] = String(text).split('|');
  const postal = rest.match(/[A-Z]\d[A-Z]\s?\d[A-Z]\d\s*$/i)?.[0]?.replace(/\s/g, '').toUpperCase() ?? null;
  return { street: street.trim(), postal };
}

export function mapRealtorCa(r) {
  const addrText = pick(r, 'Property.Address.AddressText', 'Address', 'AddressText');
  const { street, postal } = splitAddress(addrText);
  const agent = Array.isArray(r.Individual) ? r.Individual[0] : null;
  const photos = (pick(r, 'Property.Photo') ?? pick(r, 'Photos') ?? [])
    .map?.((p) => (typeof p === 'string' ? p : p.HighResPath || p.MedResPath || p.LowResPath)) ?? [];
  const parking = (pick(r, 'Property.Parking') ?? []).map?.((p) => p.Name).filter(Boolean).join(', ') || null;
  const rel = pick(r, 'RelativeURLEn', 'RelativeDetailsURL');
  const st = status(r);

  return finalize({
    source: 'realtor_ca',
    sourceId: String(pick(r, 'Id', 'MlsNumber')),
    country: 'CA',
    mlsNumber: pick(r, 'MlsNumber'),
    status: st,
    transactionType: st === 'ForRent' ? 'Lease' : 'Sale',
    listPrice: num(pick(r, 'Property.PriceUnformattedValue', 'Property.Price', 'Price', 'Property.LeaseRent')),
    currency: 'CAD',
    propertyType: pick(r, 'Property.Type', 'PropertyType'),
    buildingType: pick(r, 'Building.Type', 'BuildingType'),
    streetAddress: street || null,
    city: pick(r, 'Property.Address.City', 'City'),
    stateOrProvince: provinceCode(pick(r, 'Property.Address.ProvinceCode', 'Property.Address.Province', 'Province')),
    postalCode: postal ?? pick(r, 'PostalCode'),
    latitude: num(pick(r, 'Property.Address.Latitude', 'Latitude')),
    longitude: num(pick(r, 'Property.Address.Longitude', 'Longitude')),
    bedrooms: beds(pick(r, 'Building.Bedrooms', 'Bedrooms')),
    bathrooms: num(pick(r, 'Building.BathroomTotal', 'BathroomTotal')),
    livingAreaSqft: areaSqft(pick(r, 'Building.SizeInterior', 'SizeInterior')),
    lotSizeSqft: areaSqft(pick(r, 'Land.SizeTotal', 'LandSizeTotal')),
    hoaFee: num(pick(r, 'Property.MaintenanceFee', 'MaintenanceFee')),
    taxAnnual: num(pick(r, 'Property.TaxAmount', 'TaxAmount')),
    heating: pick(r, 'Building.HeatingType', 'HeatingType'),
    parking,
    description: pick(r, 'PublicRemarks'),
    photos,
    listingUrl: rel ? (String(rel).startsWith('http') ? rel : `https://www.realtor.ca${rel}`) : null,
    agentName: agent?.Name ?? pick(r, 'AgentName'),
    agentPhone: phoneText(agent?.Phones?.[0]) ?? pick(r, 'AgentPhone'),
    brokerage: agent?.Organization?.Name ?? pick(r, 'OrganizationName'),
    board: pick(r, 'UploadedBy'),
    lastUpdated: isoDate(pick(r, 'LastUpdated')),
  });
}
