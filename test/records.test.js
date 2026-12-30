import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { call, makeOrg, makeUser, pool, setup, signIn, teardown } from './helpers.js';
import { createAgentApp } from '../src/app.js';

let org, A, B;
before(async () => { await setup(); org = await makeOrg('REC', 'chain', ['A', 'B']); [A, B] = org.branches; });
after(teardown);
const get = async (path, id) => { const r = (await org.admin('GET', path)).body; return (r.rows || r).find(x => x.id === id); };

test('assets are checked, searched, and protected from being overwritten', async () => {
  const make = body => org.admin('POST', '/assets', { branchId: A, name: 'Front desk PC', ...body });
  assert.equal((await make({ ip: '10.1.1.999' })).status, 400);
  assert.equal((await make({ purchaseDate: '2026-02-31' })).status, 400);
  assert.equal((await make({ name: ' ' })).status, 400);
  const { body: { id } } = await make({ assetTag: 'IT_1', ip: '10.10.20.21', cost: '145.500', ramGb: '16', qty: '' });
  assert.match((await make({ assetTag: 'it_1' })).body.error, /already used/);
  assert.equal((await org.admin('POST', '/assets', { branchId: B, name: 'Other hotel', assetTag: 'IT_1' })).status, 201);
  const a = await get('/assets?q=20.21', id);
  assert.deepEqual([a.ip, a.cost, a.ramGb, a.qty, a.recordVersion], ['10.10.20.21', 145.5, '16', 1, 1]);
  assert.equal((await org.admin('GET', '/assets?q=100%25')).body.total, 0);
  assert.equal((await org.admin('PATCH', '/assets/' + id, { status: 'Retired', recordVersion: 1 })).status, 200);
  assert.equal((await org.admin('PATCH', '/assets/' + id, { name: 'Late change', recordVersion: 1 })).status, 409);
  assert.equal(await get('/assets', id), undefined);
  assert.equal((await get('/assets?status=all', id)).ramGb, '16');
  assert.deepEqual((await org.admin('GET', '/audit')).body[0].detail.changes, { status: ['Active', 'Retired'] });
});

test('VLANs warn about overlaps per branch and match assets by address', async () => {
  const make = body => org.admin('POST', '/vlans', { branchId: A, vid: 20, name: 'PMS', subnet: '10.10.20.5/24', ...body });
  const { body: { id } } = await make();
  assert.equal((await get('/vlans', id)).subnet, '10.10.20.0/24');
  const clash = await make({ vid: 21, subnet: '10.10.0.0/16' });
  assert.deepEqual([clash.status, clash.body.code], [409, 'confirm']);
  assert.equal((await make({ vid: 21, subnet: '10.10.0.0/16', confirmed: true })).status, 201);
  assert.equal((await make({ branchId: B })).status, 201);
  assert.deepEqual((await get('/vlans', id)).overlaps, [21]);
  assert.equal((await make({ vid: 5000 })).status, 400);
  const pc = (await org.admin('POST', '/assets', { branchId: A, name: 'PMS PC', ip: '10.10.20.30' })).body.id;
  assert.equal((await get('/assets', pc)).vlan.vid, 20);
});

const backup = () => ({ schemaVersion: 4,
  assets: [
    { id: 'id-1', name: 'Firewall', type: 'Hardware', category: 'Network - Firewall', ip: '10.9.9.1', serial: 'FW1', specs: [{ k: 'Ports', v: '16' }], amcId: 'amc-1', warrantyEnd: '2027-01-31', qty: '' },
    { id: 'id-2', name: 'Office', type: 'Licence', licenseKey: 'SECRET-KEY-1', seats: '25' },
    { id: 'id-3', name: 'Old\u0000 phone', type: 'Hardware', ip: 'see list', purchaseDate: '31/12/2020' },
    { name: 'No id' }],
  vlans: [{ id: 'v-1', vid: '99', name: 'Management', subnet: '10.9.9.0/24' }, { id: 'v-2', vid: 'x', name: 'Bad' }],
  cases: [{ id: 'CASE-1001' }], settings: {} });

test('importing console data is previewed, repeatable and leaves licence keys out', async () => {
  const send = body => org.admin('POST', '/import/console', { branchId: B, data: backup(), ...body });
  const count = async () => (await pool.query("SELECT count(*)::int AS n FROM assets WHERE legacy_id LIKE 'id-%'")).rows[0].n;
  const seen = (await send({})).body;
  assert.deepEqual(seen.assets, { added: 3, updated: 0, unchanged: 0, skipped: 1 });
  assert.equal(seen.licenceKeysLeftOut, 1);
  assert.deepEqual(seen.notImported, [{ label: 'support cases', count: 1 }]);
  assert.equal(await count(), 0);
  assert.deepEqual((await send({ preview: false })).body.vlans, { added: 1, updated: 0, unchanged: 0, skipped: 1 });
  assert.equal(await count(), 3);
  assert.deepEqual((await send({ preview: false })).body.assets, { added: 0, updated: 0, unchanged: 3, skipped: 1 });
  assert.equal(await count(), 3);
  const { rows } = await pool.query("SELECT * FROM assets WHERE legacy_id LIKE 'id-%' ORDER BY legacy_id");
  assert.equal(rows[0].details.amcId, 'amc-1');
  assert.deepEqual(rows[0].details.specs, [{ k: 'Ports', v: '16' }]);
  assert.match(rows[2].notes, /ip in the old console: see list\npurchaseDate in the old console: 31\/12\/2020/);
  assert.ok(!JSON.stringify(rows).includes('SECRET-KEY-1'));

  // Online edits stay unless the person asks to overwrite them.
  await pool.query("UPDATE assets SET name = 'Edited online' WHERE legacy_id = 'id-1'");
  await send({ preview: false });
  assert.equal((await pool.query("SELECT name FROM assets WHERE legacy_id = 'id-1'")).rows[0].name, 'Edited online');
  assert.equal((await send({ preview: false, updateExisting: true })).body.assets.updated, 3);
  assert.equal((await pool.query("SELECT name FROM assets WHERE legacy_id = 'id-1'")).rows[0].name, 'Firewall');

  assert.match((await send({ data: { secured: true, format: 'hotelit-secure', keys: [], payload: { ct: 'x' } } })).body.error, /encrypted/);
  assert.equal((await send({ data: { hello: 1 } })).status, 400);
});

test('a collector checks devices, and a computer with an agent stays one device', async () => {
  const c = await makeOrg('NET', 'chain', ['N1', 'N2']), [N1, N2] = c.branches;
  const keyFor = async branchId => (await c.admin('POST', '/agent-keys', { branchId, name: 'k' })).body.key;
  const k1 = await keyFor(N1), k2 = await keyFor(N2);
  const report = (key, source, devices) => call('POST', '/agent/v1/report', { source, devices }, { headers: { Authorization: 'Bearer ' + key } });
  const add = async (branchId, name, category, ip, more) => (await c.admin('POST', '/assets', { branchId, name, category, ip, ...more })).body.id;
  const printer = await add(N1, 'Printer', 'printer', '10.0.0.5'), pc = await add(N1, 'PC', 'Desktop', '10.0.0.6', { serial: 'PC6' });
  await add(N1, 'Gone', 'Printer', '10.0.0.7', { status: 'Retired' }); await add(N1, 'No address', 'Printer', '');
  assert.deepEqual((await c.admin('GET', '/device-list?branchId=' + N1)).body, [{ id: printer, name: 'Printer', type: 'printer', ip: '10.0.0.5' }, { id: pc, name: 'PC', type: 'computer', ip: '10.0.0.6' }]);

  const checked = (id, more = {}) => ({ uid: 'asset:' + id, inventory: { collector: 'serial:COL' }, readings: { lossPercent: 0, dropsLastHour: 0, latencyMs: 1 }, ...more });
  const agent = (uid, more = {}) => ({ uid, kind: 'computer', hostname: uid, inventory: { powerState: 'running' }, ...more });
  const ok = async r => assert.equal((await r).status, 200);
  await ok(report(k1, 'agent', [agent('serial:COL')]));
  await ok(report(k1, 'agent', [agent('serial:PC6', { serial: 'PC6' })]));
  await ok(report(k1, 'collector', [checked(printer, { kind: 'printer', hostname: 'Printer', readings: { printerErrors: ['jammed'], dropsLastHour: 0 } }), checked(pc, { kind: 'computer', hostname: 'PC', ip: '10.0.0.6' })]));
  // The other branch uses the same address. That is another computer.
  await ok(report(k2, 'agent', [agent('serial:PC9', { ip: '10.0.0.6' })]));
  const list = async () => Object.fromEntries((await c.admin('GET', '/devices')).body.map(d => [d.hostname, d]));
  const alerts = async () => (await c.admin('GET', '/alerts')).body.map(a => `${a.name} ${a.code}`);
  let now = await list();
  assert.deepEqual(Object.keys(now).sort(), ['Printer', 'serial:COL', 'serial:PC6', 'serial:PC9']);
  assert.deepEqual([now.Printer.assetId, now['serial:PC6'].readings.latencyMs, now['serial:PC9'].readings.latencyMs], [printer, 1, undefined]);
  assert.deepEqual((await c.admin('GET', '/overview')).body.map(b => b.devices), [3, 1]);
  assert.deepEqual(await alerts(), ['Printer printer']);

  // A PC that says it switched off, or whose firewall drops the checks, is no lost connection.
  await ok(report(k1, 'collector', [checked(printer, { reachable: false }), checked(pc, { reachable: false })]));
  assert.deepEqual(await alerts(), ['Printer connection']);
  await pool.query("UPDATE devices SET last_report_at = now() - interval '1 hour' WHERE uid = 'serial:PC6'");
  assert.deepEqual(await alerts(), ['Printer connection', 'serial:PC6 connection']);
  assert.match((await list())['serial:PC6'].alerts[0].text, /not reachable on the network/);
  await ok(report(k1, 'collector', [checked(printer), checked(pc)]));
  assert.match((await list())['serial:PC6'].alerts[0].text, /still answers/);

  // The branch loses the internet: one alert.
  await pool.query("UPDATE devices SET last_report_at = now() - interval '1 hour' WHERE branch_id = $1", [N1]);
  assert.deepEqual(await alerts(), ['N1 branch']);

  await makeUser(c.id, 'n2', 'manager', [N2]); await makeUser(c.id, 'look', 'viewer');
  const n2 = await signIn('NET', 'n2'), look = await signIn('NET', 'look');
  assert.deepEqual((await n2('GET', '/device-list?branchId=' + N1)).body, []);
  assert.equal((await n2('DELETE', '/devices/' + now.Printer.id)).status, 404);
  assert.equal((await look('DELETE', '/devices/' + now.Printer.id)).status, 403);
  assert.equal((await look('GET', '/device-list?branchId=' + N1)).status, 403);
  assert.equal((await c.admin('DELETE', '/devices/' + now.Printer.id)).status, 200);
  assert.equal((await list()).Printer, undefined);
  assert.equal((await c.admin('GET', '/audit')).body[0].action, 'Monitored device removed');
  for (const readings of [{ printerErrors: ['fire'] }, { printerErrors: 'jammed' }, { lossPercent: 101 }, { dropsLastHour: 1.5 }]) assert.equal((await report(k1, 'collector', [{ uid: 'x', readings }])).status, 400);
});

test('agents report devices for their own branch only', async () => {
  const { body: { key } } = await org.admin('POST', '/agent-keys', { branchId: A, name: 'Collector' });
  const report = (devices, k = key, source = 'collector') => call('POST', '/agent/v1/report', { source, devices }, { headers: { Authorization: 'Bearer ' + k, 'X-ITOps': '' } });
  const asset = (await org.admin('POST', '/assets', { branchId: A, name: 'Lobby printer', serial: 'PRN-77' })).body.id;
  const printer = { uid: 'prn-77', kind: 'printer', hostname: 'lobby-printer', ip: '10.10.20.40', mac: '00-11-22-aa-bb-cc', serial: 'prn-77', readings: { supplies: [{ name: 'Black toner', percent: 8 }] } };
  assert.deepEqual((await report([printer, { uid: 'pc-1', kind: 'computer', hostname: 'pc-1', serial: 'Default string', readings: { disks: [{ name: 'C:', totalBytes: 100, freeBytes: 7 }] } }])).body, { accepted: 2, nextReportSeconds: 300 });
  const list = async () => (await org.admin('GET', '/devices')).body;
  const one = async uid => (await list()).find(d => d.uid === uid);
  assert.deepEqual([(await one('prn-77')).assetId, (await one('prn-77')).mac, (await one('prn-77')).status], [asset, '00:11:22:AA:BB:CC', 'online']);
  assert.equal((await one('pc-1')).serial, null);

  assert.equal((await report([{ uid: 'twice', hostname: 'a' }, { uid: 'twice', hostname: 'b' }])).body.accepted, 2);
  assert.equal((await one('twice')).hostname, 'b');
  await pool.query("DELETE FROM devices WHERE uid = 'twice'");

  // A lost connection keeps the last known details.
  const lastSeen = (await one('prn-77')).lastReachableAt;
  await report([{ uid: 'prn-77', reachable: false }]);
  const lost = await one('prn-77');
  assert.deepEqual([lost.status, lost.kind, lost.ip, lost.readings.supplies[0].percent, lost.lastReachableAt], ['unreachable', 'printer', '10.10.20.40', 8, lastSeen]);
  await pool.query("UPDATE devices SET last_report_at = now() - interval '1 hour' WHERE uid = 'pc-1'");
  assert.equal((await one('pc-1')).status, 'silent');
  assert.deepEqual((await org.admin('GET', '/overview')).body.map(b => [b.name, b.devices, b.unreachable, b.silent]), [['A', 2, 1, 1], ['B', 0, 0, 0]]);

  // Alerts for the same moment, and a PC that said it was switching off.
  assert.deepEqual((await org.admin('GET', '/alerts')).body.map(a => [a.name, a.branchName, a.level, a.code]), [['lobby-printer', 'A', 'crit', 'connection'], ['lobby-printer', 'A', 'warn', 'supply'], ['pc-1', 'A', 'warn', 'connection'], ['pc-1', 'A', 'warn', 'disk-space']]);
  await pool.query(`UPDATE devices SET inventory = inventory || '{"powerState":"shutdown"}' WHERE uid = 'pc-1'`);
  assert.deepEqual([(await one('pc-1')).status, (await one('pc-1')).alerts.map(a => a.code), (await org.admin('GET', '/overview')).body[0].off], ['off', ['disk-space'], 1]);

  const pc = await one('pc-1');
  assert.equal((await org.admin('POST', `/devices/${pc.id}/asset`, {})).status, 201);
  assert.equal((await one('pc-1')).assetName, 'pc-1');
  assert.equal((await org.admin('POST', `/devices/${pc.id}/asset`, {})).status, 400);

  // The same uid in another branch is another device.
  const other = (await org.admin('POST', '/agent-keys', { branchId: B, name: 'B agent' })).body.key;
  await report([{ uid: 'prn-77', kind: 'printer', hostname: 'other' }], other);
  assert.equal((await list()).filter(d => d.uid === 'prn-77').length, 2);
  assert.equal((await one('prn-77')).branchId !== undefined, true);

  // The local network address of the test copy takes reports and nothing else.
  const door = createAgentApp().listen(0, '127.0.0.1');
  await new Promise(r => door.once('listening', r));
  const at = `http://127.0.0.1:${door.address().port}`;
  const knock = (path, method, auth) => fetch(at + path, { method, headers: { Authorization: auth || '', 'Content-Type': 'application/json', Cookie: org.admin.cookie, 'X-ITOps': '1' },
    body: method === 'POST' ? JSON.stringify({ source: 'agent', devices: [{ uid: 'lan-pc', kind: 'computer' }] }) : undefined }).then(r => r.status);
  assert.equal(await knock('/api/agent/v1/report', 'POST', 'Bearer ' + key), 200);
  assert.equal(await knock('/api/agent/v1/report', 'POST'), 401);
  for (const path of ['/', '/api/me', '/api/assets', '/api/agent-keys']) assert.equal(await knock(path, 'GET'), 404, path);
  assert.equal(await knock('/api/login', 'POST'), 404);
  door.closeAllConnections(); door.close();
  assert.equal((await one('lan-pc')).branchId, A);

  for (const wrong of [[{ kind: 'printer' }], [{ uid: 'x', kind: 'toaster' }], [{ uid: 'x', readings: { supplies: [{ name: 'T', percent: 400 }] } }], []]) assert.equal((await report(wrong)).status, 400);
  assert.equal((await report([printer], 'itops_' + 'x'.repeat(43))).status, 401);
  assert.equal((await call('GET', '/assets', null, { headers: { Authorization: 'Bearer ' + key } })).status, 401);
  const { id } = (await org.admin('GET', '/agent-keys')).body.find(k => k.name === 'Collector');
  await org.admin('DELETE', '/agent-keys/' + id);
  assert.equal((await report([printer])).status, 401);
});
