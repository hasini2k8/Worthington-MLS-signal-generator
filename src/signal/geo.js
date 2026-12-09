// Geodesic distance and the pluggable geocoder (spec: Geocoder).
import { provinceCode } from '../schema.js';

const R = 6371008.8;
export function distanceMeters(a, b) {
  const rad = (d) => (d * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

/** Geocoder that never resolves. Assign still accepts complete structured addresses. */
export const nullGeocoder = { id: 'none', async canonicalize() { return null; } };

/**
 * OpenStreetMap Nominatim (structured search). Usage policy: identify the app in User-Agent,
 * max 1 request/second, no bulk geocoding. Self-host or swap vendors for real volume.
 */
export function nominatimGeocoder({ baseUrl = 'https://nominatim.openstreetmap.org', userAgent, fetchImpl = fetch, timeoutMs = 10_000 } = {}) {
  if (!userAgent) throw new Error('GEOCODER_USER_AGENT is required for the nominatim geocoder');
  let last = 0;
  return {
    id: 'nominatim',
    async canonicalize(a) {
      const wait = last + 1100 - Date.now();
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      last = Date.now();
      const q = new URLSearchParams({
        street: `${a.houseNumber} ${a.streetName}`, city: a.city, country: a.country ?? 'CA',
        format: 'jsonv2', addressdetails: '1', limit: '1',
      });
      if (a.province) q.set('state', a.province);
      if (a.postalCode) q.set('postalcode', a.postalCode);
      let hit;
      try {
        const res = await fetchImpl(`${baseUrl}/search?${q}`, { headers: { 'User-Agent': userAgent, Accept: 'application/json' }, signal: AbortSignal.timeout(timeoutMs) });
        if (!res.ok) return null;
        [hit] = await res.json();
      } catch { return null; }
      const d = hit?.address;
      if (!d?.house_number || !d?.road) return null;
      const prov = provinceCode(d.state);
      return {
        houseNumber: d.house_number,
        streetName: d.road,
        ...(a.addressLine2 && { addressLine2: a.addressLine2 }),
        city: d.city ?? d.town ?? d.village ?? d.municipality ?? a.city,
        ...(prov && /^[A-Z]{2}$/.test(prov) && { province: prov }),
        ...((d.postcode ?? a.postalCode) && { postalCode: d.postcode ?? a.postalCode }),
        country: String(d.country_code ?? a.country ?? 'CA').toUpperCase(),
        lat: Number(hit.lat),
        lng: Number(hit.lon),
        placeId: `osm:${hit.osm_type}:${hit.osm_id}`,
      };
    },
  };
}

/**
 * Geocodio (recommended in the decision memo: results may be stored, covers Canada and the US).
 * Structured forward geocoding; only a precise hit (rooftop, point or interpolated house number)
 * with a house number and street counts, otherwise null and the hire keeps its own parts. The API
 * key goes in the query string as Geocodio documents; the URL is never logged.
 */
export function geocodioGeocoder({ apiKey, baseUrl = 'https://api.geocod.io/v1.7', fetchImpl = fetch, timeoutMs = 10_000 } = {}) {
  if (!apiKey) throw new Error('GEOCODIO_API_KEY is required for the geocodio geocoder');
  const PRECISE = new Set(['rooftop', 'point', 'range_interpolation', 'nearest_rooftop_match']);
  return {
    id: 'geocodio',
    async canonicalize(a) {
      const q = new URLSearchParams({ street: `${a.houseNumber} ${a.streetName}`, city: a.city, country: (a.country ?? 'CA') === 'CA' ? 'Canada' : 'USA', limit: '1', api_key: apiKey });
      if (a.province) q.set('state', a.province);
      if (a.postalCode) q.set('postal_code', a.postalCode);
      let hit;
      try {
        const res = await fetchImpl(`${baseUrl.replace(/\/+$/, '')}/geocode?${q}`, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(timeoutMs) });
        if (!res.ok) return null;
        [hit] = (await res.json())?.results ?? [];
      } catch { return null; }
      const c = hit?.address_components;
      if (!c?.number || !(c.formatted_street || c.street) || !PRECISE.has(hit.accuracy_type)) return null;
      const prov = c.state && /^[A-Z]{2}$/i.test(c.state) ? c.state.toUpperCase() : null;
      return {
        houseNumber: String(c.number),
        streetName: c.formatted_street ?? [c.predirectional, c.street, c.suffix, c.postdirectional].filter(Boolean).join(' '),
        ...(a.addressLine2 && { addressLine2: a.addressLine2 }),
        city: c.city ?? a.city,
        ...(prov && { province: prov }),
        ...((c.zip ?? a.postalCode) && { postalCode: c.zip ?? a.postalCode }),
        country: String(c.country ?? a.country ?? 'CA').toUpperCase().slice(0, 2),
        lat: Number(hit.location?.lat),
        lng: Number(hit.location?.lng),
      };
    },
  };
}
