import { config } from './config.js';
import { allAlerts, hotelRules, worstFirst } from './alerts.js';
import { unknownDeviceAlerts } from './network-devices.js';
import { NEW_SOFTWARE } from './software.js';

/** online: heard from and reachable. unreachable: a collector could not reach it. silent: nothing has reported on it lately. off: the same, but its agent said that it was being switched off. */
export const DEVICE_STATUS = `CASE WHEN d.last_report_at < now() - interval '${config.silentAfterSeconds} seconds'
    THEN CASE WHEN d.inventory->>'powerState' IN ('shutdown', 'sleep') THEN 'off' ELSE 'silent' END
  WHEN NOT d.reachable THEN 'unreachable' ELSE 'online' END`;
const COMPUTERS = "('computer', 'laptop', 'server', 'pos')";
/** a, the row of an agent, and c, the row of a collector, are the same computer. */
const SAME = `c.branch_id = a.branch_id AND c.source = 'collector' AND a.source = 'agent'
  AND (c.asset_id = a.asset_id OR lower(c.serial) = lower(a.serial) OR c.mac = a.mac OR (c.ip = a.ip AND c.kind IN ${COMPUTERS}))`;
/**
 * Every device once, as d, with its branch as b. A computer that has an agent and is also checked by a collector is the agent's row.
 * What the collector saw is added to it as n.
 */
export const DEVICES = `devices d JOIN branches b ON b.id = d.branch_id AND b.active
  AND NOT (d.source = 'collector' AND EXISTS (SELECT 1 FROM devices a CROSS JOIN LATERAL (SELECT d.*) c WHERE ${SAME}))
  LEFT JOIN LATERAL (SELECT c.reachable, c.last_reachable_at, c.readings FROM devices c CROSS JOIN LATERAL (SELECT d.*) a
    WHERE ${SAME} AND c.last_report_at >= now() - interval '${config.silentAfterSeconds} seconds' ORDER BY c.last_report_at DESC LIMIT 1) n ON true`;
export const DEVICE_FIELDS = `d.id, d.branch_id AS "branchId", b.name AS "branchName", d.uid, d.source, d.kind, d.readings, d.inventory, ${NEW_SOFTWARE} AS "newSoftware", ${DEVICE_STATUS} AS status,
  d.last_report_at AS "lastReportAt", d.last_reachable_at AS "lastReachableAt",
  coalesce(extract(epoch FROM now() - d.unreachable_since) / 60, 1e9)::float AS "unreachableMinutes",
  n.reachable AS "seenUp", n.last_reachable_at AS "seenUpAt", n.readings AS "seenReadings"`;

/** Adds what a collector saw. A computer that never answered it blocks such checks, so that says nothing. */
export function withNetwork({ seenUp, seenUpAt, seenReadings, ...d }) {
  if (!seenUpAt) return d;
  const { latencyMs, lossPercent, dropsLastHour } = seenReadings;
  return { ...d, onNetwork: seenUp, readings: { ...d.readings, ...(seenUp ? { latencyMs, lossPercent, dropsLastHour } : {}) } };
}

/** The alert rules of every branch this transaction can see, as a function of the branch id. */
export async function rulesByBranch(db) {
  const { rows } = await db.query('SELECT branch_id, rules FROM alert_settings');
  const known = new Map(rows.map(r => [r.branch_id, hotelRules(r.rules)])), standard = hotelRules();
  return branchId => known.get(branchId) ?? standard;
}

/** Everything that is wrong now in the branches this transaction can see, the worst first. The overview and the emails both use this. */
export async function currentAlerts(db) {
  const rulesOf = await rulesByBranch(db);
  const { rows } = await db.query(`
    SELECT ${DEVICE_FIELDS}, coalesce(d.hostname, d.uid) AS name FROM ${DEVICES} ORDER BY b.name, lower(coalesce(d.hostname, d.uid))`);
  return [...allAlerts(rows.map(withNetwork), rulesOf), ...await unknownDeviceAlerts(db, rulesOf)].sort(worstFirst);
}
