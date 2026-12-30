/** What is wrong with a device right now, judged from its latest report. No database or Node code in here: the server also runs on Cloudflare Workers. */

/** The limits. The agent sends memory use averaged over five minutes, so a short peak does not raise an alert. */
export const LIMITS = { diskFreeWarn: 10, diskFreeCrit: 5, memoryWarn: 90, memoryCrit: 95 };

const HEALTH = { warning: 'warn', unhealthy: 'crit', 'failure predicted': 'crit' };
const HEALTH_TEXT = { warning: 'the disk reports a warning', unhealthy: 'the disk is failing', 'failure predicted': 'the disk expects to fail soon. Back it up and replace it' };
const usable = n => typeof n === 'number' && Number.isFinite(n);

/** Takes { kind, status, readings, inventory } and returns a list of { level: 'crit' | 'warn', code, text }, the worst first. */
export function deviceAlerts({ kind, status, readings, inventory }) {
  const out = [], add = (level, code, text) => out.push({ level, code, text });
  const { disks = [], memory } = readings || {}, server = kind === 'server';

  if (status === 'unreachable') add('crit', 'connection', 'Not reachable on the network');
  if (status === 'silent') add(server ? 'crit' : 'warn', 'connection', 'Lost contact: no report for over 15 minutes');
  // A PC that was switched off in the normal way is no problem. A server that was is worth a look.
  if (status === 'off' && server) add('warn', 'connection', inventory?.powerState === 'sleep' ? 'The server is asleep' : 'The server was shut down');

  for (const d of disks) {
    const health = String(d.health || '').toLowerCase();
    if (Object.hasOwn(HEALTH, health)) add(HEALTH[health], 'disk-health', `${d.name} ${HEALTH_TEXT[health]}`);
    if (!usable(d.freeBytes) || !(d.totalBytes > 0)) continue;
    const free = d.freeBytes / d.totalBytes * 100;
    if (free < LIMITS.diskFreeWarn) add(free < LIMITS.diskFreeCrit ? 'crit' : 'warn', 'disk-space', `${d.name} is almost full: ${free < 1 ? 'less than 1' : Math.floor(free)}% free`);
  }
  // Old memory use says nothing about a device that has gone quiet.
  if (status === 'online' && memory?.totalBytes > 0 && usable(memory.usedBytes)) {
    const used = memory.usedBytes / memory.totalBytes * 100;
    if (used >= LIMITS.memoryWarn) add(used >= LIMITS.memoryCrit ? 'crit' : 'warn', 'memory', `RAM is ${Math.floor(used)}% used`);
  }
  return out.sort((a, b) => (a.level === 'warn') - (b.level === 'warn'));
}
