import { Router } from 'express';
import { tenant, readers, managers, orgAdmins, audit, openBranch } from '../auth.js';
import { hashPassword, temporaryPassword, newToken, hashToken } from '../secrets.js';
import { readUsername } from './platform.js';
import { RETIRED } from '../assets.js';
import { DEVICES, DEVICE_STATUS } from '../current-alerts.js';
import * as v from '../validate.js';

/** Branches, users, agent keys, the chain overview and the audit log of one organisation. */
export const organisation = Router();
const lockOrg = (db, req) => db.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [req.user.org_id]);

/* ---------- overview across branches ---------- */
organisation.get('/overview', readers, async (req, res) => {
  const rows = await tenant(req, async db => (await db.query(`
    SELECT o.id, o.code, o.name, o.city, a.assets, a."warrantySoon", a."warrantyEnded", v.vlans, d.*
    FROM branches o
    CROSS JOIN LATERAL (SELECT count(*)::int AS assets,
        (count(*) FILTER (WHERE warranty_end BETWEEN current_date AND current_date + 60))::int AS "warrantySoon",
        (count(*) FILTER (WHERE warranty_end < current_date))::int AS "warrantyEnded"
      FROM assets WHERE branch_id = o.id AND NOT status = ANY($1)) a
    CROSS JOIN LATERAL (SELECT count(*)::int AS vlans FROM vlans WHERE branch_id = o.id) v
    CROSS JOIN LATERAL (SELECT count(*)::int AS devices,
        (count(*) FILTER (WHERE s = 'online'))::int AS online,
        (count(*) FILTER (WHERE s = 'unreachable'))::int AS unreachable,
        (count(*) FILTER (WHERE s = 'silent'))::int AS silent,
        (count(*) FILTER (WHERE s = 'off'))::int AS off
      FROM (SELECT ${DEVICE_STATUS} AS s FROM ${DEVICES} WHERE d.branch_id = o.id) x) d
    WHERE o.active ORDER BY o.name`, [RETIRED])).rows);
  res.json(rows);
});

/* ---------- branches ---------- */
organisation.get('/branches', readers, async (req, res) => {
  res.json(await tenant(req, async db =>
    (await db.query('SELECT id, code, name, city, country, currency, active FROM branches ORDER BY active DESC, name')).rows));
});

function readBranch(b) {
  const code = v.text(b.code, 'Branch code', { required: true }).toUpperCase();
  if (!/^[A-Z0-9][A-Z0-9-]{0,19}$/.test(code)) throw v.bad('The branch code can use letters, numbers and dashes, 20 characters at most.');
  const currency = v.text(b.currency || 'KWD', 'Currency').toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) throw v.bad('Use a three-letter currency code, such as KWD.');
  return [code, v.text(b.name, 'Branch name', { required: true }), v.text(b.city, 'City'), v.text(b.country, 'Country'), currency];
}

organisation.post('/branches', orgAdmins, async (req, res) => {
  const values = readBranch(req.body);
  const id = await tenant(req, async db => {
    await lockOrg(db, req);
    const { rows: [o] } = await db.query('SELECT kind FROM organisations');
    if (o.kind === 'standalone') throw v.bad('This is a standalone hotel, which has one branch. Ask the platform administrator to change it to a chain first.');
    const { rows: [r] } = await db.query('INSERT INTO branches (org_id, code, name, city, country, currency) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id', [req.user.org_id, ...values]);
    await audit(db, req, 'Branch added', values[1], { branchId: r.id });
    return r.id;
  });
  res.status(201).json({ id });
});

organisation.put('/branches/:id', orgAdmins, async (req, res) => {
  const values = readBranch(req.body), active = req.body.active !== false;
  await tenant(req, async db => {
    await lockOrg(db, req);
    const { rows: [r] } = await db.query('UPDATE branches SET code=$2, name=$3, city=$4, country=$5, currency=$6, active=$7 WHERE id=$1 RETURNING id', [v.uuid(req.params.id), ...values, active]);
    if (!r) throw v.notFound('The branch');
    if (!(await db.query('SELECT 1 FROM branches WHERE active')).rowCount) throw v.bad('At least one branch must stay switched on.');
    await audit(db, req, 'Branch changed', values[1], { branchId: r.id, active });
  });
  res.json({ ok: true });
});

/* ---------- users ---------- */
organisation.get('/users', orgAdmins, async (req, res) => {
  res.json(await tenant(req, async db => (await db.query(`
    SELECT u.id, u.username, u.display_name AS "displayName", u.role, u.all_branches AS "allBranches", u.active, u.last_login_at AS "lastLoginAt",
      coalesce((SELECT json_agg(ub.branch_id) FROM user_branches ub WHERE ub.user_id = u.id), '[]') AS "branchIds"
    FROM users u ORDER BY u.active DESC, u.display_name`)).rows));
});

function readUser(b) {
  const role = v.oneOf(b.role, ['org_admin', 'manager', 'technician', 'viewer'], 'Role');
  const allBranches = role === 'org_admin' || b.allBranches === true;
  const branchIds = allBranches ? [] : [...new Set((Array.isArray(b.branchIds) ? b.branchIds : []).map(x => v.uuid(x, 'Branch')))];
  if (!allBranches && !branchIds.length) throw v.bad('Choose at least one branch for this user.');
  return { displayName: v.text(b.displayName, 'Name', { required: true }), role, allBranches, branchIds };
}
async function setBranches(db, req, userId, ids) {
  await db.query('DELETE FROM user_branches WHERE user_id = $1', [userId]);
  await db.query('INSERT INTO user_branches (org_id, user_id, branch_id) SELECT $1, $2, unnest($3::uuid[])', [req.user.org_id, userId, ids]);
}

organisation.post('/users', orgAdmins, async (req, res) => {
  const u = readUser(req.body), username = readUsername(req.body.username);
  const password = temporaryPassword(), hash = await hashPassword(password);
  const id = await tenant(req, async db => {
    const { rows: [r] } = await db.query(`INSERT INTO users (org_id, username, display_name, password_hash, role, all_branches)
      VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`, [req.user.org_id, username, u.displayName, hash, u.role, u.allBranches]);
    await setBranches(db, req, r.id, u.branchIds);
    await audit(db, req, 'User added', username, { role: u.role });
    return r.id;
  });
  res.status(201).json({ id, username, temporaryPassword: password });
});

organisation.put('/users/:id', orgAdmins, async (req, res) => {
  const id = v.uuid(req.params.id), u = readUser(req.body), active = req.body.active !== false;
  if (id === req.user.id && (!active || u.role !== 'org_admin')) throw v.bad('You cannot switch off or limit your own account.');
  await tenant(req, async db => {
    await lockOrg(db, req);
    const { rows: [r] } = await db.query('UPDATE users SET display_name=$2, role=$3, all_branches=$4, active=$5 WHERE id=$1 RETURNING username',
      [id, u.displayName, u.role, u.allBranches, active]);
    if (!r) throw v.notFound('The user');
    if (!(await db.query("SELECT 1 FROM users WHERE role = 'org_admin' AND active")).rowCount) throw v.bad('At least one administrator must stay active.');
    await setBranches(db, req, id, u.branchIds);
    await audit(db, req, 'User changed', r.username, { role: u.role, active });
  });
  res.json({ ok: true });
});

organisation.post('/users/:id/reset-password', orgAdmins, async (req, res) => {
  const id = v.uuid(req.params.id);
  if (id === req.user.id) throw v.bad('Use "Change password" for your own account.');
  const password = temporaryPassword(), hash = await hashPassword(password);
  // must_change_password also shuts out sessions that are already open, until the new password is used.
  await tenant(req, async db => {
    const { rows: [r] } = await db.query(`UPDATE users SET password_hash=$2, must_change_password=true, failed_logins=0, locked_until=NULL
      WHERE id=$1 RETURNING username`, [id, hash]);
    if (!r) throw v.notFound('The user');
    await audit(db, req, 'Password reset', r.username);
  });
  res.json({ temporaryPassword: password });
});

/* ---------- keys for monitoring agents and collectors ---------- */
organisation.get('/agent-keys', managers, async (req, res) => {
  res.json(await tenant(req, async db => (await db.query(`
    SELECT k.id, k.name, k.key_hint AS hint, k.created_at AS "createdAt", k.last_used_at AS "lastUsedAt", k.revoked_at AS "revokedAt",
      k.branch_id AS "branchId", b.name AS "branchName"
    FROM agent_keys k JOIN branches b ON b.id = k.branch_id ORDER BY k.revoked_at IS NOT NULL, k.created_at DESC`)).rows));
});
organisation.post('/agent-keys', managers, async (req, res) => {
  const name = v.text(req.body.name, 'Key name', { required: true });
  const key = 'itops_' + newToken();
  await tenant(req, async db => {
    const branch = await openBranch(db, req.body.branchId);
    await db.query('INSERT INTO agent_keys (org_id, branch_id, name, key_hash, key_hint) VALUES ($1,$2,$3,$4,$5)',
      [req.user.org_id, branch.id, name, hashToken(key), '…' + key.slice(-4)]);
    await audit(db, req, 'Agent key created', name, { branchId: branch.id });
  });
  res.status(201).json({ key });
});
organisation.delete('/agent-keys/:id', managers, async (req, res) => {
  await tenant(req, async db => {
    const { rows: [k] } = await db.query('UPDATE agent_keys SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL RETURNING name, branch_id', [v.uuid(req.params.id)]);
    if (!k) throw v.notFound('The key');
    await audit(db, req, 'Agent key switched off', k.name, { branchId: k.branch_id });
  });
  res.json({ ok: true });
});

/* ---------- audit log ---------- */
organisation.get('/audit', orgAdmins, async (req, res) => {
  const before = v.number(req.query.before, 'Page', { whole: true });
  res.json(await tenant(req, async db => (await db.query(`
    SELECT l.id::int, l.at, l.user_name AS "userName", l.action, l.record, l.detail, b.name AS "branchName"
    FROM audit_log l LEFT JOIN branches b ON b.id = l.branch_id
    WHERE $1::bigint IS NULL OR l.id < $1 ORDER BY l.id DESC LIMIT 100`, [before])).rows));
});
