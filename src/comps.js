// Comparable sales: nearby sold listings similar to a subject property.

const R_KM = 6371;
export function distanceKm(a, b) {
  const rad = (d) => (d * Math.PI) / 180;
  const dLat = rad(b.latitude - a.latitude);
  const dLon = rad(b.longitude - a.longitude);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.latitude)) * Math.cos(rad(b.latitude)) * Math.sin(dLon / 2) ** 2;
  return 2 * R_KM * Math.asin(Math.sqrt(h));
}

/**
 * @param subject listing record
 * @param candidates listing records (any status; non-sold ones are ignored unless includeActive)
 * @param opts { radiusKm=2, bedTolerance=1, sqftTolerance=0.25, monthsBack=12, limit=10, includeActive=false }
 */
export function findComps(subject, candidates, opts = {}) {
  const { radiusKm = 2, bedTolerance = 1, sqftTolerance = 0.25, monthsBack = 12, limit = 10, includeActive = false } = opts;
  if (subject.latitude == null || subject.longitude == null) return { comps: [], summary: null };
  const cutoff = Date.now() - monthsBack * 30.44 * 86400e3;

  const comps = candidates
    .filter((c) => c.uid !== subject.uid && c.latitude != null && c.longitude != null)
    .filter((c) => (includeActive ? ['Sold', 'Active', 'Pending'].includes(c.status) : c.status === 'Sold'))
    .filter((c) => c.status !== 'Sold' || !c.soldDate || new Date(c.soldDate).getTime() >= cutoff)
    .filter((c) => subject.bedrooms == null || c.bedrooms == null || Math.abs(c.bedrooms - subject.bedrooms) <= bedTolerance)
    .filter((c) => !subject.livingAreaSqft || !c.livingAreaSqft
      || Math.abs(c.livingAreaSqft - subject.livingAreaSqft) / subject.livingAreaSqft <= sqftTolerance)
    .map((c) => {
      const price = c.soldPrice ?? c.listPrice;
      // Sold with no disclosed sale price (non-disclosure states): falls back to last list price.
      const priceIsList = c.status === 'Sold' && c.soldPrice == null;
      return { ...c, priceIsList, distanceKm: +distanceKm(subject, c).toFixed(2), price, pricePerSqft: price && c.livingAreaSqft ? Math.round(price / c.livingAreaSqft) : null };
    })
    .filter((c) => c.distanceKm <= radiusKm && c.price)
    .sort((a, b) => a.distanceKm - b.distanceKm)
    .slice(0, limit);

  return { comps, summary: summarize(subject, comps) };
}

const median = (xs) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

function summarize(subject, comps) {
  if (!comps.length) return null;
  const prices = comps.map((c) => c.price);
  const ppsf = comps.map((c) => c.pricePerSqft).filter(Boolean);
  const medPpsf = median(ppsf);
  return {
    count: comps.length,
    undisclosed: comps.filter((c) => c.priceIsList).length,
    medianPrice: median(prices),
    minPrice: Math.min(...prices),
    maxPrice: Math.max(...prices),
    medianPricePerSqft: medPpsf,
    // Rough estimate only: median $/sqft of comps x subject size.
    estimatedValue: medPpsf && subject.livingAreaSqft ? Math.round(medPpsf * subject.livingAreaSqft) : median(prices),
  };
}
