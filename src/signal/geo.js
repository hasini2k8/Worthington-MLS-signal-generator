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
export function nominatimGeocoder({ baseUrl = 'https://nominatim.openstreetmap.org', userAgent, fetchImpl = fetch } = {}) {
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
        const res = await fetchImpl(`${baseUrl}/search?${q}`, { headers: { 'User-Agent': userAgent, Accept: 'application/json' } });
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
