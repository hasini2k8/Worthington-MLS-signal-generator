// Postgres connection for the MLS database. One small interface over two drivers:
//   postgres://… / postgresql://…   a real server through `pg` (connection pool)
//   pglite:memory | pglite:<dir>      embedded Postgres (WASM) through @electric-sql/pglite, for tests
//                                     and local runs without a server (dev dependency)
// Both expose  query(sql, params) -> rows,  tx(fn)  and  end().

import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

export const DEFAULT_DATABASE_URL = 'postgresql://mls:mls@localhost:5432/mls';

export async function connect(url = process.env.DATABASE_URL || DEFAULT_DATABASE_URL) {
  if (url.startsWith('pglite:')) return connectPglite(url.slice('pglite:'.length));
  const { default: pg } = await import('pg');
  const pool = new pg.Pool({ connectionString: url });
  return {
    kind: 'postgres',
    query: async (sql, params) => (await pool.query(sql, params)).rows,
    /** Runs fn(q) on one connection inside BEGIN/COMMIT; rolls back if it throws. */
    async tx(fn) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const out = await fn(async (sql, params) => (await client.query(sql, params)).rows);
        await client.query('COMMIT');
        return out;
      } catch (e) {
        await client.query('ROLLBACK').catch(() => {});
        throw e;
      } finally { client.release(); }
    },
    end: () => pool.end(),
  };
}

async function connectPglite(where) {
  let PGlite;
  try { ({ PGlite } = await import('@electric-sql/pglite')); } catch {
    throw new Error('DATABASE_URL uses pglite: but @electric-sql/pglite is not installed (npm install -D @electric-sql/pglite)');
  }
  const inMemory = where === 'memory' || where === '';
  if (!inMemory) mkdirSync(dirname(resolve(where)), { recursive: true }); // PGlite creates the folder, not its parents
  const db = new PGlite(inMemory ? undefined : where);
  const q = async (sql, params) => (await db.query(sql, params)).rows;
  return {
    kind: 'pglite',
    query: q,
    tx: (fn) => db.transaction((t) => fn(async (sql, params) => (await t.query(sql, params)).rows)),
    end: () => db.close(),
  };
}
