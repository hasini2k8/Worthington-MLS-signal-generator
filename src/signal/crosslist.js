// Cross-board listings: in Ontario one home is often posted on two or three boards (TRREB,
// Cornerstone, Niagara...) with a different MLS number on each. In a live Hamilton read, 50
// listings were only 31 homes. Without merging, every watch would get 2-3 signals per home.
//
// Copies are merged when they sit at the same address (see looseKey below) and look like the
// same offer: same status, bedroom counts within one (when both have one) and list prices within
// PRICE_TOLERANCE. A sold listing and a new one at the same address stay apart (that is a relist).
// Once merged, copies stay merged (snap.aliases) even if one board changes price a day before the
// other. The merged listing keeps one stable listingKey for its whole life: the first copy seen.
// When that copy disappears and another board's copy remains, the listing continues under the
// stable key; nothing is reported removed or relisted. Every copy is named in alsoListedAs.

const PRICE_TOLERANCE = 0.03;

// Boards write one street differently ("66 BAY STREET" / "66 Bay Street S", "112 King Street" /
// "112 King Street E") and units with or without leading zeros ("0413" / "413"). Copies are
// grouped on city + house number + unit + the street's core name; a direction only separates two
// copies when both state one and they differ (King St E is not King St W).
const DIRS = new Set(['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw', 'north', 'south', 'east', 'west']);
const TYPES = new Set(['street', 'st', 'avenue', 'ave', 'road', 'rd', 'drive', 'dr', 'boulevard', 'blvd', 'crescent', 'cres', 'court', 'ct',
  'lane', 'ln', 'place', 'pl', 'way', 'terrace', 'terr', 'trail', 'trl', 'parkway', 'pkwy', 'square', 'sq', 'circle', 'cir', 'gate', 'grove', 'grv', 'heights', 'hts']);
function street(name) {
  const words = String(name ?? '').toLowerCase().replace(/[.,]/g, '').split(/\s+/).filter(Boolean);
  let dir = null;
  while (words.length > 1 && DIRS.has(words.at(-1))) dir = words.pop()[0] + (dir ?? '');
  while (words.length > 1 && TYPES.has(words.at(-1))) words.pop();
  return { core: words.join(' '), dir };
}
const unitOf = (a) => String(a?.addressLine2 ?? '').toLowerCase().replace(/^0+(?=\w)/, '');
const looseKey = (l) => [String(l.address?.city ?? '').toLowerCase(), String(l.address?.houseNumber ?? '').toLowerCase(), unitOf(l.address), street(l.address?.streetName).core].join('|');
const sameStreet = (a, b) => { const x = street(a.address?.streetName).dir; const y = street(b.address?.streetName).dir; return !x || !y || x === y; };

// Bedrooms within one: boards disagree on whether a den counts ("2 + 1" vs "2").
const sameOffer = (a, b) => a.listingStatus === b.listingStatus && sameStreet(a, b)
  && (a.bedrooms == null || b.bedrooms == null || Math.abs(a.bedrooms - b.bedrooms) <= 1)
  && (a.listPrice == null || b.listPrice == null || Math.abs(a.listPrice - b.listPrice) <= PRICE_TOLERANCE * Math.max(a.listPrice, b.listPrice));

const byAge = (a, b) => String(a.listedAt ?? '9999').localeCompare(String(b.listedAt ?? '9999')) || a.listingKey.localeCompare(b.listingKey);

/**
 * @param {object[]} listings  sale listings in this watch's set, one per listingKey
 * @param {object} snap        the contract snapshot (reads snap.listings, writes snap.aliases)
 * @param {Map<string,string>} [outside]  listingKey -> leftReason; re-keyed to stable keys
 * @returns {object[]} one listing per home, listingKey = stable key, plus alsoListedAs
 */
export function mergeCrossListings(listings, snap, outside) {
  snap.aliases ??= {};
  const aliases = snap.aliases;
  const stableOf = (key) => aliases[key] ?? key;

  const groups = new Map();
  for (const l of listings) {
    const k = looseKey(l);
    const g = groups.get(k) ?? [];
    g.push(l);
    groups.set(k, g);
  }

  const out = [];
  for (const group of groups.values()) {
    // Clusters: sticky membership first, then same-offer matching.
    const clusters = new Map(); // stableKey -> members
    const loose = [];
    for (const l of group) {
      const s = stableOf(l.listingKey);
      if (s !== l.listingKey || snap.listings[s]) (clusters.get(s) ?? clusters.set(s, []).get(s)).push(l);
      else loose.push(l);
    }
    for (const l of loose.sort(byAge)) {
      const hit = [...clusters.entries()].find(([, members]) => members.every((m) => sameOffer(m, l)));
      if (hit) hit[1].push(l);
      else clusters.set(l.listingKey, [l]);
    }

    for (const [stable, members] of clusters) {
      members.sort(byAge);
      const rep = members.find((m) => m.listingKey === stable) ?? members[0];
      const prev = snap.listings[stable]?.snapshot;
      const id = rep.listingKey === stable ? rep : (prev ?? rep);
      const merged = {
        ...rep,
        listingKey: stable,
        mlsNumber: id.mlsNumber,
        board: id.board,
      };
      const copies = members.filter((m) => m.listingKey !== stable)
        .map((m) => ({ listingKey: m.listingKey, board: m.board, mlsNumber: m.mlsNumber }));
      if (copies.length) merged.alsoListedAs = copies;
      else delete merged.alsoListedAs;
      for (const m of members) if (m.listingKey !== stable) aliases[m.listingKey] = stable;
      out.push(merged);
    }
  }

  if (outside) for (const [key, reason] of [...outside]) if (aliases[key] && !outside.has(aliases[key])) outside.set(aliases[key], reason);
  return out;
}

/** Resolves a listingId given to /messages (any board copy) to the stable key. */
export const stableKeyFor = (snap, listingKey) => snap.aliases?.[listingKey] ?? listingKey;
