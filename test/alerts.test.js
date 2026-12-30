import test from 'node:test';
import assert from 'node:assert/strict';
import { deviceAlerts, hotelRules } from '../src/alerts.js';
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
