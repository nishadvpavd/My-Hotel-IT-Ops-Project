/** What is wrong with a device right now, judged from its latest report and the rules of its hotel. No database or Node code in here: the server also runs on Cloudflare Workers. */

import { SYSTEM_RULES, systemFindings } from './system-alerts.js';

/**
 * Every kind of alert. Each hotel can change each of them on the Alert settings page, which draws itself from this list.
 * normally: the level when the hotel leaves it at "Standard", in words.
 * limits: only for rules with numbers. The default warning and high limit (null for never), and whether a value below or above them is bad.
 * Agents send memory use averaged over five minutes, so a short peak does not raise an alert.
 */
export const RULES = {
  unreachable: { label: 'Device not reachable on the network', normally: 'high' },
  'server-silent': { label: 'Server lost contact', normally: 'high' },
  'computer-silent': { label: 'PC or other device lost contact', normally: 'warning' },
  'server-off': { label: 'Server shut down or asleep', normally: 'warning' },
  'disk-space': { label: 'Disk almost full', normally: 'by the limits', limits: { warn: 10, crit: 5, bad: 'below', unit: '% free' } },
  'disk-health': { label: 'Disk failing', normally: 'high, or warning if the disk only reports a warning' },
  memory: { label: 'RAM almost full', normally: 'by the limits', limits: { warn: 90, crit: 95, bad: 'above', unit: '% used' } },
  ...SYSTEM_RULES
};
export const LEVELS = ['standard', 'crit', 'warn', 'off'];

/** The full rules of a hotel: the defaults, with what the hotel changed ({ [rule]: { level, email, warn, crit } }) on top. */
export function hotelRules(changed) {
  return Object.fromEntries(Object.entries(RULES).map(([id, { limits }]) =>
    [id, { level: 'standard', email: true, ...(limits && { warn: limits.warn, crit: limits.crit }), ...changed?.[id] }]));
}
const DEFAULTS = hotelRules();

/** Applies the hotel's choice to an alert that would normally have this level. Returns { rule, level, email }, or null if the hotel switched it off. Only high alerts are emailed. */
export function applyRule(rules, rule, normalLevel) {
  const { level: chosen, email } = rules[rule];
  if (chosen === 'off') return null;
  const level = chosen === 'standard' ? normalLevel : chosen;
  return { rule, level, email: email && level === 'crit' };
}

/** The level of a number under a rule with limits, or null when it is fine. */
export function levelOf(rules, rule, value) {
  const { warn, crit } = rules[rule], below = RULES[rule].limits.bad === 'below';
  const bad = limit => limit !== null && (below ? value < limit : value >= limit);
  return bad(crit) ? 'crit' : bad(warn) ? 'warn' : null;
}

export const worstFirst = (a, b) => (a.level === 'warn') - (b.level === 'warn');
const HEALTH = { warning: 'warn', unhealthy: 'crit', 'failure predicted': 'crit' };
const HEALTH_TEXT = { warning: 'the disk reports a warning', unhealthy: 'the disk is failing', 'failure predicted': 'the disk expects to fail soon. Back it up and replace it' };
const usable = n => typeof n === 'number' && Number.isFinite(n);

/**
 * Takes { kind, status, readings, inventory, newSoftware } and returns a list of { rule, level: 'crit' | 'warn', email, code, key, text }, the worst first.
 * key names the problem within its device and stays the same while it lasts, so that it is emailed once.
 */
export function deviceAlerts(device, rules = DEFAULTS) {
  const { kind, status, readings, inventory } = device;
  const out = [];
  const add = (rule, normalLevel, code, text, part) => {
    const applied = normalLevel && applyRule(rules, rule, normalLevel);
    if (applied) out.push({ ...applied, code, key: part === undefined ? code : `${code}:${part}`, text });
  };
  const { disks = [], memory } = readings || {}, server = kind === 'server';

  if (status === 'unreachable') add('unreachable', 'crit', 'connection', 'Not reachable on the network');
  if (status === 'silent') add(server ? 'server-silent' : 'computer-silent', server ? 'crit' : 'warn', 'connection', 'Lost contact: no report for over 15 minutes');
  // A PC that was switched off in the normal way is no problem. A server that was is worth a look.
  if (status === 'off' && server) add('server-off', 'warn', 'connection', inventory?.powerState === 'sleep' ? 'The server is asleep' : 'The server was shut down');

  for (const d of disks) {
    const health = String(d.health || '').toLowerCase();
    if (Object.hasOwn(HEALTH, health)) add('disk-health', HEALTH[health], 'disk-health', `${d.name} ${HEALTH_TEXT[health]}`, d.name);
    if (!usable(d.freeBytes) || !(d.totalBytes > 0)) continue;
    const free = d.freeBytes / d.totalBytes * 100;
    add('disk-space', levelOf(rules, 'disk-space', free), 'disk-space', `${d.name} is almost full: ${free < 1 ? 'less than 1' : Math.floor(free)}% free`, d.name);
  }
  // Old memory use says nothing about a device that has gone quiet.
  if (status === 'online' && memory?.totalBytes > 0 && usable(memory.usedBytes)) {
    const used = memory.usedBytes / memory.totalBytes * 100;
    add('memory', levelOf(rules, 'memory', used), 'memory', `RAM is ${Math.floor(used)}% used`);
  }
  for (const f of systemFindings(device)) add(f.rule, f.level || levelOf(rules, f.rule, f.value), f.rule, f.text, f.part);
  return out.sort(worstFirst);
}
