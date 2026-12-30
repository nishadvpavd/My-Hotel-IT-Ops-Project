import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { setup, teardown, asTenant, call, makeOrg, makeUser, pool, signIn } from './helpers.js';

let org, other, A, B, key, keyB, keyOther;
before(async () => {
  await setup();
  org = await makeOrg('CHAIN', 'chain', ['A', 'B']); other = await makeOrg('SOLO', 'standalone', ['MAIN']);
  [A, B] = org.branches;
  const newKey = async (user, branchId) => (await user('POST', '/agent-keys', { branchId, name: 'k' })).body.key;
  key = await newKey(org.admin, A); keyB = await newKey(org.admin, B); keyOther = await newKey(other.admin, other.branches[0]);
});
after(teardown);
const send = (body, k = key) => call('POST', '/agent/v1/report', { source: 'collector', devices: [], ...body }, { headers: { Authorization: 'Bearer ' + k, 'X-ITOps': '' } });
const office = { name: 'Office', cidr: '10.1.10.0/24', found: 1 }, d = (n, ip = `10.1.10.${n}`, name = '') => ({ mac: `00:11:22:33:44:${String(n).padStart(2, '0')}`, ip, name });
const seen = (devices, k, networks = [office]) => send({ seen: { networks, devices } }, k);
const unknown = async (user = org.admin) => (await user('GET', '/network-devices')).body.unknown.map(x => [x.ip, x.branchName]);
const alerts = async (user = org.admin) => (await user('GET', '/alerts')).body.filter(a => a.code === 'unknown-device');
const learned = () => pool.query("UPDATE watched_networks SET first_seen_at = now() - interval '2 days'");

test('a device that appears after the first day is unknown until someone approves it', async () => {
  assert.equal((await seen([d(1), d(2, '192.168.50.7')])).status, 200);
  assert.deepEqual(await unknown(), []);
  assert.deepEqual((await org.admin('GET', '/network-devices')).body.known.map(x => x.ip), ['10.1.10.1']);   // not the one outside the network
  await learned();
  await seen([d(1, '10.1.10.99'), d(3, undefined, 'x.hotel'), d(4)]);
  assert.deepEqual((await unknown()).sort(), [['10.1.10.3', 'A'], ['10.1.10.4', 'A']]);
  await call('POST', '/agent/v1/report', { source: 'agent', devices: [{ uid: 'pc', mac: '00-11-22-33-44-04' }] }, { headers: { Authorization: 'Bearer ' + key } });
  assert.deepEqual(await unknown(), [['10.1.10.3', 'A']]);            // number 4 has the agent
  const [a] = await alerts();
  assert.deepEqual([a.name, a.level, a.email, a.branchName, a.text], ['x.hotel', 'warn', false, 'A', 'Unknown device on the network: 10.1.10.3, MAC address 00:11:22:33:44:03']);

  await makeUser(org.id, 'reader', 'viewer');
  assert.equal((await (await signIn('CHAIN', 'reader'))('POST', '/network-devices/approve', { ids: [a.id] })).status, 403);
  assert.deepEqual((await org.admin('POST', '/network-devices/approve', { ids: [a.id] })).body, { changed: 1 });
  await seen([d(3)]);
  assert.deepEqual([await unknown(), await alerts()], [[], []]);
  assert.equal((await org.admin('GET', '/audit')).body.filter(l => l.action === 'Network device approved').length, 1);
  assert.deepEqual((await org.admin('POST', '/network-devices/withdraw', { ids: [a.id] })).body, { changed: 1 });
  assert.equal((await alerts()).length, 1);
});

test('each hotel has its own list and its own rule', async () => {
  await seen([], keyB); await learned();
  await seen([d(3)], keyB);
  assert.deepEqual((await unknown()).map(x => x[1]).sort(), ['A', 'B']);
  const id = (await alerts()).find(a => a.branchName === 'B').id;
  await org.admin('POST', '/network-devices/approve', { ids: [id] });
  assert.deepEqual((await unknown()).map(x => x[1]), ['A']);           // the same device, but approved in B only
  const set = level => org.admin('PUT', '/alert-settings/' + A, { emailOn: false, recipients: [], rules: { 'unknown-device': { level } } });
  assert.equal((await set('off')).status, 200);
  assert.equal((await alerts()).length, 0);
  await set('crit');
  assert.deepEqual((await alerts()).map(a => [a.level, a.email]), [['crit', true]]);
  await seen(Array.from({ length: 15 }, (_, i) => d(i + 20)));
  const many = await alerts();
  assert.equal(many.length, 11);
  assert.match(many.at(-1).text, /^6 more/);
  await pool.query("UPDATE network_devices SET last_seen_at = now() - interval '2 days'");
  assert.equal((await alerts()).length, 0);                           // it left, but the page still shows it
  assert.equal((await unknown()).length, 16);
  await pool.query("UPDATE network_devices SET last_seen_at = now() - interval '40 days'");
  await seen([]);
  assert.equal((await unknown()).length, 0);
});

test('other hotels see nothing of it and can change nothing', async () => {
  await seen([d(50)]);
  const { id } = (await org.admin('GET', '/network-devices')).body.unknown[0];
  assert.deepEqual((await other.admin('GET', '/network-devices')).body, { networks: [], unknown: [], known: [] });
  assert.deepEqual((await other.admin('POST', '/network-devices/approve', { ids: [id] })).body, { changed: 0 });
  await makeUser(org.id, 'onlyb', 'technician', [B]);
  const onlyB = await signIn('CHAIN', 'onlyb');
  assert.deepEqual((await onlyB('POST', '/network-devices/approve', { ids: [id] })).body, { changed: 0 });
  assert.ok((await onlyB('GET', '/network-devices')).body.networks.every(n => n.branchName === 'B'));
  for (const table of ['network_devices', 'watched_networks']) {
    const { rows } = await asTenant({ orgId: org.id, branchIds: [B] }, db => db.query(`SELECT branch_id FROM ${table}`));
    assert.ok(rows.length && rows.every(r => r.branch_id === B), table);
    assert.equal((await asTenant({ orgId: other.id, branchIds: '*' }, db => db.query(`DELETE FROM ${table}`))).rowCount, 0);
  }
  assert.equal((await seen([d(50)], keyOther)).status, 200);
  assert.equal((await unknown()).length, 1);
});

test('what a collector sends is checked', async () => {
  for (const bad of [{ networks: [office], devices: [{ mac: 'x', ip: '10.1.10.1' }] }, { networks: [office], devices: [{ mac: '00:11:22:33:44:55' }] }, { networks: [{ name: 'all', cidr: '0.0.0.0/0' }], devices: [] }, { networks: {}, devices: [] }, { networks: [] }, 'x'])
    assert.equal((await send({ seen: bad })).status, 400, JSON.stringify(bad));
  assert.equal((await send({})).status, 400);                         // neither devices nor a look
  assert.equal((await send({ source: 'agent', seen: { networks: [office], devices: [d(9)] } })).status, 400);
});
