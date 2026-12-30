import * as v from './validate.js';

/** Programs and services on computers: reading what an agent sent, storing it, and finding what is new. */

const VERSIONS = /\s*\(?\bv?\d+(\.\d+)+[-\w.]*\)?|\d+(\.\d+)+/g;
/** The same for every version of a program, so an update is not a new program. The maker or file is part of it, so a program cannot borrow the name of an approved one. */
export const softwareKey = (name, origin) => [name, origin].map(s => s.toLowerCase().replace(VERSIONS, '').replace(/["\s]+/g, ' ').trim()).join('|').slice(0, 500);

export function readSoftware(raw, kind, label) {
  if (raw === undefined || raw === null) return null;
  if (!Array.isArray(raw) || raw.length > 3000 || raw.some(x => !x || typeof x !== 'object')) throw v.bad(`${label} must be a list of up to 3000 items.`);
  const out = new Map();
  for (const x of raw) {
    const name = v.text(x.name, `${label} name`, { required: true, max: 300 }), origin = v.text(x.origin, `${label} origin`, { max: 500 });
    out.set(softwareKey(name, origin), { kind, key: softwareKey(name, origin), name, version: v.text(x.version, `${label} version`, { max: 100 }), origin });
  }
  return [...out.values()];
}

/** Stores one complete list of one kind for one device. */
export async function storeSoftware(db, orgId, branchId, uid, kind, list) {
  const { rows: [d] } = await db.query('SELECT id, $3 = ANY(listed) AS listed FROM devices WHERE branch_id = $1 AND uid = $2', [branchId, uid, kind]);
  const values = [d.id, kind, JSON.stringify(list)];
  await db.query(`UPDATE device_software s SET present = false WHERE device_id = $1 AND kind = $2 AND present
    AND NOT EXISTS (SELECT 1 FROM jsonb_to_recordset($3) AS n(key text) WHERE n.key = s.key)`, values);
  await db.query(`INSERT INTO device_software AS s (org_id, branch_id, device_id, kind, key, name, version, origin, baseline)
    SELECT $4, $5, $1, $2, key, name, version, origin, $6 FROM jsonb_to_recordset($3) AS n(key text, name text, version text, origin text)
    ON CONFLICT (device_id, kind, key) DO UPDATE SET name = excluded.name, version = excluded.version, origin = excluded.origin, present = true
    WHERE (s.name, s.version, s.origin, s.present) IS DISTINCT FROM (excluded.name, excluded.version, excluded.origin, true)`, [...values, orgId, branchId, !d.listed]);
  if (!d.listed) await db.query('UPDATE devices SET listed = array_append(listed, $2) WHERE id = $1', [d.id, kind]);
}

const IS_NEW = `s.present AND NOT s.baseline AND NOT EXISTS (SELECT 1 FROM approved_software a WHERE a.branch_id = s.branch_id AND a.kind = s.kind AND a.key = s.key)`;

/** For a query on devices d: what is installed there that nobody has approved. systemFindings reads it as device.newSoftware. */
export const NEW_SOFTWARE = `(SELECT coalesce(jsonb_agg(jsonb_build_object('kind', s.kind, 'key', s.key, 'name', s.name, 'origin', s.origin) ORDER BY s.first_seen_at, s.key), '[]')
  FROM device_software s WHERE s.device_id = d.id AND ${IS_NEW})`;

/** One line for each new program or service in each hotel, with the computers that have it. */
export const newSoftware = async (db, branchId) => (await db.query(`
  SELECT s.branch_id AS "branchId", b.name AS "branchName", s.kind, s.key, min(s.name) AS name, min(s.origin) AS origin, min(s.first_seen_at) AS "firstSeenAt",
    count(*)::int AS computers, (array_agg(DISTINCT coalesce(d.hostname, d.uid)))[1:20] AS names
  FROM device_software s JOIN devices d ON d.id = s.device_id JOIN branches b ON b.id = s.branch_id
  WHERE b.active AND ($1::uuid IS NULL OR s.branch_id = $1) AND ${IS_NEW}
  GROUP BY s.branch_id, b.name, s.kind, s.key ORDER BY min(s.first_seen_at) DESC, s.key LIMIT 1000`, [branchId])).rows;
