import pg from 'pg';
import { readdir, readFile } from 'node:fs/promises';
import { config } from './config.js';

pg.types.setTypeParser(pg.types.builtins.DATE, v => v);              // keep dates as YYYY-MM-DD
pg.types.setTypeParser(pg.types.builtins.NUMERIC, v => Number(v));

export const pool = new pg.Pool({ connectionString: config.databaseUrl, max: 15 });
pool.on('error', e => console.error('Database connection lost:', e.message));

export async function transaction(fn) {
  const client = await pool.connect();
  let broken;
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch (r) { broken = r; }
    throw e;
  } finally {
    client.release(broken);
  }
}

/** Runs fn with database access limited to one organisation and the given branches ('*' for all of them). */
export function asTenant({ orgId, branchIds }, fn) {
  if (!orgId) throw new Error('A tenant transaction needs an organisation');
  return transaction(async db => {
    await db.query('SET LOCAL ROLE itops_tenant');
    await db.query("SELECT set_config('app.org_id', $1, true), set_config('app.branch_ids', $2, true)",
      [orgId, branchIds === '*' ? '*' : branchIds.join(',')]);
    return fn(db);
  });
}

export async function migrate() {
  const dir = new URL('./migrations/', import.meta.url);
  await transaction(async db => {
    await db.query('SELECT pg_advisory_xact_lock(727001)');           // two servers starting together
    await db.query('CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, at timestamptz NOT NULL DEFAULT now())');
    const done = new Set((await db.query('SELECT name FROM schema_migrations')).rows.map(r => r.name));
    for (const name of (await readdir(dir)).filter(n => n.endsWith('.sql')).sort()) {
      if (done.has(name)) continue;
      await db.query(await readFile(new URL(name, dir), 'utf8'));
      await db.query('INSERT INTO schema_migrations (name) VALUES ($1)', [name]);
      console.log('Applied migration', name);
    }
  });
}
