import { randomBytes } from 'node:crypto';

process.env.DATABASE_URL = process.env.TEST_DATABASE_URL || 'postgres://localhost:5432/itops_test';
process.env.INSECURE_COOKIES = '1';
const { pool, migrate, asTenant } = await import('../src/db.js');
const { createApp } = await import('../src/app.js');
const { hashPassword } = await import('../src/secrets.js');
export { pool, asTenant };

const { rows: [{ name }] } = await pool.query('SELECT current_database() AS name');
if (!/test/.test(name)) throw new Error(`Tests empty the database, so its name must contain "test" (got ${name}).`);

let server, base;
export async function setup() {
  await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public');
  await migrate();
  // TEST_SERVER runs the same tests against a server that is already running on this database, such as `wrangler dev`.
  if (process.env.TEST_SERVER) { base = process.env.TEST_SERVER + '/api'; return; }
  server = createApp().listen(0);
  await new Promise(r => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}/api`;
}
export async function teardown() { server?.closeAllConnections(); server?.close(); await pool.end(); }

export async function call(method, path, body, { cookie, headers = {} } = {}) {
  const res = await fetch(base + path, { method, body: body && JSON.stringify(body),
    headers: { 'X-ITOps': '1', ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}), ...headers } });
  return { status: res.status, body: await res.json(), cookie: res.headers.get('set-cookie')?.split(';')[0], setCookie: res.headers.get('set-cookie') };
}

export const PASSWORD = 'correct horse battery';
const hash = await hashPassword(PASSWORD);
export async function signIn(organisation, username, password = PASSWORD) {
  const r = await call('POST', '/login', { organisation, username, password });
  const send = (method, path, body) => call(method, path, body, { cookie: r.cookie });
  return Object.assign(send, { result: r, cookie: r.cookie });
}

/** An organisation with branches and one signed-in administrator. */
export async function makeOrg(code, kind, branchNames) {
  const { rows: [o] } = await pool.query('INSERT INTO organisations (code, name, kind) VALUES ($1, $1, $2) RETURNING id', [code, kind]);
  const branches = [];
  for (const n of branchNames) branches.push((await pool.query('INSERT INTO branches (org_id, code, name) VALUES ($1, $2, $2) RETURNING id', [o.id, n])).rows[0].id);
  await makeUser(o.id, 'admin', 'org_admin');
  return { id: o.id, code, branches, admin: await signIn(code, 'admin') };
}
export async function makeUser(orgId, username, role, branchIds) {
  const { rows: [u] } = await pool.query(`INSERT INTO users (org_id, username, display_name, password_hash, role, all_branches, must_change_password)
    VALUES ($1, $2, $2, $3, $4, $5, false) RETURNING id`, [orgId, username, hash, role, !branchIds && role !== 'platform_admin']);
  for (const b of branchIds || []) await pool.query('INSERT INTO user_branches VALUES ($1, $2, $3)', [orgId, u.id, b]);
  return u.id;
}
export const unique = () => randomBytes(4).toString('hex');
