import { config } from './config.js';
import { deviceAlerts, hotelRules, worstFirst } from './alerts.js';
import { NEW_SOFTWARE } from './software.js';

/** online: heard from and reachable. unreachable: a collector could not reach it. silent: nothing has reported on it lately. off: the same, but its agent said that it was being switched off. */
export const DEVICE_STATUS = `CASE WHEN d.last_report_at < now() - interval '${config.silentAfterSeconds} seconds'
    THEN CASE WHEN d.inventory->>'powerState' IN ('shutdown', 'sleep') THEN 'off' ELSE 'silent' END
  WHEN NOT d.reachable THEN 'unreachable' ELSE 'online' END`;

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
    SELECT d.id, d.branch_id AS "branchId", b.name AS "branchName", coalesce(d.hostname, d.uid) AS name, d.kind, d.readings, d.inventory, ${NEW_SOFTWARE} AS "newSoftware",
      ${DEVICE_STATUS} AS status, d.last_report_at AS "lastReportAt", d.last_reachable_at AS "lastReachableAt"
    FROM devices d JOIN branches b ON b.id = d.branch_id WHERE b.active ORDER BY b.name, lower(coalesce(d.hostname, d.uid))`);
  return rows.flatMap(({ readings, inventory, newSoftware, ...d }) => deviceAlerts({ ...d, readings, inventory, newSoftware }, rulesOf(d.branchId)).map(a => ({ ...d, ...a }))).sort(worstFirst);
}
