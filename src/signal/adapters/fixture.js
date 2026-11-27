// In-memory adapter for tests and local development. Holds ListingSnapshots and answers
// queries the way a real source would: everything near the query, leases included.
import { readFileSync } from 'node:fs';
import { AdapterError } from './errors.js';
import { distanceMeters } from '../geo.js';

export function createFixtureAdapter({ id = 'fixture', listings = [], file, now = () => Date.now() } = {}) {
  const state = {
    listings: file ? JSON.parse(readFileSync(file, 'utf8')) : [...listings],
    fail: null,        // AdapterError to throw on the next call(s)
    complete: true,
    calls: 0,
  };
  const near = (l, centre, r) => l.coordinates && distanceMeters(centre, l.coordinates) <= r;
  return {
    id,
    state,
    async findListings(query) {
      state.calls++;
      if (file) state.listings = JSON.parse(readFileSync(file, 'utf8')); // edits to the file show up on the next read
      if (state.fail) throw state.fail;
      let out;
      if (query.kind === 'neighbourhood') out = state.listings.filter((l) => near(l, query.centre, query.radiusMeters * 1.5));
      else {
        const a = query.address;
        const eq = (x, y) => String(x ?? '').toLowerCase() === String(y ?? '').toLowerCase();
        out = state.listings.filter((l) => eq(l.address.houseNumber, a.houseNumber) && eq(l.address.city, a.city)
          && String(l.address.streetName).toLowerCase().split(' ')[0] === String(a.streetName).toLowerCase().split(' ')[0]
          && (!a.addressLine2 || eq(l.address.addressLine2, a.addressLine2)));
      }
      return { listings: structuredClone(out), complete: state.complete, retrievedAt: new Date(now()).toISOString(), sourceName: 'fixture' };
    },
    async getListing(listingKey) {
      if (state.fail) throw state.fail;
      return structuredClone(state.listings.find((l) => l.listingKey === listingKey) ?? null);
    },
    failWith(kind, message = kind) { state.fail = new AdapterError(kind, message); },
    heal() { state.fail = null; },
  };
}
