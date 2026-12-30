import test from 'node:test';
import assert from 'node:assert/strict';
import { deviceAlerts } from '../src/alerts.js';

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
