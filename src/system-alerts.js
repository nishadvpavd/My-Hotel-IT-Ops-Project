/** What a PC or server says about its own condition, beyond disks, memory and contact. No database or Node code in here, as in alerts.js. */

/** More entries for RULES in alerts.js. */
export const SYSTEM_RULES = {
  cpu: { label: 'Processor very busy', normally: 'by the limits', limits: { warn: 90, crit: 99, bad: 'above', unit: '% busy' } },
  'disk-temperature': { label: 'Disk too hot', normally: 'by the limits', limits: { warn: 65, crit: 75, bad: 'above', unit: '°C' } },
  'disk-wear': { label: 'SSD worn out', normally: 'by the limits', limits: { warn: 80, crit: 95, bad: 'above', unit: '% used up' } },
  'disk-errors': { label: 'Disk errors in 24 hours', normally: 'by the limits', limits: { warn: 1, crit: 10, bad: 'above', unit: 'errors' } },
  'hardware-errors': { label: 'Hardware errors in 24 hours', normally: 'by the limits', limits: { warn: 1, crit: 5, bad: 'above', unit: 'errors' } },
  'unexpected-restart': { label: 'Unexpected restarts in 7 days', normally: 'by the limits', limits: { warn: 1, crit: 3, bad: 'above', unit: 'restarts' } },
  'antivirus-off': { label: 'Antivirus switched off', normally: 'high' },
  'antivirus-old': { label: 'Antivirus out of date', normally: 'warning' },
  'firewall-off': { label: 'Windows firewall switched off', normally: 'warning' },
  'updates-missing': { label: 'Security updates missing', normally: 'by the limits', limits: { warn: 30, crit: 90, bad: 'above', unit: 'days' } },
  'updates-check': { label: 'Windows does not look for updates', normally: 'by the limits', limits: { warn: 30, crit: 90, bad: 'above', unit: 'days' } },
  'restart-pending': { label: 'Restart needed to finish updates', normally: 'by the limits', limits: { warn: 7, crit: 60, bad: 'above', unit: 'days' } },
  'service-stopped': { label: 'Service stopped that should run', normally: 'warning' },
  'new-program': { label: 'New program that nobody approved', normally: 'warning' },
  'new-service': { label: 'New service that nobody approved', normally: 'warning' }
};
const usable = n => typeof n === 'number' && Number.isFinite(n);
const count = (n, one, many) => `${n} ${n === 1 ? one : many}`;

/** Takes { status, readings, newSoftware } and returns { rule, text, part } with either the normal level or the value that the rule's limits are compared with. part tells two findings of one rule apart. */
export function systemFindings({ status, readings, newSoftware }) {
  const out = [], { disks = [], cpuPercent, uptimeSeconds, system } = readings || {}, s = system || {};
  const add = (rule, level, text, part) => out.push({ rule, level, text, part });
  const number = (rule, value, text, part) => { if (usable(value)) out.push({ rule, value, text: text(value), part }); };

  if (status === 'online') number('cpu', cpuPercent, n => `Processor is ${Math.floor(n)}% busy`);
  for (const d of disks) {
    number('disk-temperature', d.temperatureC, n => `${d.name} disk is at ${n} °C`, d.name);
    number('disk-wear', d.wearPercent, n => `${d.name} SSD is ${n}% worn`, d.name);
  }
  number('disk-errors', s.diskErrors24h, n => `${count(n, 'disk error', 'disk errors')} in the last 24 hours`);
  number('hardware-errors', s.hardwareErrors24h, n => `${count(n, 'hardware error', 'hardware errors')} in the last 24 hours, such as memory or processor faults`);
  number('unexpected-restart', s.unexpectedRestarts7d, n => `Restarted unexpectedly ${count(n, 'time', 'times')} in the last 7 days`);
  if (s.antivirus && !s.antivirus.enabled) add('antivirus-off', 'crit', `Antivirus is switched off: ${s.antivirus.name}`);
  if (s.antivirus?.enabled && s.antivirus.upToDate === false) add('antivirus-old', 'warn', `Antivirus is out of date: ${s.antivirus.name}`);
  if (s.firewallOff?.length) add('firewall-off', 'warn', `Firewall is off for these networks: ${s.firewallOff.join(', ')}`);
  number('updates-missing', s.missingUpdates > 0 ? s.missingUpdateDays : null, n => `${count(s.missingUpdates, 'security update', 'security updates')} missing, the oldest for ${count(n, 'day', 'days')}`);
  number('updates-check', s.updateCheckDays, n => `Windows has not looked for updates for ${count(n, 'day', 'days')}`);
  if (s.restartPending) number('restart-pending', Math.floor(uptimeSeconds / 86400), n => `Needs a restart to finish updates. Last restart ${count(n, 'day', 'days')} ago`);
  for (const name of s.stoppedServices || []) add('service-stopped', 'warn', `Service is stopped: ${name}`, name);
  for (const n of newSoftware || []) add(`new-${n.kind}`, 'warn', `New ${n.kind}: ${n.name}${n.origin ? ` (${n.origin})` : ''}`, n.key);
  return out;
}
