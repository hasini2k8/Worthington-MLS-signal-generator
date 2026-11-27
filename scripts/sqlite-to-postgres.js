#!/usr/bin/env node
// One-off copy of an old SQLite MLS database (data/mls.db) into Postgres (DATABASE_URL).
//   node scripts/sqlite-to-postgres.js [path/to/mls.db]      npm run migrate:sqlite
// Listings are upserted by uid, so running it twice is safe. History rows are copied only for
// listings that have no history in Postgres yet, so a re-run does not duplicate them.
import { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'node:fs';
import { openDb, closeDb } from '../src/db.js';
import { FIELD_NAMES } from '../src/schema.js';

try { process.loadEnvFile('.env'); } catch { /* optional */ }

const file = process.argv[2] ?? process.env.MLS_DB ?? 'data/mls.db';
if (!existsSync(file)) { console.error(`No SQLite database at ${file}`); process.exit(1); }

const lite = new DatabaseSync(file, { readOnly: true });
const pg = await openDb();
const parse = (s) => { if (s == null) return null; try { return JSON.parse(s); } catch { return null; } };
const cols = ['uid', ...FIELD_NAMES.filter((n) => n !== 'uid'), 'raw'];
const sql = `INSERT INTO listings (${cols.map((n) => `"${n}"`).join(',')})
  VALUES (${cols.map((n, i) => `$${i + 1}${n === 'photos' || n === 'raw' ? '::jsonb' : ''}`).join(',')})
  ON CONFLICT (uid) DO UPDATE SET ${cols.slice(1).map((n) => `"${n}" = EXCLUDED."${n}"`).join(', ')}`;

try {
  const listings = lite.prepare('SELECT * FROM listings').all();
  const history = lite.prepare('SELECT uid, observedAt, status, listPrice, soldPrice FROM history ORDER BY uid, observedAt, rowid').all();
  let copiedHistory = 0;
  await pg.tx(async (run) => {
    for (const row of listings) {
      await run(sql, cols.map((n) => (n === 'photos' ? JSON.stringify(parse(row.photos) ?? [])
        : n === 'raw' ? (row.raw == null ? null : JSON.stringify(parse(row.raw)))
          : row[n] ?? null)));
    }
    const has = new Set((await run('SELECT DISTINCT uid FROM history')).map((r) => r.uid));
    for (const h of history) {
      if (has.has(h.uid)) continue;
      await run('INSERT INTO history (uid, "observedAt", status, "listPrice", "soldPrice") VALUES ($1,$2,$3,$4,$5)',
        [h.uid, h.observedAt, h.status, h.listPrice, h.soldPrice]);
      copiedHistory++;
    }
  });
  console.log(`Copied ${listings.length} listings and ${copiedHistory} history rows from ${file} to Postgres (${pg.kind}).`);
} finally {
  lite.close();
  await closeDb(pg);
}
