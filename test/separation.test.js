import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { asTenant, call, makeOrg, makeUser, pool, setup, signIn, teardown } from './helpers.js';

let chain, solo, assetA, assetB, soloAsset, vlanSolo;
before(async () => {
  await setup();
  chain = await makeOrg('CHAIN', 'chain', ['NORTH', 'SOUTH']);
  solo = await makeOrg('SOLO', 'standalone', ['ONLY']);
  assetA = (await chain.admin('POST', '/assets', { branchId: chain.branches[0], name: 'North server' })).body.id;
  assetB = (await chain.admin('POST', '/assets', { branchId: chain.branches[1], name: 'South server' })).body.id;
  soloAsset = (await solo.admin('POST', '/assets', { branchId: solo.branches[0], name: 'Solo server' })).body.id;
  vlanSolo = (await solo.admin('POST', '/vlans', { branchId: solo.branches[0], vid: 10, name: 'Office', subnet: '10.0.0.0/24' })).body.id;
});
after(teardown);
const names = async (who, q = '') => (await who('GET', '/assets?' + q)).body.rows.map(r => r.name).sort();

test('an administrator sees every branch of their own organisation and nothing of another', async () => {
  assert.deepEqual(await names(chain.admin), ['North server', 'South server']);
  assert.deepEqual(await names(solo.admin), ['Solo server']);
  assert.deepEqual(await names(chain.admin, 'branchId=' + solo.branches[0]), []);
  assert.deepEqual((await chain.admin('GET', '/overview')).body.map(b => [b.name, b.assets]), [['NORTH', 1], ['SOUTH', 1]]);
  assert.deepEqual((await chain.admin('GET', '/vlans')).body, []);
  assert.equal((await chain.admin('GET', '/users')).body.length, 1);
  assert.ok((await chain.admin('GET', '/audit')).body.every(l => l.record !== 'Solo server'));
});

test('records of another organisation cannot be changed, even with their id', async () => {
  assert.equal((await chain.admin('PATCH', '/assets/' + soloAsset, { name: 'x', recordVersion: 1 })).status, 404);
  assert.equal((await chain.admin('DELETE', '/assets/' + soloAsset)).status, 404);
  assert.equal((await chain.admin('PUT', '/vlans/' + vlanSolo, { vid: 1, name: 'x', recordVersion: 1 })).status, 404);
  assert.equal((await chain.admin('POST', '/assets', { branchId: solo.branches[0], name: 'x' })).status, 403);
  assert.equal((await chain.admin('POST', '/agent-keys', { branchId: solo.branches[0], name: 'x' })).status, 403);
  assert.equal((await chain.admin('POST', '/import/console', { branchId: solo.branches[0], preview: false, data: { assets: [] } })).status, 403);
  assert.equal((await chain.admin('PUT', '/branches/' + solo.branches[0], { code: 'X', name: 'x' })).status, 404);
  const { rows: [u] } = await pool.query("SELECT id FROM users WHERE org_id = $1", [solo.id]);
  assert.equal((await chain.admin('POST', `/users/${u.id}/reset-password`, {})).status, 404);
  assert.equal((await chain.admin('PUT', '/users/' + u.id, { displayName: 'x', role: 'viewer', allBranches: true })).status, 404);
  assert.deepEqual(await names(solo.admin), ['Solo server']);
});

test('a user cannot be given a branch of another organisation', async () => {
  const r = await chain.admin('POST', '/users', { username: 'spy', displayName: 'Spy', role: 'manager', branchIds: [solo.branches[0]] });
  assert.ok(r.status >= 400);
  assert.equal((await chain.admin('GET', '/users')).body.length, 1);
});

test('a branch user works only in their own branches', async () => {
  await makeUser(chain.id, 'north', 'manager', [chain.branches[0]]);
  const north = await signIn('CHAIN', 'north');
  assert.deepEqual(await names(north), ['North server']);
  assert.deepEqual((await north('GET', '/branches')).body.map(b => b.name), ['NORTH']);
  assert.deepEqual((await north('GET', '/overview')).body.map(b => b.name), ['NORTH']);
  for (const [org, branch] of [[chain.id, chain.branches[0]], [chain.id, chain.branches[1]], [solo.id, solo.branches[0]]]) await pool.query(
    "INSERT INTO devices (org_id, branch_id, uid, source, kind, reachable) VALUES ($1, $2, 'lost', 'collector', 'switch', false)", [org, branch]);
  const alerts = async user => (await user('GET', '/alerts')).body.map(x => x.branchId).sort();
  assert.deepEqual([await alerts(north), await alerts(chain.admin), await alerts(solo.admin)], [[chain.branches[0]], [...chain.branches].sort(), [solo.branches[0]]]);
  assert.equal((await north('DELETE', '/assets/' + assetB)).status, 404);
  assert.equal((await north('POST', '/assets', { branchId: chain.branches[1], name: 'x' })).status, 403);
  assert.equal((await north('POST', '/agent-keys', { branchId: chain.branches[1], name: 'x' })).status, 403);
  assert.equal((await north('GET', '/users')).status, 403);
  assert.equal((await north('GET', '/audit')).status, 403);
});

test('roles limit what a user can do', async () => {
  await makeUser(chain.id, 'reader', 'viewer');
  await makeUser(chain.id, 'tech', 'technician');
  const reader = await signIn('CHAIN', 'reader'), tech = await signIn('CHAIN', 'tech');
  assert.equal((await reader('GET', '/assets')).status, 200);
  assert.equal((await reader('POST', '/assets', { branchId: chain.branches[0], name: 'x' })).status, 403);
  assert.equal((await tech('DELETE', '/assets/' + assetA)).status, 403);
  assert.equal((await tech('POST', '/import/console', { branchId: chain.branches[0], data: {} })).status, 403);
  assert.equal((await tech('GET', '/agent-keys')).status, 403);
  assert.equal((await chain.admin('GET', '/platform/organisations')).status, 403);
});

test('the platform administrator manages organisations but gets no hotel records', async () => {
  await makeUser(null, 'root', 'platform_admin');
  const root = await signIn('', 'root');
  assert.equal((await root('GET', '/platform/organisations')).body.length, 2);
  for (const path of ['/assets', '/vlans', '/devices', '/overview', '/alerts', '/software', '/network-devices', '/audit', '/users']) assert.equal((await root('GET', path)).status, 403, path);
});

test('the database itself blocks other organisations and branches when a query has no filter', async () => {
  const scope = { orgId: chain.id, branchIds: [chain.branches[0]] };
  for (const table of ['assets', 'branches']) {
    const { rows } = await asTenant(scope, db => db.query(`SELECT name FROM ${table}`));
    assert.equal(rows.length, 1, table);
  }
  assert.equal((await asTenant(scope, db => db.query("UPDATE assets SET notes = 'x'"))).rowCount, 1);
  await assert.rejects(asTenant(scope, db => db.query("INSERT INTO assets (org_id, branch_id, type, name) VALUES ($1, $2, 'Hardware', 'x')", [solo.id, solo.branches[0]])), /row-level security/);
  await assert.rejects(asTenant(scope, db => db.query('UPDATE assets SET branch_id = $1', [chain.branches[1]])), /row-level security/);
  await assert.rejects(asTenant(scope, db => db.query('SELECT * FROM sessions')), /permission denied/);
  await assert.rejects(asTenant(scope, db => db.query('DELETE FROM audit_log')), /permission denied/);
  assert.equal((await asTenant({ orgId: chain.id, branchIds: [] }, db => db.query('SELECT * FROM assets'))).rowCount, 0);
  // The limits end with the transaction, so a reused connection does not carry them over.
  assert.equal((await pool.query('SELECT current_user = session_user AS plain')).rows[0].plain, true);
});

test('suspending an organisation stops its users at once', async () => {
  await pool.query('UPDATE organisations SET active = false WHERE id = $1', [solo.id]);
  assert.equal((await solo.admin('GET', '/assets')).status, 401);
  assert.equal((await signIn('SOLO', 'admin')).result.status, 401);
  assert.equal((await call('GET', '/assets')).status, 401);
});
