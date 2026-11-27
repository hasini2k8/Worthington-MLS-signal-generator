// SQLite storage using Node's built-in node:sqlite (Node >= 22.13, no install needed).
// One row per listing (uid), plus a price/status history table so re-scrapes build a
// timeline: price drops, status changes and sold events.
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { FIELD_NAMES } from './schema.js';

const NUMERIC = new Set(['listPrice', 'soldPrice', 'latitude', 'longitude', 'bedrooms', 'bathrooms',
  'livingAreaSqft', 'lotSizeSqft', 'yearBuilt', 'daysOnMarket', 'hoaFee', 'taxAnnual']);

export function openDb(path = process.env.MLS_DB ?? 'data/mls.db') {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  const cols = FIELD_NAMES.map((n) => `"${n}" ${NUMERIC.has(n) ? 'REAL' : 'TEXT'}${n === 'uid' ? ' PRIMARY KEY' : ''}`);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS listings (${cols.join(', ')}, raw TEXT);
    CREATE INDEX IF NOT EXISTS idx_listings_geo ON listings(country, status, latitude, longitude);
    CREATE INDEX IF NOT EXISTS idx_listings_mls ON listings(mlsNumber);
    CREATE TABLE IF NOT EXISTS history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      uid TEXT NOT NULL, observedAt TEXT NOT NULL, status TEXT, listPrice REAL, soldPrice REAL
    );
    CREATE INDEX IF NOT EXISTS idx_history_uid ON history(uid);
  `);
  return db;
}

/** Inserts or updates listings. Returns counts of new / updated / changed (price or status). */
export function upsert(db, records, raws = []) {
  const names = [...FIELD_NAMES, 'raw'];
  const insert = db.prepare(`INSERT INTO listings (${names.map((n) => `"${n}"`).join(',')})
    VALUES (${names.map(() => '?').join(',')})
    ON CONFLICT(uid) DO UPDATE SET ${names.filter((n) => n !== 'uid').map((n) => `"${n}"=excluded."${n}"`).join(',')}`);
  const prev = db.prepare('SELECT status, listPrice, soldPrice FROM listings WHERE uid = ?');
  const hist = db.prepare('INSERT OR IGNORE INTO history (uid, observedAt, status, listPrice, soldPrice) VALUES (?,?,?,?,?)');

  const stats = { inserted: 0, updated: 0, changed: 0 };
  db.exec('BEGIN');
  try {
    records.forEach((rec, i) => {
      const before = prev.get(rec.uid);
      const values = FIELD_NAMES.map((n) => (n === 'photos' ? JSON.stringify(rec.photos) : rec[n]));
      insert.run(...values, raws[i] ? JSON.stringify(raws[i]) : null);
      const changed = !before || before.status !== rec.status || before.listPrice !== rec.listPrice || before.soldPrice !== rec.soldPrice;
      if (changed) hist.run(rec.uid, rec.ingestedAt, rec.status, rec.listPrice, rec.soldPrice);
      if (!before) stats.inserted++;
      else { stats.updated++; if (changed) stats.changed++; }
    });
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  return stats;
}

function hydrate(row) {
  if (!row) return row;
  const { raw, ...rest } = row;
  return { ...rest, photos: rest.photos ? JSON.parse(rest.photos) : [] };
}

/** Flexible query. filters: { country, status, city, source, minPrice, maxPrice, minBeds, limit } */
export function query(db, f = {}) {
  const where = [];
  const args = [];
  const eq = (col, v) => { if (v) { where.push(`"${col}" = ? COLLATE NOCASE`); args.push(v); } };
  eq('country', f.country); eq('status', f.status); eq('source', f.source);
  if (f.city) { where.push('city LIKE ?'); args.push(`%${f.city}%`); }
  if (f.minPrice) { where.push('COALESCE(soldPrice, listPrice) >= ?'); args.push(Number(f.minPrice)); }
  if (f.maxPrice) { where.push('COALESCE(soldPrice, listPrice) <= ?'); args.push(Number(f.maxPrice)); }
  if (f.minBeds) { where.push('bedrooms >= ?'); args.push(Number(f.minBeds)); }
  const sql = `SELECT * FROM listings ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
    ORDER BY COALESCE(soldDate, lastUpdated, ingestedAt) DESC LIMIT ${Number(f.limit) || 10000}`;
  return db.prepare(sql).all(...args).map(hydrate);
}

export function getListing(db, key) {
  return hydrate(db.prepare('SELECT * FROM listings WHERE uid = ? OR mlsNumber = ? OR sourceId = ? LIMIT 1').get(key, key, key));
}

export function getHistory(db, uid) {
  return db.prepare('SELECT observedAt, status, listPrice, soldPrice FROM history WHERE uid = ? ORDER BY observedAt, rowid').all(uid);
}

export function stats(db) {
  return db.prepare(`SELECT country, source, status, COUNT(*) n, ROUND(AVG(COALESCE(soldPrice, listPrice))) avgPrice
    FROM listings GROUP BY country, source, status ORDER BY country, source, status`).all();
}
