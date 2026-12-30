/** What is wrong with a device right now, judged from its latest report. No database or Node code in here: the server also runs on Cloudflare Workers. */

/**
 * The limits, where nothing else is set. The agent sends memory use averaged over five minutes, so a short peak does not raise an alert.
 * supplyWarn: percent left. lossWarn: percent of checks without an answer. dropsWarn: lost connections in an hour.
 * offlineMinutes: how long to wait before an unreachable device is an alert, on top of the collector's own minute and a half.
 */
export const LIMITS = { diskFreeWarn: 10, diskFreeCrit: 5, memoryWarn: 90, memoryCrit: 95, supplyWarn: 10, lossWarn: 20, dropsWarn: 3, offlineMinutes: 0 };

const HEALTH = { warning: 'warn', unhealthy: 'crit', 'failure predicted': 'crit' };
const HEALTH_TEXT = { warning: 'the disk reports a warning', unhealthy: 'the disk is failing', 'failure predicted': 'the disk expects to fail soon. Back it up and replace it' };
/** What a printer can say is wrong. A low toner is only used when the printer gives no toner levels. */
export const PRINTER_ERRORS = { noPaper: 'Out of paper', lowToner: 'The printer says that toner is low', noToner: 'Out of toner', doorOpen: 'A door is open', jammed: 'Paper jam', offline: 'The printer is set to offline',
  serviceRequested: 'The printer asks for service', inputTrayMissing: 'A paper tray is missing', outputTrayMissing: 'The output tray is missing', markerSupplyMissing: 'A toner or ink cartridge is missing', outputFull: 'The output tray is full' };
const usable = n => typeof n === 'number' && Number.isFinite(n);
const worstFirst = list => list.sort((a, b) => (a.level === 'warn') - (b.level === 'warn'));

/**
 * Takes { kind, status, source, readings, inventory, lastReachableAt, unreachableMinutes, onNetwork } and returns a list of { level: 'crit' | 'warn', code, key, text },
 * the worst first. The key names the problem within the device and stays the same while its text changes.
 * onNetwork is for a computer with an agent that a collector checks too: true or false for what the collector saw, otherwise left out.
 */
export function deviceAlerts({ kind, status, source, readings, inventory, lastReachableAt, unreachableMinutes = Infinity, onNetwork }, limits = LIMITS) {
  const out = [], add = (level, code, text, part) => out.push({ level, code, key: part ? `${code}:${part}` : code, text });
  const { disks = [], memory, supplies = [], printerErrors, lossPercent, dropsLastHour } = readings || {}, server = kind === 'server';

  if (status === 'unreachable' && unreachableMinutes >= limits.offlineMinutes) {
    if (lastReachableAt === null) add('warn', 'connection', 'Never reached. Check the address in the device list. Some devices also block such checks');
    // Without an agent nobody can tell a PC that is switched off from one that lost its connection.
    else if (kind === 'computer' || kind === 'laptop') add('warn', 'connection', 'Not reachable on the network, or switched off');
    else add('crit', 'connection', 'Not reachable on the network');
  }
  if (status === 'silent') {
    if (source === 'collector') add('warn', 'connection', 'Not checked for over 15 minutes. Remove it here if it left the device list');
    else if (onNetwork === true) add('warn', 'connection', 'The agent stopped reporting, but the computer still answers on the network');
    else add(server ? 'crit' : 'warn', 'connection', `Lost contact: no report for over 15 minutes${onNetwork === false ? ', and not reachable on the network' : ''}`);
  }
  // A PC that was switched off in the normal way is no problem. A server that was is worth a look.
  if (status === 'off' && server) add('warn', 'connection', inventory?.powerState === 'sleep' ? 'The server is asleep' : 'The server was shut down');

  for (const d of disks) {
    const health = String(d.health || '').toLowerCase();
    if (Object.hasOwn(HEALTH, health)) add(HEALTH[health], 'disk-health', `${d.name} ${HEALTH_TEXT[health]}`, d.name);
    if (!usable(d.freeBytes) || !(d.totalBytes > 0)) continue;
    const free = d.freeBytes / d.totalBytes * 100;
    if (free < limits.diskFreeWarn) add(free < limits.diskFreeCrit ? 'crit' : 'warn', 'disk-space', `${d.name} is almost full: ${free < 1 ? 'less than 1' : Math.floor(free)}% free`, d.name);
  }
  for (const s of supplies) {
    if (usable(s.percent) && s.percent <= limits.supplyWarn) add('warn', 'supply', `${s.name}: ${s.percent > 0 && s.percent < 1 ? 'less than 1' : Math.floor(s.percent)}% left`, s.name);
  }
  // Old readings of these say nothing about a device that has gone quiet.
  if (status === 'online') {
    if (memory?.totalBytes > 0 && usable(memory.usedBytes)) {
      const used = memory.usedBytes / memory.totalBytes * 100;
      if (used >= limits.memoryWarn) add(used >= limits.memoryCrit ? 'crit' : 'warn', 'memory', `RAM is ${Math.floor(used)}% used`);
    }
    if (dropsLastHour >= limits.dropsWarn) add('warn', 'unstable', `Unstable connection: lost ${dropsLastHour} times in the last hour`);
    else if (lossPercent >= limits.lossWarn) add('warn', 'unstable', `Unstable connection: ${Math.round(lossPercent)}% of checks get no answer`);
    const lowKnown = out.some(a => a.code === 'supply');
    for (const e of printerErrors || []) {
      if (Object.hasOwn(PRINTER_ERRORS, e) && !(e === 'lowToner' && (lowKnown || printerErrors.includes('noToner')))) add('warn', 'printer', PRINTER_ERRORS[e], e);
    }
  }
  return worstFirst(out);
}

/**
 * The alerts of many devices, the worst first. Takes devices as above, with id, uid, branchId, branchName and name.
 * limitsOf(branchId) returns the limits of a branch. One cause gives one alert: a branch without internet, or a collector that stopped, is not one alert for each device.
 */
export function allAlerts(devices, limitsOf = () => LIMITS) {
  const out = [], branches = Map.groupBy(devices, d => d.branchId);
  for (const [branchId, list] of branches) {
    const limits = limitsOf(branchId), found = new Map(list.map(d => [d, deviceAlerts(d, limits)]));
    const explained = new Set();                     // devices whose lost connection is covered by another alert
    const own = ({ readings, inventory, onNetwork, uid, source, unreachableMinutes, ...d }, alert) => out.push({ ...d, ...alert });
    const agents = list.filter(d => d.source === 'agent'), checkedBy = Map.groupBy(list.filter(d => d.source === 'collector'), d => d.inventory?.collector);

    // Nobody in the branch reports any more, and not because everything was switched off.
    const switchedOff = new Set(agents.filter(d => d.status === 'off').map(d => d.uid));
    const lost = list.filter(d => d.status === 'silent' && !switchedOff.has(d.inventory?.collector));
    if (lost.length >= 2 && list.every(d => d.status === 'silent' || d.status === 'off')) {
      for (const d of lost) explained.add(d);
      const { branchName, lastReportAt } = lost.reduce((a, b) => a.lastReportAt > b.lastReportAt ? a : b);
      out.push({ id: branchId, branchId, branchName, name: branchName, kind: 'branch', status: 'silent', lastReportAt, lastReachableAt: null,
        level: 'crit', code: 'branch', key: 'branch', text: `No contact with this branch: ${count(lost)} stopped reporting. Check its internet connection` });
    }
    for (const c of agents) {
      const checked = checkedBy.get(c.uid) || [], quiet = checked.filter(d => d.status === 'silent'), current = checked.filter(d => d.status !== 'silent');
      if (explained.has(c)) continue;
      if (quiet.length && (c.status === 'off' || c.status === 'silent')) {
        for (const d of [c, ...quiet]) explained.add(d);
        own(c, { level: 'crit', code: 'collector', key: 'collector', text: `${c.status === 'off' ? 'Switched off' : 'Lost contact'}, so nobody checks the connection of ${count(quiet)}` });
      } else if (current.length >= 3 && current.every(d => found.get(d).some(a => a.code === 'connection')) && current.some(d => d.lastReachableAt !== null)) {
        for (const d of current) explained.add(d);
        own(c, { level: 'crit', code: 'collector', key: 'collector', text: `None of the ${current.length} devices that this computer checks can be reached. Check the main switch` });
      }
    }
    for (const d of list) for (const a of found.get(d)) if (a.code !== 'connection' || !explained.has(d)) own(d, a);
  }
  return worstFirst(out);
}
const count = list => list.length === 1 ? '1 device' : `${list.length} devices`;
