import { Router } from 'express';
import { pool, asTenant } from '../db.js';
import { config } from '../config.js';
import { hashToken } from '../secrets.js';
import { tenant, readers, editors, managers, audit, openBranch } from '../auth.js';
import { insertAsset, RETIRED } from '../assets.js';
import { deviceAlerts, PRINTER_ERRORS } from '../alerts.js';
import { currentAlerts, DEVICES, DEVICE_FIELDS, DEVICE_STATUS, rulesByBranch, withNetwork } from '../current-alerts.js';
import * as v from '../validate.js';

const KINDS = { computer: 'Desktop', laptop: 'Laptop', server: 'Server', printer: 'Printer', switch: 'Network - Switch', firewall: 'Network - Firewall',
  'access-point': 'Network - AP', phone: 'IP Phone', ups: 'UPS', camera: 'CCTV', tv: 'Guest Room - IPTV', pos: 'PMS / POS', other: 'Other' };

/* ---------- for signed-in users ---------- */
export const devices = Router();

devices.get('/devices', readers, async (req, res) => {
  const branchId = req.query.branchId ? v.uuid(req.query.branchId, 'Branch') : null;
  const [rows, rulesOf] = await tenant(req, async db => [(await db.query(`
    SELECT ${DEVICE_FIELDS}, d.hostname, host(d.ip) AS ip, d.mac, d.serial, d.manufacturer, d.model, d.os, d.first_seen_at AS "firstSeenAt",
      d.asset_id AS "assetId", s.name AS "assetName", s.asset_tag AS "assetTag"
    FROM ${DEVICES} LEFT JOIN assets s ON s.id = d.asset_id
    WHERE $1::uuid IS NULL OR d.branch_id = $1
    ORDER BY (${DEVICE_STATUS}) IN ('online', 'off'), b.name, lower(coalesce(d.hostname, d.uid)) LIMIT 2000`, [branchId])).rows, await rulesByBranch(db)]);
  res.json(rows.map(withNetwork).map(({ unreachableMinutes, ...d }) => ({ ...d, alerts: deviceAlerts({ ...d, unreachableMinutes }, rulesOf(d.branchId)) })));
});

/** Everything that is wrong now, the worst first. */
devices.get('/alerts', readers, async (req, res) => { res.json(await tenant(req, currentAlerts)); });

/** The assets of a branch that a collector can check: everything in service that has an address. The browser makes a file of it. */
devices.get('/device-list', managers, async (req, res) => {
  const { rows } = await tenant(req, db => db.query(`SELECT id, name, category, type, host(ip) AS ip FROM assets
    WHERE branch_id = $1 AND family(ip) = 4 AND type IN ('Hardware', 'Virtual') AND NOT status = ANY($2) ORDER BY ip, name`, [v.uuid(req.query.branchId, 'Branch'), [...RETIRED, 'In Stock', 'In Repair', 'Spare']]));
  const kinds = new Map(Object.entries(KINDS).map(([kind, category]) => [category.toLowerCase(), kind]));
  res.json(rows.map(a => ({ id: a.id, name: a.name, type: kinds.get(a.category.toLowerCase()) ?? (a.type === 'Virtual' ? 'server' : 'other'), ip: a.ip })));
});

/** For a device that is gone. One that is still reported on comes back with the next report. */
devices.delete('/devices/:id', managers, async (req, res) => {
  await tenant(req, async db => {
    const { rows: [d] } = await db.query('DELETE FROM devices WHERE id = $1 RETURNING branch_id, coalesce(hostname, uid) AS name, uid', [v.uuid(req.params.id)]);
    if (!d) throw v.notFound('The device');
    await audit(db, req, 'Monitored device removed', d.name, { branchId: d.branch_id, uid: d.uid });
  });
  res.json({ ok: true });
});

/** Makes an asset record from what a monitored device reported. */
devices.post('/devices/:id/asset', editors, async (req, res) => {
  const id = await tenant(req, async db => {
    const { rows: [d] } = await db.query('SELECT *, host(ip) AS ip FROM devices WHERE id = $1 FOR UPDATE', [v.uuid(req.params.id)]);
    if (!d) throw v.notFound('The device');
    if (d.asset_id) throw v.bad('This device is already matched to an asset.');
    await openBranch(db, d.branch_id);
    const columns = { type: 'Hardware', name: d.hostname || [d.manufacturer, d.model].filter(Boolean).join(' ') || d.uid, category: KINDS[d.kind],
      serial: d.serial || '', manufacturer: d.manufacturer || '', model: d.model || '', ip: d.ip };
    const assetId = await insertAsset(db, req.user.org_id, d.branch_id, columns, d.os ? { os: d.os } : {});
    await db.query('UPDATE devices SET asset_id = $2 WHERE id = $1', [d.id, assetId]);
    await audit(db, req, 'Asset added from monitored device', columns.name, { branchId: d.branch_id, id: assetId });
    return assetId;
  });
  res.status(201).json({ id });
});

/* ---------- for agents and collectors: see docs/agent-api.md ---------- */
export async function requireAgentKey(req, res, next) {
  const m = /^Bearer (itops_[\w-]{20,100})$/.exec(req.headers.authorization || '');
  const { rows: [k] } = m ? await pool.query(`
    UPDATE agent_keys k SET last_used_at = now() FROM branches b, organisations o
    WHERE k.key_hash = $1 AND k.revoked_at IS NULL AND b.id = k.branch_id AND b.active AND o.id = k.org_id AND o.active
    RETURNING k.org_id, k.branch_id`, [hashToken(m[1])]) : { rows: [] };
  if (!k) throw new v.AppError(401, 'The agent key is missing, wrong or switched off.');
  req.agent = k;
  next();
}

const JUNK_SERIAL = /^(0+|1234567890?|none|n\/?a|unknown|default string|system serial number|to be filled by o\.?e\.?m\.?|not specified)$/i;
const object = (x, label) => {
  if (x === undefined || x === null) return {};
  if (typeof x !== 'object' || Array.isArray(x)) throw v.bad(`${label} must be an object.`);
  if (JSON.stringify(x).includes('\\u0000')) throw v.bad(`${label} holds a character that cannot be stored.`);
  return x;
};
const percent = (x, label) => v.number(x, label, { max: 100 });
const items = (x, label) => {
  if (!Array.isArray(x) || x.length > 64 || x.some(i => !i || typeof i !== 'object')) throw v.bad(`${label} must be a list of up to 64 items.`);
  return x;
};

/** Checks readings that alerts will depend on, and drops anything the format does not define. */
function readReadings(raw) {
  const r = object(raw, 'readings'), out = {};
  if (r.disks !== undefined) out.disks = items(r.disks, 'readings.disks').map(d => {
    const totalBytes = v.number(d.totalBytes, 'Disk totalBytes', { max: 2 ** 53 }), freeBytes = v.number(d.freeBytes, 'Disk freeBytes', { max: 2 ** 53 });
    return { name: v.text(d.name, 'Disk name', { required: true }), totalBytes, freeBytes, health: v.text(d.health, 'Disk health', { max: 60 }) || null };
  });
  if (r.memory !== undefined) {
    const m = object(r.memory, 'readings.memory');
    out.memory = { totalBytes: v.number(m.totalBytes, 'Memory totalBytes', { max: 2 ** 53 }), usedBytes: v.number(m.usedBytes, 'Memory usedBytes', { max: 2 ** 53 }) };
  }
  if (r.cpuPercent !== undefined) out.cpuPercent = percent(r.cpuPercent, 'cpuPercent');
  if (r.supplies !== undefined) out.supplies = items(r.supplies, 'readings.supplies').map(s => ({ name: v.text(s.name, 'Supply name', { required: true }), percent: percent(s.percent, 'Supply percent') }));
  if (r.uptimeSeconds !== undefined) out.uptimeSeconds = v.number(r.uptimeSeconds, 'uptimeSeconds');
  if (r.latencyMs !== undefined) out.latencyMs = v.number(r.latencyMs, 'latencyMs');
  if (r.lossPercent !== undefined) out.lossPercent = percent(r.lossPercent, 'lossPercent');
  if (r.dropsLastHour !== undefined) out.dropsLastHour = v.number(r.dropsLastHour, 'dropsLastHour', { whole: true });
  if (r.printerErrors !== undefined) {
    if (!Array.isArray(r.printerErrors) || r.printerErrors.length > 20) throw v.bad('readings.printerErrors must be a list.');
    out.printerErrors = r.printerErrors.map(e => v.oneOf(e, Object.keys(PRINTER_ERRORS), 'A printer error'));
  }
  return out;
}

function readDevice(d, i, source) {
  if (!d || typeof d !== 'object') throw v.bad(`devices[${i}] must be an object.`);
  try {
    const opt = (x, label) => v.text(x, label) || null;
    const serial = opt(d.serial, 'serial');
    if (d.mac && !v.mac(d.mac)) throw v.bad('mac is not valid.');
    if (d.reachable !== undefined && typeof d.reachable !== 'boolean') throw v.bad('reachable must be true or false.');
    return { uid: v.text(d.uid, 'uid', { required: true }), source, kind: v.oneOf(d.kind ?? 'other', Object.keys(KINDS), 'kind'), hostname: opt(d.hostname, 'hostname'),
      ip: v.ip(d.ip, 'ip'), mac: v.mac(d.mac), serial: serial && !JUNK_SERIAL.test(serial) ? serial : null, manufacturer: opt(d.manufacturer, 'manufacturer'),
      model: opt(d.model, 'model'), os: opt(d.os, 'os'), inventory: object(d.inventory, 'inventory'), readings: readReadings(d.readings), reachable: d.reachable !== false };
  } catch (e) { throw e instanceof v.AppError ? v.bad(`devices[${i}]: ${e.message}`) : e; }
}

export async function receiveReport(req, res) {
  const { source, devices: sent } = req.body;
  v.oneOf(source, ['agent', 'collector'], 'source');
  if (!Array.isArray(sent) || !sent.length || sent.length > 500) throw v.bad('devices must be a list of 1 to 500 devices.');
  const rows = [...new Map(sent.map((d, i) => readDevice(d, i, source)).map(d => [d.uid, d])).values()];   // the last entry wins if a uid is repeated
  const { org_id, branch_id } = req.agent;
  await asTenant({ orgId: org_id, branchIds: [branch_id] }, async db => {
    // Details that a report leaves out keep their last known value, for example while a device is unreachable.
    await db.query(`
        INSERT INTO devices AS d (org_id, branch_id, uid, source, kind, hostname, ip, mac, serial, manufacturer, model, os, inventory, readings, reachable, last_reachable_at, unreachable_since)
        SELECT $1, $2, uid, source, kind, hostname, ip, mac, serial, manufacturer, model, os, inventory, readings, reachable, CASE WHEN reachable THEN now() END, CASE WHEN NOT reachable THEN now() END
        FROM jsonb_populate_recordset(null::devices, $3) ORDER BY uid
        ON CONFLICT (branch_id, uid) DO UPDATE SET source = excluded.source,
          kind = CASE WHEN excluded.kind = 'other' THEN d.kind ELSE excluded.kind END,
          hostname = coalesce(excluded.hostname, d.hostname), ip = coalesce(excluded.ip, d.ip), mac = coalesce(excluded.mac, d.mac),
          serial = coalesce(excluded.serial, d.serial), manufacturer = coalesce(excluded.manufacturer, d.manufacturer),
          model = coalesce(excluded.model, d.model), os = coalesce(excluded.os, d.os),
          inventory = d.inventory || excluded.inventory, readings = d.readings || excluded.readings,
          reachable = excluded.reachable, unreachable_since = CASE WHEN NOT excluded.reachable THEN coalesce(d.unreachable_since, now()) END, last_report_at = now(), last_reachable_at = coalesce(excluded.last_reachable_at, d.last_reachable_at)`,
        [org_id, branch_id, JSON.stringify(rows)]);
    // A device list made by the console names the asset. Row-level security keeps this inside the branch.
    await db.query(`UPDATE devices d SET asset_id = a.id FROM assets a
      WHERE d.branch_id = $1 AND a.branch_id = $1 AND d.asset_id IS NULL AND d.uid = 'asset:' || a.id AND d.uid = ANY($2)`, [branch_id, rows.map(r => r.uid)]);
    // Match other new devices to asset records by serial number, only where exactly one asset has it.
    await db.query(`UPDATE devices d SET asset_id = m.id
      FROM (SELECT lower(serial) AS s, (array_agg(id))[1] AS id FROM assets WHERE branch_id = $1 AND serial <> '' GROUP BY 1 HAVING count(*) = 1) m
      WHERE d.branch_id = $1 AND d.asset_id IS NULL AND lower(d.serial) = m.s AND d.uid = ANY($2)`, [branch_id, rows.map(r => r.uid)]);
  });
  res.json({ accepted: sent.length, nextReportSeconds: config.reportIntervalSeconds });
}
