// Postgres storage for the MLS database (DATABASE_URL; see src/pg.js).
// One row per listing (uid), plus a price/status history table so re-scrapes build a
// timeline: price drops, status changes and sold events. Column names keep the schema's
// camelCase, so they are always double-quoted in SQL.
import { connect } from './pg.js';
import { FIELD_NAMES } from './schema.js';

const NUMERIC = new Set(['listPrice', 'soldPrice', 'latitude', 'longitude', 'bedrooms', 'bathrooms',
  'livingAreaSqft', 'lotSizeSqft', 'yearBuilt', 'daysOnMarket', 'hoaFee', 'taxAnnual']);
const JSONB = new Set(['photos']);

const q = (n) => `"${n}"`;
const colType = (n) => (NUMERIC.has(n) ? 'double precision' : JSONB.has(n) ? 'jsonb' : 'text');

export const SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS listings (
    ${FIELD_NAMES.map((n) => `${q(n)} ${colType(n)}${n === 'uid' ? ' PRIMARY KEY' : ''}`).join(',\n    ')},
    raw jsonb
  );
  CREATE INDEX IF NOT EXISTS idx_listings_geo ON listings ("country", "status", "latitude", "longitude");
  CREATE INDEX IF NOT EXISTS idx_listings_mls ON listings ("mlsNumber");
  CREATE INDEX IF NOT EXISTS idx_listings_source_id ON listings ("sourceId");
  CREATE TABLE IF NOT EXISTS history (
    id bigserial PRIMARY KEY,
    uid text NOT NULL,
    "observedAt" text NOT NULL,
    status text,
    "listPrice" double precision,
    "soldPrice" double precision
  );
  CREATE INDEX IF NOT EXISTS idx_history_uid ON history (uid);
`;

/** Connects (DATABASE_URL, or the given url) and creates the tables if they are missing. */
export async function openDb(url) {
  const db = await connect(url);
  for (const stmt of SCHEMA_SQL.split(';').map((s) => s.trim()).filter(Boolean)) await db.query(stmt);
  return db;
}

export const closeDb = (db) => db?.end();

const NAMES = [...FIELD_NAMES, 'raw'];
const UPSERT_SQL = `INSERT INTO listings (${NAMES.map(q).join(',')})
  VALUES (${NAMES.map((n, i) => `$${i + 1}${n === 'raw' || JSONB.has(n) ? '::jsonb' : ''}`).join(',')})
  ON CONFLICT (uid) DO UPDATE SET ${NAMES.filter((n) => n !== 'uid').map((n) => `${q(n)} = EXCLUDED.${q(n)}`).join(', ')}`;

/** Inserts or updates listings. Returns counts of new / updated / changed (price or status). */
export async function upsert(db, records, raws = []) {
  const stats = { inserted: 0, updated: 0, changed: 0 };
  await db.tx(async (run) => {
    for (const [i, rec] of records.entries()) {
      const [before] = await run('SELECT status, "listPrice", "soldPrice" FROM listings WHERE uid = $1 FOR UPDATE', [rec.uid]);
      const values = FIELD_NAMES.map((n) => (JSONB.has(n) ? JSON.stringify(rec[n] ?? []) : rec[n] ?? null));
      await run(UPSERT_SQL, [...values, raws[i] ? JSON.stringify(raws[i]) : null]);
      const changed = !before || before.status !== rec.status || before.listPrice !== rec.listPrice || before.soldPrice !== rec.soldPrice;
      if (changed) {
        await run('INSERT INTO history (uid, "observedAt", status, "listPrice", "soldPrice") VALUES ($1,$2,$3,$4,$5)',
          [rec.uid, rec.ingestedAt, rec.status, rec.listPrice, rec.soldPrice]);
      }
      if (!before) stats.inserted++;
      else { stats.updated++; if (changed) stats.changed++; }
    }
  });
  return stats;
}

function hydrate(row) {
  if (!row) return row ?? undefined;
  const { raw, ...rest } = row;
  const photos = typeof rest.photos === 'string' ? JSON.parse(rest.photos) : rest.photos;
  return { ...rest, photos: Array.isArray(photos) ? photos : [] };
}

/** Flexible query. filters: { country, status, city, source, minPrice, maxPrice, minBeds, limit } */
export async function query(db, f = {}) {
  const where = [];
  const args = [];
  const arg = (v) => { args.push(v); return `$${args.length}`; };
  const eq = (col, v) => { if (v) where.push(`lower(${q(col)}) = lower(${arg(v)})`); };
  eq('country', f.country); eq('status', f.status); eq('source', f.source);
  if (f.city) where.push(`"city" ILIKE ${arg(`%${f.city}%`)}`);
  if (f.minPrice) where.push(`COALESCE("soldPrice", "listPrice") >= ${arg(Number(f.minPrice))}`);
  if (f.maxPrice) where.push(`COALESCE("soldPrice", "listPrice") <= ${arg(Number(f.maxPrice))}`);
  if (f.minBeds) where.push(`"bedrooms" >= ${arg(Number(f.minBeds))}`);
  const sql = `SELECT * FROM listings ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
    ORDER BY COALESCE("soldDate", "lastUpdated", "ingestedAt") DESC NULLS LAST, uid
    LIMIT ${arg(Number(f.limit) || 10000)}`;
  return (await db.query(sql, args)).map(hydrate);
}

export async function getListing(db, key) {
  const [row] = await db.query('SELECT * FROM listings WHERE uid = $1 OR "mlsNumber" = $1 OR "sourceId" = $1 LIMIT 1', [key]);
  return hydrate(row);
}

export function getHistory(db, uid) {
  return db.query('SELECT "observedAt", status, "listPrice", "soldPrice" FROM history WHERE uid = $1 ORDER BY "observedAt", id', [uid]);
}

export function stats(db) {
  return db.query(`SELECT country, source, status, COUNT(*)::int AS n,
      ROUND(AVG(COALESCE("soldPrice", "listPrice")))::double precision AS "avgPrice"
    FROM listings GROUP BY country, source, status ORDER BY country, source, status`);
}
