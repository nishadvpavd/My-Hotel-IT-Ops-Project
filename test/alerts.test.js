import test from 'node:test';
import assert from 'node:assert/strict';
import { allAlerts, deviceAlerts, hotelRules } from '../src/alerts.js';
import { softwareKey } from '../src/software.js';

const disk = (free, health, name = 'C:') => ({ name, totalBytes: 1000, freeBytes: free, health });
const see = d => deviceAlerts({ kind: 'computer', status: 'online', readings: {}, inventory: {}, ...d }).map(a => `${a.level} ${a.code}`);

test('alerts follow the latest report', () => {
  assert.deepEqual(see({}), []);
  assert.deepEqual(see({ readings: null, inventory: null }), []);
  assert.deepEqual(see({ readings: { disks: [disk(100, 'Healthy')], memory: { totalBytes: 100, usedBytes: 89 } } }), []);
  assert.deepEqual(see({ readings: { disks: [disk(99)] } }), ['warn disk-space']);
  assert.deepEqual(see({ readings: { disks: [disk(0)] } }), ['crit disk-space']);
  assert.deepEqual(see({ readings: { disks: [disk(500, 'Warning'), disk(500, 'Failure predicted', 'D:'), disk(500, 'Unknown', 'E:'), disk(500, 'constructor', 'F:')] } }), ['crit disk-health', 'warn disk-health']);
  assert.deepEqual(see({ readings: { disks: [{ name: 'Disk 2', totalBytes: 1000, freeBytes: null, health: 'Unhealthy' }] } }), ['crit disk-health']);
  assert.deepEqual(see({ readings: { memory: { totalBytes: 100, usedBytes: 90 } } }), ['warn memory']);
  assert.deepEqual(see({ readings: { memory: { totalBytes: 100, usedBytes: 96 } } }), ['crit memory']);
  assert.deepEqual(see({ readings: { memory: { totalBytes: null, usedBytes: null }, disks: [disk(null)] } }), []);
});

test('lost contact is told apart from switched off', () => {
  const full = { memory: { totalBytes: 100, usedBytes: 99 } };
  assert.deepEqual(see({ status: 'silent', readings: full }), ['warn connection']);
  assert.deepEqual(see({ status: 'silent', kind: 'server' }), ['crit connection']);
  assert.deepEqual(see({ status: 'off', readings: full }), []);
  assert.deepEqual(see({ status: 'off', kind: 'server' }), ['warn connection']);
  assert.deepEqual(see({ status: 'unreachable', kind: 'printer' }), ['crit connection']);
});

test('printers and connections of checked devices', () => {
  const net = d => see({ kind: 'printer', source: 'collector', ...d });
  const toner = (...percents) => ({ supplies: percents.map((percent, i) => ({ name: 'Toner ' + i, percent })) });
  assert.deepEqual(net({ readings: toner(11, null) }), []);
  assert.deepEqual(net({ readings: toner(10, 3, 0) }), ['warn supply', 'warn supply']);
  assert.deepEqual(net({ readings: { ...toner(null), printerErrors: ['lowToner', 'jammed'] } }), ['warn printer', 'warn printer']);
  assert.deepEqual(net({ readings: { ...toner(5), printerErrors: ['lowToner'] } }), ['warn supply']);
  assert.deepEqual(net({ readings: { lossPercent: 19, dropsLastHour: 2 } }), []);
  assert.deepEqual(net({ readings: { lossPercent: 20, dropsLastHour: 2 } }), ['warn unstable']);
  assert.deepEqual(net({ readings: { lossPercent: 50, dropsLastHour: 3 } }), ['warn unstable']);
  assert.deepEqual(net({ status: 'unreachable', lastReachableAt: 'x', readings: { lossPercent: 50, dropsLastHour: 9, printerErrors: ['jammed'] } }), ['crit connection']);
  assert.deepEqual(net({ status: 'unreachable', lastReachableAt: null }), ['warn connection']);
  assert.deepEqual(see({ status: 'unreachable', kind: 'laptop', source: 'collector', lastReachableAt: 'x' }), ['warn connection']);
  assert.deepEqual(see({ status: 'silent', kind: 'server', onNetwork: true }), ['warn connection']);
  assert.deepEqual(see({ status: 'silent', kind: 'server', onNetwork: false }), ['crit connection']);
});

test('each hotel can have its own limits, and a problem keeps its key', () => {
  const d = { kind: 'printer', source: 'collector', status: 'online', lastReachableAt: 'x', readings: { supplies: [{ name: 'Black', percent: 15 }] } };
  assert.deepEqual(deviceAlerts(d), []);
  assert.deepEqual(deviceAlerts(d, hotelRules({ toner: { warn: 20 } })).map(a => a.key), ['supply:Black']);
  const down = { ...d, readings: {}, status: 'unreachable', unreachableMinutes: 4 };
  assert.equal(deviceAlerts(down).length, 1);
  assert.equal(deviceAlerts(down, hotelRules({ unreachable: { wait: 5 } })).length, 0);
  assert.deepEqual(deviceAlerts(down, hotelRules({ unreachable: { level: 'off' } })), []);
  const rows = ['A', 'B'].map(b => ({ ...d, id: b, uid: b, branchId: b, name: b }));
  assert.deepEqual(allAlerts(rows, b => hotelRules(b === 'B' && { toner: { warn: 20 } })).map(a => a.name), ['B']);
});

test('one cause gives one alert', () => {
  let n = 0;
  const agent = (uid, status, more) => ({ id: ++n, uid, name: uid, branchId: 'B', branchName: 'Beach', source: 'agent', kind: 'computer', status, inventory: {}, readings: {}, lastReachableAt: 'x', lastReportAt: '2026-01-01', ...more });
  const dev = (status, more) => agent('d' + n, status, { source: 'collector', kind: 'switch', inventory: { collector: 'C' }, ...more });
  const all = list => allAlerts(list).map(a => `${a.level} ${a.name} ${a.code}`);
  const on = agent('PC', 'online');
  // The collector is switched off, or lost: its devices are not reported one by one.
  assert.deepEqual(all([agent('C', 'off'), dev('silent'), dev('silent'), on]), ['crit C collector']);
  assert.deepEqual(all([agent('C', 'off'), dev('silent'), dev('silent')]), ['crit C collector']);
  assert.deepEqual(all([agent('C', 'silent'), dev('silent'), dev('silent'), on]), ['crit C collector']);
  assert.deepEqual(all([agent('C', 'off'), agent('PC', 'off')]), []);
  // The whole branch.
  assert.deepEqual(all([agent('C', 'silent'), dev('silent'), dev('silent'), agent('PC', 'off')]), ['crit Beach branch']);
  assert.deepEqual(all([agent('A', 'silent'), agent('PC', 'silent'), { ...agent('Z', 'online'), branchId: 'Other' }]), ['crit Beach branch']);
  assert.deepEqual(all([agent('A', 'silent'), agent('PC', 'off')]), ['warn A connection']);
  // Everything behind the collector is down, or only some of it.
  assert.deepEqual(all([agent('C', 'online'), dev('unreachable'), dev('unreachable'), dev('unreachable')]), ['crit C collector']);
  assert.equal(all([agent('C', 'online'), dev('unreachable'), dev('unreachable'), dev('online')]).length, 2);
  assert.equal(all([agent('C', 'online'), dev('unreachable'), dev('unreachable')]).length, 2);
  // A device that left the list, and one whose collector was removed.
  assert.deepEqual(all([agent('C', 'online'), dev('silent', { name: 'old' }), dev('online')]), ['warn old connection']);
  assert.deepEqual(all([dev('silent', { name: 'old' }), on]), ['warn old connection']);
  // Other problems stay visible, and nothing internal is passed on.
  const toner = { supplies: [{ name: 'Black', percent: 1 }] }, [a, b] = allAlerts([agent('C', 'silent'), dev('silent', { name: 'P', readings: toner }), on]);
  assert.deepEqual([a.code, b.code, 'readings' in a, 'inventory' in b, 'uid' in b], ['collector', 'supply', false, false, false]);
});

test('the condition of a computer raises alerts', () => {
  const sys = (system, more = {}) => see({ readings: { system, ...more } });
  assert.deepEqual(sys({}), []);
  assert.deepEqual(sys({ antivirus: { name: 'AV', enabled: true, upToDate: null }, firewallOff: [], missingUpdates: 0, missingUpdateDays: null, updateCheckDays: 1, restartPending: false, stoppedServices: [], unexpectedRestarts7d: 0, diskErrors24h: 0, hardwareErrors24h: 0 }), []);
  assert.deepEqual(sys({ antivirus: { name: 'AV', enabled: false, upToDate: false } }), ['crit antivirus-off']);
  assert.deepEqual(sys({ antivirus: { name: 'AV', enabled: true, upToDate: false }, firewallOff: ['Public'] }), ['warn antivirus-old', 'warn firewall-off']);
  assert.deepEqual(sys({ missingUpdates: 2, missingUpdateDays: 29 }), []);
  assert.deepEqual(sys({ missingUpdates: 2, missingUpdateDays: 95 }), ['crit updates-missing']);
  assert.deepEqual(sys({ restartPending: true }, { uptimeSeconds: 6 * 86400 }), []);
  assert.deepEqual(sys({ restartPending: true }, { uptimeSeconds: 8 * 86400 }), ['warn restart-pending']);
  assert.deepEqual(sys({ stoppedServices: ['Print Spooler', 'SQL Server'], unexpectedRestarts7d: 3, diskErrors24h: 1, hardwareErrors24h: 1 }), ['crit unexpected-restart', 'warn disk-errors', 'warn hardware-errors', 'warn service-stopped', 'warn service-stopped']);
  assert.deepEqual(see({ readings: { cpuPercent: 95, disks: [{ name: 'C:', temperatureC: 80, wearPercent: 85 }] } }), ['crit disk-temperature', 'warn cpu', 'warn disk-wear']);
  assert.deepEqual(see({ status: 'silent', readings: { cpuPercent: 100 } }), ['warn connection']);
  const [a] = deviceAlerts({ kind: 'computer', status: 'online', readings: { system: { antivirus: { name: 'AV', enabled: false } } } }, hotelRules({ 'antivirus-off': { level: 'off' } }));
  assert.equal(a, undefined);
});

test('a version is not part of what is approved, but the maker and the file are', () => {
  assert.equal(softwareKey('7-Zip 24.08 (x64)', 'Igor Pavlov'), softwareKey('7-Zip 25.01 (x64)', 'Igor Pavlov'));
  assert.equal(softwareKey('GoogleUpdaterService143.0.7482.0', '"C:\\G\\143.0.7482.0\\u.exe" --x'), softwareKey('GoogleUpdaterService144.1.1.0', '"C:\\G\\144.1.1.0\\u.exe" --x'));
  assert.notEqual(softwareKey('Chrome', 'Google LLC'), softwareKey('Chrome', 'Someone'));
  assert.notEqual(softwareKey('Spooler', 'C:\\Windows\\System32\\spoolsv.exe'), softwareKey('Spooler', 'C:\\Temp\\spoolsv.exe'));
});
