/** What is wrong with a device right now, judged from its latest report and the rules of its hotel. No database or Node code in here: the server also runs on Cloudflare Workers. */

import { SYSTEM_RULES, systemFindings } from './system-alerts.js';

/**
 * Every kind of alert. Each hotel can change each of them on the Alert settings page, which draws itself from this list.
 * normally: the level when the hotel leaves it at "Standard", in words.
 * wait: minutes that a device may be unreachable before it is an alert, on top of the minute and a half that the collector takes to be sure.
 * limits: only for rules with numbers. The default warning and high limit (null for never), and whether a value below or above them is bad.
 * Agents send memory use averaged over five minutes, so a short peak does not raise an alert.
 */
export const RULES = {
  unreachable: { label: 'Device not reachable on the network', normally: 'high', wait: 0 },
  'computer-unreachable': { label: 'PC without an agent not reachable, or switched off', normally: 'warning', wait: 0 },
  'connection-drops': { label: 'Connection keeps dropping', normally: 'by the limits', limits: { warn: 3, crit: null, bad: 'above', unit: 'drops in an hour' } },
  'connection-loss': { label: 'Unstable connection', normally: 'by the limits', limits: { warn: 20, crit: null, bad: 'above', unit: '% of checks lost' } },
  'branch-lost': { label: 'No contact with the whole branch', normally: 'high' },
  'collector-lost': { label: 'The PC that checks other devices stopped', normally: 'high' },
  toner: { label: 'Printer toner or other supply low', normally: 'by the limits', limits: { warn: 10, crit: null, bad: 'below', unit: '% left' } },
  'printer-error': { label: 'Printer needs attention, such as a paper jam', normally: 'warning' },
  'unknown-device': { label: 'Unknown device on the network that nobody approved', normally: 'warning' },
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
  return Object.fromEntries(Object.entries(RULES).map(([id, { limits, wait }]) =>
    [id, { level: 'standard', email: true, ...(wait !== undefined && { wait }), ...(limits && { warn: limits.warn, crit: limits.crit }), ...changed?.[id] }]));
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

/** What a printer can say is wrong. A low toner is only used when the printer gives no toner levels. */
export const PRINTER_ERRORS = { noPaper: 'Out of paper', lowToner: 'The printer says that toner is low', noToner: 'Out of toner', doorOpen: 'A door is open', jammed: 'Paper jam', offline: 'The printer is set to offline',
  serviceRequested: 'The printer asks for service', inputTrayMissing: 'A paper tray is missing', outputTrayMissing: 'The output tray is missing', markerSupplyMissing: 'A toner or ink cartridge is missing', outputFull: 'The output tray is full' };
export const worstFirst = (a, b) => (a.level === 'warn') - (b.level === 'warn');
const HEALTH = { warning: 'warn', unhealthy: 'crit', 'failure predicted': 'crit' };
const HEALTH_TEXT = { warning: 'the disk reports a warning', unhealthy: 'the disk is failing', 'failure predicted': 'the disk expects to fail soon. Back it up and replace it' };
const usable = n => typeof n === 'number' && Number.isFinite(n);

/**
 * Takes { kind, status, source, readings, inventory, lastReachableAt, unreachableMinutes, onNetwork, newSoftware } and returns a list of { rule, level: 'crit' | 'warn', email, code, key, text }, the worst first.
 * onNetwork is for a computer with an agent that a collector checks too: true or false for what the collector saw, otherwise left out.
 * key names the problem within its device and stays the same while it lasts, so that it is emailed once.
 */
export function deviceAlerts(device, rules = DEFAULTS) {
  const { kind, status, source, readings, inventory, lastReachableAt, unreachableMinutes = Infinity, onNetwork } = device;
  const out = [];
  const add = (rule, normalLevel, code, text, part) => {
    const applied = normalLevel && applyRule(rules, rule, normalLevel);
    if (applied) out.push({ ...applied, code, key: part === undefined ? code : `${code}:${part}`, text });
  };
  const { disks = [], memory, supplies = [], printerErrors, lossPercent, dropsLastHour } = readings || {}, server = kind === 'server';

  if (status === 'unreachable') {
    // Without an agent nobody can tell a PC that is switched off from one that lost its connection.
    const pc = kind === 'computer' || kind === 'laptop', rule = pc ? 'computer-unreachable' : 'unreachable';
    if (unreachableMinutes < rules[rule].wait) { /* not yet */ }
    else if (lastReachableAt === null) add(rule, 'warn', 'connection', 'Never reached. Check the address in the device list. Some devices also block such checks');
    else add(rule, pc ? 'warn' : 'crit', 'connection', pc ? 'Not reachable on the network, or switched off' : 'Not reachable on the network');
  }
  if (status === 'silent') {
    const rule = server && source !== 'collector' ? 'server-silent' : 'computer-silent';
    if (source === 'collector') add(rule, 'warn', 'connection', 'Not checked for over 15 minutes. If it left the device list, remove it under Monitored devices');
    else if (onNetwork === true) add(rule, 'warn', 'connection', 'The agent stopped reporting, but the computer still answers on the network');
    else add(rule, server ? 'crit' : 'warn', 'connection', `Lost contact: no report for over 15 minutes${onNetwork === false ? ', and not reachable on the network' : ''}`);
  }
  // A PC that was switched off in the normal way is no problem. A server that was is worth a look.
  if (status === 'off' && server) add('server-off', 'warn', 'connection', inventory?.powerState === 'sleep' ? 'The server is asleep' : 'The server was shut down');

  for (const d of disks) {
    const health = String(d.health || '').toLowerCase();
    if (Object.hasOwn(HEALTH, health)) add('disk-health', HEALTH[health], 'disk-health', `${d.name} ${HEALTH_TEXT[health]}`, d.name);
    if (!usable(d.freeBytes) || !(d.totalBytes > 0)) continue;
    const free = d.freeBytes / d.totalBytes * 100;
    add('disk-space', levelOf(rules, 'disk-space', free), 'disk-space', `${d.name} is almost full: ${free < 1 ? 'less than 1' : Math.floor(free)}% free`, d.name);
  }
  for (const s of supplies) {
    if (usable(s.percent)) add('toner', levelOf(rules, 'toner', s.percent), 'supply', `${s.name}: ${s.percent > 0 && s.percent < 1 ? 'less than 1' : Math.floor(s.percent)}% left`, s.name);
  }
  // Old readings of these say nothing about a device that has gone quiet.
  if (status === 'online') {
    if (memory?.totalBytes > 0 && usable(memory.usedBytes)) {
      const used = memory.usedBytes / memory.totalBytes * 100;
      add('memory', levelOf(rules, 'memory', used), 'memory', `RAM is ${Math.floor(used)}% used`);
    }
    if (usable(dropsLastHour)) add('connection-drops', levelOf(rules, 'connection-drops', dropsLastHour), 'unstable', `Unstable connection: lost ${dropsLastHour === 1 ? 'once' : `${dropsLastHour} times`} in the last hour`);
    if (usable(lossPercent) && !out.some(a => a.code === 'unstable')) add('connection-loss', levelOf(rules, 'connection-loss', lossPercent), 'unstable', `Unstable connection: ${Math.round(lossPercent)}% of checks get no answer`);
    // "Low toner" is only used when the printer gives no toner levels: with levels, the hotel's own limit decides.
    const levels = supplies.some(s => usable(s.percent));
    for (const e of printerErrors || []) {
      if (Object.hasOwn(PRINTER_ERRORS, e) && !(e === 'lowToner' && (levels || printerErrors.includes('noToner')))) add(/Toner$/.test(e) ? 'toner' : 'printer-error', 'warn', 'printer', PRINTER_ERRORS[e], e);
    }
  }
  for (const f of systemFindings(device)) add(f.rule, f.level || levelOf(rules, f.rule, f.value), f.rule, f.text, f.part);
  return out.sort(worstFirst);
}

/**
 * The alerts of many devices, the worst first. Takes devices as above, with id, uid, branchId, branchName and name.
 * rulesOf(branchId) returns the rules of a branch. One cause gives one alert: a branch without internet, or a collector that stopped, is not one alert for each device.
 */
export function allAlerts(devices, rulesOf = () => DEFAULTS) {
  const out = [], branches = Map.groupBy(devices, d => d.branchId);
  for (const [branchId, list] of branches) {
    const rules = rulesOf(branchId), found = new Map(list.map(d => [d, deviceAlerts(d, rules)]));
    const explained = new Set();                     // devices whose lost connection is covered by another alert
    const wholeBranch = applyRule(rules, 'branch-lost', 'crit'), noCollector = applyRule(rules, 'collector-lost', 'crit'), noSwitch = applyRule(rules, 'unreachable', 'crit');
    const own = ({ readings, inventory, newSoftware, onNetwork, uid, source, unreachableMinutes, ...d }, alert) => out.push({ ...d, ...alert });
    const agents = list.filter(d => d.source === 'agent'), checkedBy = Map.groupBy(list.filter(d => d.source === 'collector'), d => d.inventory?.collector);

    // Nobody in the branch reports any more, and not because everything was switched off.
    const switchedOff = new Set(agents.filter(d => d.status === 'off').map(d => d.uid));
    const lost = list.filter(d => d.status === 'silent' && !switchedOff.has(d.inventory?.collector));
    if (wholeBranch && lost.length >= 2 && list.every(d => d.status === 'silent' || d.status === 'off')) {
      for (const d of lost) explained.add(d);
      const { branchName, lastReportAt } = lost.reduce((a, b) => a.lastReportAt > b.lastReportAt ? a : b);
      out.push({ id: branchId, branchId, branchName, name: branchName, kind: 'branch', status: 'silent', lastReportAt, lastReachableAt: null,
        ...wholeBranch, code: 'branch', key: 'branch', text: `No contact with this branch: ${count(lost)} stopped reporting. Check its internet connection` });
    }
    for (const c of agents) {
      const checked = checkedBy.get(c.uid) || [], quiet = checked.filter(d => d.status === 'silent'), current = checked.filter(d => d.status !== 'silent');
      if (explained.has(c)) continue;
      if (noCollector && quiet.length && (c.status === 'off' || c.status === 'silent')) {
        for (const d of [c, ...quiet]) explained.add(d);
        own(c, { ...noCollector, code: 'collector', key: 'collector', text: `${c.status === 'off' ? 'Switched off' : 'Lost contact'}, so nobody checks the connection of ${count(quiet)}` });
      } else if (noSwitch && current.length >= 3 && current.every(d => found.get(d).some(a => a.code === 'connection')) && current.some(d => d.lastReachableAt !== null)) {
        for (const d of current) explained.add(d);
        own(c, { ...noSwitch, code: 'collector', key: 'collector', text: `None of the ${current.length} devices that this computer checks can be reached. Check the main switch` });
      }
    }
    for (const d of list) for (const a of found.get(d)) if (a.code !== 'connection' || !explained.has(d)) own(d, a);
  }
  return out.sort(worstFirst);
}
const count = list => list.length === 1 ? '1 device' : `${list.length} devices`;
