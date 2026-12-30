import pg from 'pg';
import { config } from './config.js';
import { migrations } from './migrations/index.js';

pg.types.setTypeParser(pg.types.builtins.DATE, v => v);              // keep dates as YYYY-MM-DD
pg.types.setTypeParser(pg.types.builtins.NUMERIC, v => Number(v));

let source;                                                           // where connections come from
/** Cloudflare calls this: there, a connection may not outlive its request, and Hyperdrive does the pooling. */
export const useConnections = connect => { source = { connect }; };
function connections() {
  if (!source) {
    source = new pg.Pool({ connectionString: config.databaseUrl, max: config.databaseConnections });
    source.on('error', e => console.error('Database connection lost:', e.message));
  }
  return source;
}

export const pool = {
  async query(text, values) {
    const client = await connections().connect();
    let failed;
    try { return await client.query(text, values); } catch (e) { failed = e; throw e; } finally { client.release(failed && !failed.code); }
  },
  end: async () => { await source?.end?.(); }
};

export async function transaction(fn) {
  const client = await connections().connect();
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
  await transaction(async db => {
    await db.query('SELECT pg_advisory_xact_lock(727001)');           // two servers starting together
    await db.query('CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, at timestamptz NOT NULL DEFAULT now())');
    const done = new Set((await db.query('SELECT name FROM schema_migrations')).rows.map(r => r.name));
    for (const [name, sql] of migrations) {
      if (done.has(name)) continue;
      await db.query(sql);
      await db.query('INSERT INTO schema_migrations (name) VALUES ($1)', [name]);
      console.log('Applied migration', name);
    }
  });
}
