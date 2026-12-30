import { Router } from 'express';
import { transaction } from '../db.js';
import { platformAdmins } from '../auth.js';
import { hashPassword, temporaryPassword } from '../secrets.js';
import * as v from '../validate.js';

/** The platform administrator sets up organisations and their first administrator. No hotel records are served here. */
export const platform = Router();
platform.use(platformAdmins);

platform.get('/organisations', async (req, res) => {
  const { rows } = await transaction(db => db.query(`
    SELECT o.id, o.code, o.name, o.kind, o.active, o.created_at AS "createdAt",
      (SELECT count(*)::int FROM branches b WHERE b.org_id = o.id AND b.active) AS branches,
      (SELECT count(*)::int FROM users u WHERE u.org_id = o.id AND u.active) AS users,
      (SELECT coalesce(json_agg(json_build_object('id', u.id, 'username', u.username, 'displayName', u.display_name) ORDER BY u.username), '[]')
         FROM users u WHERE u.org_id = o.id AND u.role = 'org_admin' AND u.active) AS admins
    FROM organisations o ORDER BY o.name`));
  res.json(rows);
});

platform.post('/organisations', async (req, res) => {
  const b = req.body;
  const kind = v.oneOf(b.kind, ['chain', 'standalone'], 'Type');
  const name = v.text(b.name, 'Organisation name', { required: true });
  const code = v.text(b.code, 'Organisation ID', { required: true }).toUpperCase();
  if (!/^[A-Z0-9][A-Z0-9-]{1,29}$/.test(code)) throw v.bad('The organisation ID can use letters, numbers and dashes, 2 to 30 characters.');
  const branchName = v.text(b.branchName, 'First branch name') || name;
  const username = readUsername(b.adminUsername);
  const displayName = v.text(b.adminName, 'Administrator name', { required: true });
  const password = temporaryPassword(), hash = await hashPassword(password);
  const id = await transaction(async db => {
    const { rows: [o] } = await db.query('INSERT INTO organisations (code, name, kind) VALUES ($1,$2,$3) RETURNING id', [code, name, kind]);
    await db.query("INSERT INTO branches (org_id, code, name) VALUES ($1, 'MAIN', $2)", [o.id, branchName]);
    await db.query(`INSERT INTO users (org_id, username, display_name, password_hash, role, all_branches)
      VALUES ($1,$2,$3,$4,'org_admin',true)`, [o.id, username, displayName, hash]);
    await note(db, o.id, 'Organisation created', name);
    return o.id;
  });
  res.status(201).json({ id, code, username, temporaryPassword: password });
});

platform.patch('/organisations/:id', async (req, res) => {
  const id = v.uuid(req.params.id), b = req.body;
  await transaction(async db => {
    const { rows: [o] } = await db.query('SELECT * FROM organisations WHERE id = $1 FOR UPDATE', [id]);
    if (!o) throw v.notFound('The organisation');
    const name = b.name === undefined ? o.name : v.text(b.name, 'Organisation name', { required: true });
    const kind = b.kind === undefined ? o.kind : v.oneOf(b.kind, ['chain', 'standalone'], 'Type');
    const active = b.active === undefined ? o.active : b.active === true;
    if (kind === 'standalone' && o.kind === 'chain') {
      const { rows: [c] } = await db.query('SELECT count(*)::int AS n FROM branches WHERE org_id = $1', [id]);
      if (c.n > 1) throw v.bad('This chain has more than one branch, so it cannot become a standalone hotel.');
    }
    await db.query('UPDATE organisations SET name = $2, kind = $3, active = $4 WHERE id = $1', [id, name, kind, active]);
    await note(db, id, 'Organisation changed', name, { kind, active });
  });
  res.json({ ok: true });
});

platform.post('/organisations/:id/admins/:userId/reset-password', async (req, res) => {
  const password = temporaryPassword(), hash = await hashPassword(password);
  await transaction(async db => {
    const { rows: [u] } = await db.query(`UPDATE users SET password_hash = $3, must_change_password = true, failed_logins = 0, locked_until = NULL
      WHERE id = $1 AND org_id = $2 AND role = 'org_admin' RETURNING id, username`, [v.uuid(req.params.userId), v.uuid(req.params.id), hash]);
    if (!u) throw v.notFound('The administrator');
    await db.query('DELETE FROM sessions WHERE user_id = $1', [u.id]);
    await note(db, req.params.id, 'Password reset by platform administrator', u.username);
  });
  res.json({ temporaryPassword: password });
});

const note = (db, orgId, action, record, detail = {}) =>
  db.query("INSERT INTO audit_log (org_id, user_name, action, record, detail) VALUES ($1, 'Platform administrator', $2, $3, $4)", [orgId, action, record, detail]);

export function readUsername(x) {
  const s = v.text(x, 'User ID', { required: true, max: 100 });
  if (!/^[A-Za-z0-9._@+-]{3,}$/.test(s)) throw v.bad('The user ID needs at least 3 letters or numbers, without spaces.');
  return s;
}
