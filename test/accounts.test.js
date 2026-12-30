import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { call, makeOrg, makeUser, PASSWORD, pool, setup, signIn, teardown } from './helpers.js';

before(setup);
after(teardown);

test('a new organisation goes from set-up to its own password', async () => {
  await makeUser(null, 'root', 'platform_admin');
  const root = await signIn('', 'root');
  const made = await root('POST', '/platform/organisations', { kind: 'standalone', name: 'Test Hotel', code: 'test-hotel', adminName: 'Admin', adminUsername: 'admin' });
  assert.equal(made.status, 201);
  assert.equal(made.body.code, 'TEST-HOTEL');
  const admin = await signIn('test-hotel', 'ADMIN', made.body.temporaryPassword);
  assert.equal((await admin('GET', '/me')).body.mustChangePassword, true);
  assert.equal((await admin('GET', '/assets')).body.code, 'change_password');
  assert.equal((await admin('POST', '/password', { current: made.body.temporaryPassword, next: 'short' })).status, 400);
  assert.equal((await admin('POST', '/password', { current: 'wrong', next: PASSWORD })).status, 400);
  assert.equal((await admin('POST', '/password', { current: made.body.temporaryPassword, next: PASSWORD })).status, 200);
  assert.equal((await admin('GET', '/assets')).status, 200);
  assert.deepEqual((await admin('GET', '/branches')).body.map(b => b.name), ['Test Hotel']);
  // One branch only, until the platform administrator makes it a chain.
  assert.equal((await admin('POST', '/branches', { code: 'B2', name: 'Second' })).status, 400);
  assert.equal((await root('PATCH', '/platform/organisations/' + made.body.id, { kind: 'chain' })).status, 200);
  assert.equal((await admin('POST', '/branches', { code: 'B2', name: 'Second' })).status, 201);
  assert.equal((await root('PATCH', '/platform/organisations/' + made.body.id, { kind: 'standalone' })).status, 400);
});

test('the same user ID can exist in two organisations with separate passwords', async () => {
  const a = await makeOrg('HOTEL-A', 'chain', ['A1']), b = await makeOrg('HOTEL-B', 'standalone', ['B1']);
  assert.equal((await a.admin('GET', '/me')).body.organisation.code, 'HOTEL-A');
  assert.equal((await b.admin('GET', '/me')).body.organisation.code, 'HOTEL-B');
  assert.equal((await signIn('', 'admin')).result.status, 401);
});

test('repeated wrong passwords lock the account', async () => {
  await makeOrg('LOCK', 'standalone', ['L1']);
  for (let i = 0; i < 8; i++) assert.equal((await signIn('LOCK', 'admin', 'wrong')).result.status, 401);
  assert.equal((await signIn('LOCK', 'admin')).result.status, 401);
  await pool.query("UPDATE users SET locked_until = now() - interval '1 second' WHERE locked_until IS NOT NULL");
  assert.equal((await signIn('LOCK', 'admin')).result.status, 200);
});

test('switching off a user or resetting a password acts on open sessions', async () => {
  const org = await makeOrg('SWITCH', 'chain', ['S1']);
  const made = (await org.admin('POST', '/users', { username: 'tech', displayName: 'Tech', role: 'technician', branchIds: org.branches })).body;
  await pool.query('UPDATE users SET must_change_password = false WHERE id = $1', [made.id]);
  const tech = await signIn('SWITCH', 'tech', made.temporaryPassword);
  assert.equal((await tech('GET', '/assets')).status, 200);
  await org.admin('POST', `/users/${made.id}/reset-password`, {});
  assert.equal((await tech('GET', '/assets')).status, 403);
  await org.admin('PUT', '/users/' + made.id, { displayName: 'Tech', role: 'technician', branchIds: org.branches, active: false });
  assert.equal((await tech('GET', '/me')).status, 401);
  const me = (await org.admin('GET', '/me')).body;
  assert.equal((await org.admin('PUT', '/users/' + me.id, { displayName: 'A', role: 'viewer', allBranches: true })).status, 400);
});

test('cookies are protected and requests from other sites are refused', async () => {
  const org = await makeOrg('COOKIE', 'standalone', ['C1']);
  assert.match(org.admin.result.setCookie, /HttpOnly/i);
  assert.match(org.admin.result.setCookie, /SameSite=Strict/i);
  assert.equal((await call('POST', '/logout', {}, { cookie: org.admin.cookie, headers: { 'X-ITOps': '' } })).status, 403);
  assert.equal((await org.admin('POST', '/logout', {})).status, 200);
  assert.equal((await org.admin('GET', '/me')).status, 401);
});

test('the setup code creates the first platform administrator once', async () => {
  const { config } = await import('../src/config.js');
  const send = body => call('POST', '/setup', { username: 'owner', displayName: 'Owner', next: PASSWORD, ...body });
  await pool.query("DELETE FROM users WHERE role = 'platform_admin'");
  assert.equal((await call('GET', '/setup')).body.needed, false);
  assert.equal((await send({ code: '' })).status, 400);
  config.setupCode = 'a long setup code';
  assert.equal((await call('GET', '/setup')).body.needed, true);
  assert.equal((await send({ code: 'wrong' })).status, 400);
  const both = await Promise.all([send({ code: 'a long setup code' }), send({ code: 'a long setup code', username: 'second' })]);
  assert.deepEqual(both.map(r => r.status).sort(), [201, 400]);
  assert.equal((await call('GET', '/setup')).body.needed, false);
});

test('too many failed sign-ins from one address are refused', async () => {
  await pool.query("INSERT INTO sign_in_failures (address) SELECT (SELECT address FROM sign_in_failures LIMIT 1) FROM generate_series(1, 40)");
  assert.equal((await signIn('HOTEL-A', 'admin')).result.status, 429);
  await pool.query('DELETE FROM sign_in_failures');
  assert.equal((await signIn('HOTEL-A', 'admin')).result.status, 200);
});
