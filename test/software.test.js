import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { setup, teardown, call, makeOrg, makeUser, signIn } from './helpers.js';

let org, other, A, B, key, keyB;
before(async () => {
  await setup();
  org = await makeOrg('CHAIN', 'chain', ['A', 'B']); other = await makeOrg('SOLO', 'standalone', ['MAIN']);
  [A, B] = org.branches;
  const newKey = async (user, branchId) => (await user('POST', '/agent-keys', { branchId, name: 'k' })).body.key;
  key = await newKey(org.admin, A); keyB = await newKey(org.admin, B);
});
after(teardown);
const report = (device, k = key) => call('POST', '/agent/v1/report', { source: 'agent', devices: [{ kind: 'computer', ...device }] }, { headers: { Authorization: 'Bearer ' + k, 'X-ITOps': '' } });
const app = (name, version = '1.0', origin = 'Maker') => ({ name, version, origin });
const unknown = async (user = org.admin) => (await user('GET', '/software')).body.unknown.map(s => [s.name, s.branchName, s.computers]);

test('new programs and services are shown until someone approves them for the hotel', async () => {
  assert.equal((await report({ uid: 'pc-1', hostname: 'pc-1', programs: [app('Office')], services: [app('Spooler', '', 'spoolsv.exe')] })).status, 200);
  assert.deepEqual(await unknown(), []);                              // the first list is the starting point
  await report({ uid: 'pc-1' });                                      // a report without lists changes nothing
  await report({ uid: 'pc-1', programs: [app('Office', '2.0'), app('Miner')], services: [app('Spooler', '', 'C:\\Temp\\spoolsv.exe')] });
  assert.deepEqual((await unknown()).map(x => x[0]).sort(), ['Miner', 'Spooler']);  // an update is not new, but the same service from another file is
  await report({ uid: 'pc-2', hostname: 'pc-2', programs: [] });
  await report({ uid: 'pc-2', programs: [app('Miner', '9.9')] });
  await report({ uid: 'pc-9', programs: [app('Office')] }, keyB);
  await report({ uid: 'pc-9', programs: [app('Office'), app('Miner')] }, keyB);
  assert.deepEqual((await unknown()).filter(x => x[0] === 'Miner').sort((a, b) => a[2] - b[2]), [['Miner', 'B', 1], ['Miner', 'A', 2]]);
  assert.deepEqual((await org.admin('GET', '/alerts')).body.map(a => [a.name, a.code]).sort(), [['pc-1', 'new-program'], ['pc-1', 'new-service'], ['pc-2', 'new-program'], ['pc-9', 'new-program']]);

  const { body: { unknown: list } } = await org.admin('GET', '/software?branchId=' + A), miner = list.find(s => s.name === 'Miner');
  await makeUser(org.id, 'reader', 'viewer');
  assert.equal((await (await signIn('CHAIN', 'reader'))('POST', '/software/approve', { items: [miner] })).status, 403);
  assert.notEqual((await other.admin('POST', '/software/approve', { items: [miner] })).status, 200);
  assert.deepEqual((await org.admin('POST', '/software/approve', { items: [miner, { ...miner, key: 'never reported' }] })).body, { approved: 1 });
  assert.deepEqual((await unknown()).map(x => x.slice(0, 2)).sort(), [['Miner', 'B'], ['Spooler', 'A']]);   // approved in A only
  assert.equal((await org.admin('GET', '/audit')).body.filter(l => l.action === 'New program approved').length, 1);
  assert.deepEqual((await org.admin('POST', '/software/withdraw', { items: [miner] })).body, { withdrawn: 1 });
  assert.equal((await unknown()).length, 3);

  await report({ uid: 'pc-1', programs: [app('Office', '2.0')] });    // removed from one of the two computers
  assert.deepEqual((await unknown()).find(x => x[0] === 'Miner' && x[1] === 'A'), ['Miner', 'A', 1]);
  const pc = (await org.admin('GET', '/devices')).body.find(d => d.uid === 'pc-1');
  assert.deepEqual((await org.admin('GET', `/devices/${pc.id}/software`)).body.map(s => [s.kind, s.name, s.version]), [['program', 'Office', '2.0'], ['service', 'Spooler', '']]);
  assert.equal((await other.admin('GET', `/devices/${pc.id}/software`)).status, 404);
});

test('other hotels see nothing of it', async () => {
  assert.deepEqual((await other.admin('GET', '/software')).body, { unknown: [], approved: [] });
  await makeUser(org.id, 'onlyb', 'technician', [B]);
  const onlyB = await signIn('CHAIN', 'onlyb');
  assert.deepEqual(await unknown(onlyB), [['Miner', 'B', 1]]);
  const { body } = await org.admin('GET', '/software?branchId=' + A);
  assert.notEqual((await onlyB('POST', '/software/approve', { items: body.unknown })).status, 200);
});

test('the condition of a computer is checked before it is stored', async () => {
  const system = { antivirus: { name: 'AV', enabled: false }, firewallOff: ['Public'], stoppedServices: ['Print Spooler'], restartPending: true, missingUpdates: 1, missingUpdateDays: 40, madeUp: 'x' };
  assert.equal((await report({ uid: 'pc-3', readings: { system, disks: [{ name: 'C:', totalBytes: 100, freeBytes: 50, temperatureC: 40, wearPercent: 3 }] } })).status, 200);
  const read = async () => (await org.admin('GET', '/devices')).body.find(d => d.uid === 'pc-3');
  assert.deepEqual((await read()).alerts.map(a => a.code), ['antivirus-off', 'firewall-off', 'updates-missing', 'service-stopped']);
  assert.equal('madeUp' in (await read()).readings.system, false);
  await report({ uid: 'pc-3', readings: { system: {} } });            // no longer known: no claim is kept
  assert.deepEqual((await read()).alerts, []);
  for (const bad of [{ firewallOff: 'Public' }, { restartPending: 'yes' }, { diskErrors24h: -1 }, { stoppedServices: [''] }]) assert.equal((await report({ uid: 'pc-3', readings: { system: bad } })).status, 400);
  for (const bad of [{ programs: {} }, { programs: [{}] }, { services: [null] }]) assert.equal((await report({ uid: 'pc-3', ...bad })).status, 400);
});
