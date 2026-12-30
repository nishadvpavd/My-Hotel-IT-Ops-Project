import { applyRule } from './alerts.js';
import * as v from './validate.js';

/** Devices that a collector found in the networks it watches: reading what it sent, storing it, and finding what nobody knows. */

const SHOWN = 10;                                                    // alerts per branch. The page shows them all

/** Checks the "seen" part of a report. */
export function readSeen(raw) {
  if (raw === undefined || raw === null) return null;
  const list = (x, label, max) => { if (!Array.isArray(x) || x.length > max || x.some(i => !i || typeof i !== 'object')) throw v.bad(`${label} must be a list of up to ${max} items.`); return x; };
  if (typeof raw !== 'object') throw v.bad('seen must be an object.');
  return {
    networks: list(raw.networks, 'seen.networks', 64).map(n => {
      const cidr = v.subnet(n.cidr);
      if (!cidr || +cidr.split('/')[1] < 16 || +cidr.split('/')[1] > 30) throw v.bad('A watched network must be from /16 to /30.');
      return { cidr, name: v.text(n.name, 'Network name') || cidr, found: v.number(n.found, 'Network found', { max: 100000, whole: true }) ?? 0 };
    }),
    devices: list(raw.devices, 'seen.devices', 5000).map(d => {
      const mac = v.mac(d.mac), ip = v.ip(d.ip);
      if (!mac || !ip) throw v.bad('Every device in seen.devices needs a mac and an ip.');
      return { mac, ip, name: v.text(d.name, 'Device name', { max: 300 }) };
    })
  };
}

export async function storeSeen(db, orgId, branchId, { networks, devices }) {
  const nets = JSON.stringify([...new Map(networks.map(n => [n.cidr, n])).values()]);
  await db.query(`INSERT INTO watched_networks (org_id, branch_id, cidr, name, found) SELECT $1, $2, cidr, name, found
    FROM jsonb_to_recordset($3) AS n(cidr cidr, name text, found int) ORDER BY cidr
    ON CONFLICT (branch_id, cidr) DO UPDATE SET name = excluded.name, found = excluded.found, last_report_at = now()`, [orgId, branchId, nets]);
  // The join drops anything outside the watched networks.
  await db.query(`INSERT INTO network_devices AS n (org_id, branch_id, mac, ip, name, baseline)
    SELECT DISTINCT ON (x.mac) $1::uuid, $2::uuid, x.mac, x.ip, x.name, w.first_seen_at > now() - interval '1 day'
    FROM jsonb_to_recordset($3) AS x(mac text, ip inet, name text)
    JOIN jsonb_to_recordset($4) AS s(cidr cidr) ON x.ip <<= s.cidr JOIN watched_networks w ON w.branch_id = $2 AND w.cidr = s.cidr ORDER BY x.mac, masklen(w.cidr) DESC
    ON CONFLICT (branch_id, mac) DO UPDATE SET ip = excluded.ip, name = coalesce(nullif(excluded.name, ''), n.name), last_seen_at = now()`, [orgId, branchId, JSON.stringify(devices), nets]);
  await db.query("DELETE FROM network_devices WHERE branch_id = $1 AND NOT baseline AND approved_at IS NULL AND last_seen_at < now() - interval '30 days'", [branchId]);
}

/** A PC or server with an agent is known by the MAC address that its agent reports. */
const UNKNOWN = `(NOT n.baseline AND n.approved_at IS NULL AND NOT EXISTS (SELECT 1 FROM devices d WHERE d.branch_id = n.branch_id AND d.source = 'agent' AND d.mac = n.mac))`;

export async function networkDevices(db, branchId) {
  const { rows } = await db.query(`SELECT n.id, n.branch_id AS "branchId", b.name AS "branchName", n.mac, host(n.ip) AS ip, n.name, n.baseline, n.approved_by AS "approvedBy", n.approved_at AS "approvedAt",
      n.first_seen_at AS "firstSeenAt", n.last_seen_at AS "lastSeenAt", ${UNKNOWN} AS unknown,
      (SELECT w.name FROM watched_networks w WHERE w.branch_id = n.branch_id AND n.ip <<= w.cidr ORDER BY masklen(w.cidr) DESC LIMIT 1) AS network,
      (SELECT a.name FROM assets a WHERE a.branch_id = n.branch_id AND a.ip = n.ip ORDER BY a.name LIMIT 1) AS "assetName"
    FROM network_devices n JOIN branches b ON b.id = n.branch_id WHERE b.active AND ($1::uuid IS NULL OR n.branch_id = $1)
    ORDER BY ${UNKNOWN} DESC, n.first_seen_at DESC, n.ip LIMIT 3000`, [branchId]);
  const { rows: networks } = await db.query(`SELECT w.branch_id AS "branchId", b.name AS "branchName", w.cidr::text AS cidr, w.name, w.found, w.first_seen_at AS "firstSeenAt", w.last_report_at AS "lastReportAt",
      w.first_seen_at > now() - interval '1 day' AS learning
    FROM watched_networks w JOIN branches b ON b.id = w.branch_id WHERE b.active AND ($1::uuid IS NULL OR w.branch_id = $1) ORDER BY b.name, w.cidr`, [branchId]);
  const part = unknown => rows.filter(r => r.unknown === unknown).map(({ unknown: _, ...r }) => r);
  return { networks, unknown: part(true), known: part(false) };
}

/** One alert for each unknown device that was on the network in the last day, the newest first, and one for the rest when there are many. */
export async function unknownDeviceAlerts(db, rulesOf) {
  const { rows } = await db.query(`SELECT * FROM (SELECT n.id, n.branch_id AS "branchId", b.name AS "branchName", n.mac, host(n.ip) AS ip, n.name, n.last_seen_at AS "lastReportAt",
      row_number() OVER newest::int AS place, count(*) OVER (PARTITION BY n.branch_id)::int AS total
    FROM network_devices n JOIN branches b ON b.id = n.branch_id WHERE b.active AND n.last_seen_at > now() - interval '1 day' AND ${UNKNOWN}
    WINDOW newest AS (PARTITION BY n.branch_id ORDER BY n.first_seen_at DESC, n.id)) x WHERE place <= $1 + 1 ORDER BY "branchName", place`, [SHOWN]);
  return rows.flatMap(({ mac, ip, name, place, total, ...d }) => {
    const rule = applyRule(rulesOf(d.branchId), 'unknown-device', 'warn'), base = { ...d, kind: 'unknown device', status: 'online', lastReachableAt: d.lastReportAt, ...rule, code: 'unknown-device' };
    if (!rule) return [];
    if (place > SHOWN) return [{ ...base, id: d.branchId, name: d.branchName, key: 'unknown-devices', text: `${total - SHOWN} more unknown devices on the network. See the Unknown devices page` }];
    return [{ ...base, name: name || ip, key: 'unknown-device', text: `Unknown device on the network: ${ip}, MAC address ${mac}` }];
  });
}
