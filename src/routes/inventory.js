import { Router } from 'express';
import { tenant, readers, editors, managers, audit, openBranch } from '../auth.js';
import { readAsset, assetJson, insertAsset, RETIRED } from '../assets.js';
import { importConsole } from '../import.js';
import * as v from '../validate.js';

export const inventory = Router();
const PAGE = 100;
const conflict = what => new v.AppError(409, `Someone else changed this ${what} while you had it open. Close it, look at the new details and try again.`);

/* ---------- assets ---------- */
const SELECT = `SELECT a.*, b.name AS branch_name, n.vid AS vlan_vid, n.name AS vlan_name
  FROM assets a JOIN branches b ON b.id = a.branch_id
  LEFT JOIN LATERAL (SELECT vid, name FROM vlans WHERE branch_id = a.branch_id AND subnet >>= a.ip ORDER BY masklen(subnet) DESC, vid LIMIT 1) n ON true`;

inventory.get('/assets', readers, async (req, res) => {
  const q = req.query, where = ['b.active'], params = [];
  const add = (sql, value) => { params.push(value); where.push(sql.replaceAll('?', '$' + params.length)); };
  if (q.branchId) add('a.branch_id = ?', v.uuid(q.branchId, 'Branch'));
  if (q.type) add('a.type = ?', v.text(q.type, 'Section'));
  if (q.category) add('a.category = ?', v.text(q.category, 'Category'));
  if (q.status === 'all') { /* every status */ }
  else if (q.status) add('a.status = ?', v.text(q.status, 'Status'));
  else add('NOT a.status = ANY(?)', RETIRED);
  const search = v.text(q.q, 'Search');
  if (search) add(`concat_ws(' ', a.name, a.asset_tag, a.serial, a.manufacturer, a.model, a.category, a.subcategory, a.department, a.location,
    a.floor, a.assigned_to, host(a.ip), a.vendor, a.po_number, a.notes) ILIKE ?`, `%${search.replace(/[\\%_]/g, '\\$&')}%`);
  const page = v.number(q.page, 'Page', { whole: true, max: 100000 }) || 0;
  const filter = ' WHERE ' + where.join(' AND ');
  res.json(await tenant(req, async db => {
    const { rows } = await db.query(`${SELECT}${filter} ORDER BY lower(a.name), a.id LIMIT ${PAGE} OFFSET ${page * PAGE}`, params);
    const { rows: [t] } = await db.query(`SELECT count(*)::int AS n FROM assets a JOIN branches b ON b.id = a.branch_id${filter}`, params);
    return { total: t.n, page, pageSize: PAGE, rows: rows.map(assetJson) };
  }));
});

/** Values already in use, offered as choices in forms and filters. */
inventory.get('/asset-choices', readers, async (req, res) => {
  res.json(await tenant(req, async db => {
    const out = {};
    for (const column of ['category', 'status', 'department']) {
      out[column] = (await db.query(`SELECT DISTINCT ${column} AS x FROM assets WHERE ${column} <> '' ORDER BY 1`)).rows.map(r => r.x);
    }
    return out;
  }));
});

async function checkTag(db, branchId, tag, exceptId) {
  if (!tag) return;
  await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 1))', [branchId]);
  const { rows: [other] } = await db.query('SELECT name FROM assets WHERE branch_id = $1 AND lower(asset_tag) = lower($2) AND id IS DISTINCT FROM $3 LIMIT 1',
    [branchId, tag, exceptId]);
  if (other) throw v.bad(`Asset tag ${tag} is already used by "${other.name}" in this branch.`);
}

inventory.post('/assets', editors, async (req, res) => {
  const { columns, details } = readAsset({ type: 'Hardware', status: 'Active', name: '', ...req.body });
  const id = await tenant(req, async db => {
    const branch = await openBranch(db, req.body.branchId);
    await checkTag(db, branch.id, columns.asset_tag, null);
    const id = await insertAsset(db, req.user.org_id, branch.id, columns, details);
    await audit(db, req, 'Asset added', columns.name, { branchId: branch.id, id });
    return id;
  });
  res.status(201).json({ id });
});

inventory.patch('/assets/:id', editors, async (req, res) => {
  const id = v.uuid(req.params.id), { columns, details } = readAsset(req.body);
  await tenant(req, async db => {
    const { rows: [old] } = await db.query('SELECT * FROM assets WHERE id = $1 FOR UPDATE', [id]);
    if (!old) throw v.notFound('The asset');
    if (old.version !== req.body.recordVersion) throw conflict('asset');
    await openBranch(db, old.branch_id);
    if (columns.asset_tag && columns.asset_tag.toLowerCase() !== old.asset_tag.toLowerCase()) await checkTag(db, old.branch_id, columns.asset_tag, id);
    const changes = {};
    for (const [k, x] of Object.entries(columns)) if (String(x ?? '') !== String(old[k] ?? '')) changes[k] = [old[k], x];
    for (const [k, x] of Object.entries(details)) if (x !== String(old.details[k] ?? '')) changes[k] = [old.details[k] ?? '', x];
    if (!Object.keys(changes).length) return;
    const names = Object.keys(columns);
    await db.query(`UPDATE assets SET ${names.map((n, i) => `${n} = $${i + 3}, `).join('')}details = details || $2, version = version + 1, updated_at = now() WHERE id = $1`,
      [id, details, ...Object.values(columns)]);
    await audit(db, req, 'Asset changed', columns.name ?? old.name, { branchId: old.branch_id, id, changes });
  });
  res.json({ ok: true });
});

inventory.delete('/assets/:id', managers, async (req, res) => {
  await tenant(req, async db => {
    const { rows: [a] } = await db.query('DELETE FROM assets WHERE id = $1 RETURNING *', [v.uuid(req.params.id)]);
    if (!a) throw v.notFound('The asset');
    await audit(db, req, 'Asset deleted', a.name, { branchId: a.branch_id, deleted: a });    // the full record, so it can be recovered
  });
  res.json({ ok: true });
});

/* ---------- VLANs ---------- */
inventory.get('/vlans', readers, async (req, res) => {
  const branchId = req.query.branchId ? v.uuid(req.query.branchId, 'Branch') : null;
  res.json(await tenant(req, async db => (await db.query(`
    SELECT v.id, v.branch_id AS "branchId", b.name AS "branchName", v.vid, v.name, v.subnet, v.notes, v.version AS "recordVersion",
      (SELECT count(*)::int FROM assets a WHERE a.branch_id = v.branch_id AND a.ip <<= v.subnet) AS assets,
      coalesce((SELECT json_agg(o.vid ORDER BY o.vid) FROM vlans o WHERE o.branch_id = v.branch_id AND o.id <> v.id AND o.subnet && v.subnet), '[]') AS overlaps
    FROM vlans v JOIN branches b ON b.id = v.branch_id
    WHERE b.active AND ($1::uuid IS NULL OR v.branch_id = $1) ORDER BY b.name, v.vid, v.name`, [branchId])).rows));
});

function readVlan(b) {
  const vid = v.number(b.vid, 'VLAN ID', { min: 1, max: 4094, whole: true });
  if (vid === null) throw v.bad('VLAN ID is required.');
  return [vid, v.text(b.name, 'Name / purpose', { required: true }), v.subnet(b.subnet), v.text(b.notes, 'Notes', { max: 5000 })];
}
/** Repeated IDs and overlapping subnets are allowed, as in the console, once the person has confirmed them. */
async function vlanWarnings(db, branchId, [vid, , net], exceptId, confirmed) {
  if (confirmed === true) return;
  const { rows } = await db.query(`SELECT vid, name, subnet, vid = $2 AS same FROM vlans
    WHERE branch_id = $1 AND id IS DISTINCT FROM $4 AND (vid = $2 OR subnet && $3::cidr) ORDER BY vid`, [branchId, vid, net, exceptId]);
  if (rows.length) throw new v.AppError(409, rows.map(r => r.same ? `VLAN ID ${vid} is already used by "${r.name}".` : `${net} overlaps VLAN ${r.vid} (${r.subnet}).`).join(' '), { code: 'confirm' });
}

inventory.post('/vlans', editors, async (req, res) => {
  const values = readVlan(req.body);
  const id = await tenant(req, async db => {
    const branch = await openBranch(db, req.body.branchId);
    await vlanWarnings(db, branch.id, values, null, req.body.confirmed);
    const { rows: [r] } = await db.query('INSERT INTO vlans (org_id, branch_id, vid, name, subnet, notes) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id', [req.user.org_id, branch.id, ...values]);
    await audit(db, req, 'VLAN added', `${values[0]} ${values[1]}`, { branchId: branch.id });
    return r.id;
  });
  res.status(201).json({ id });
});

inventory.put('/vlans/:id', editors, async (req, res) => {
  const id = v.uuid(req.params.id), values = readVlan(req.body);
  await tenant(req, async db => {
    const { rows: [old] } = await db.query('SELECT * FROM vlans WHERE id = $1 FOR UPDATE', [id]);
    if (!old) throw v.notFound('The VLAN');
    if (old.version !== req.body.recordVersion) throw conflict('VLAN');
    await openBranch(db, old.branch_id);
    await vlanWarnings(db, old.branch_id, values, id, req.body.confirmed);
    await db.query('UPDATE vlans SET vid=$2, name=$3, subnet=$4, notes=$5, version=version+1, updated_at=now() WHERE id=$1', [id, ...values]);
    await audit(db, req, 'VLAN changed', `${values[0]} ${values[1]}`, { branchId: old.branch_id, before: { vid: old.vid, name: old.name, subnet: old.subnet, notes: old.notes } });
  });
  res.json({ ok: true });
});

inventory.delete('/vlans/:id', managers, async (req, res) => {
  await tenant(req, async db => {
    const { rows: [n] } = await db.query('DELETE FROM vlans WHERE id = $1 RETURNING *', [v.uuid(req.params.id)]);
    if (!n) throw v.notFound('The VLAN');
    await audit(db, req, 'VLAN deleted', `${n.vid} ${n.name}`, { branchId: n.branch_id, deleted: n });
  });
  res.json({ ok: true });
});

/* ---------- import from the offline console ---------- */
export async function importRoute(req, res) {
  const { data, updateExisting = false, preview = true } = req.body;
  res.json(await tenant(req, async db => {
    const branch = await openBranch(db, req.body.branchId);
    const result = await importConsole(db, req.user.org_id, branch.id, data, { updateExisting: updateExisting === true, preview: preview !== false });
    if (preview === false) {
      await audit(db, req, 'Console data imported', branch.name, { branchId: branch.id, assets: result.assets, vlans: result.vlans });
    }
    return result;
  }));
}
