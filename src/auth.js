import { pool, asTenant } from './db.js';
import { config } from './config.js';
import { hashToken, newToken } from './secrets.js';
import { AppError, denied, bad, uuid } from './validate.js';

const COOKIE = config.secureCookies ? '__Host-itops' : 'itops';
const cookieOptions = { httpOnly: true, sameSite: 'strict', secure: config.secureCookies, path: '/' };

export async function startSession(res, userId) {
  const token = newToken();
  await pool.query('DELETE FROM sessions WHERE expires_at < now()');
  await pool.query("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1, $2, now() + make_interval(hours => $3))",
    [hashToken(token), userId, config.sessionHours]);
  res.cookie(COOKIE, token, { ...cookieOptions, maxAge: config.sessionHours * 3600_000 });
}
export async function endSession(req, res) {
  await pool.query('DELETE FROM sessions WHERE token_hash = $1', [req.sessionHash]);
  res.clearCookie(COOKIE, cookieOptions);
}

function readCookie(req) {
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (part.slice(0, i).trim() === COOKIE) return part.slice(i + 1).trim();
  }
  return '';
}

/** Finds the signed-in user. The user and organisation are checked on every request, so switching one off acts at once. */
export async function requireUser(req, res, next) {
  const token = readCookie(req);
  if (!token) throw new AppError(401, 'Please sign in.');
  const hash = hashToken(token);
  const { rows: [u] } = await pool.query(`
    SELECT u.id, u.org_id, u.username, u.display_name, u.role, u.all_branches, u.must_change_password,
           o.name AS org_name, o.code AS org_code, o.kind AS org_kind,
           coalesce((SELECT array_agg(ub.branch_id) FROM user_branches ub WHERE ub.user_id = u.id), '{}') AS branch_ids
    FROM sessions s JOIN users u ON u.id = s.user_id LEFT JOIN organisations o ON o.id = u.org_id
    WHERE s.token_hash = $1 AND s.expires_at > now() AND u.active AND (u.org_id IS NULL OR o.active)`, [hash]);
  if (!u) throw new AppError(401, 'Your session has ended. Please sign in again.');
  req.user = u;
  req.sessionHash = hash;
  next();
}

export function requirePasswordChanged(req, res, next) {
  if (req.user.must_change_password) throw new AppError(403, 'Choose your own password first.', { code: 'change_password' });
  next();
}

export const allow = (...roles) => (req, res, next) => { if (!roles.includes(req.user.role)) throw denied(); next(); };
export const readers = allow('org_admin', 'manager', 'technician', 'viewer');
export const editors = allow('org_admin', 'manager', 'technician');
export const managers = allow('org_admin', 'manager');
export const orgAdmins = allow('org_admin');
export const platformAdmins = allow('platform_admin');

/** Database access for the signed-in hotel user, limited to their organisation and branches. */
export const tenant = (req, fn) =>
  asTenant({ orgId: req.user.org_id, branchIds: req.user.all_branches ? '*' : req.user.branch_ids }, fn);

/** Checks that a branch exists, is active and is one this user may work in. */
export async function openBranch(db, id) {
  const { rows: [b] } = await db.query('SELECT id, name, active FROM branches WHERE id = $1', [uuid(id, 'Branch')]);
  if (!b) throw denied();
  if (!b.active) throw bad('This branch is switched off.');
  return b;
}

export const audit = (db, req, action, record, { branchId = null, ...detail } = {}) =>
  db.query('INSERT INTO audit_log (org_id, branch_id, user_id, user_name, action, record, detail) VALUES ($1,$2,$3,$4,$5,$6,$7)',
    [req.user.org_id, branchId, req.user.id, req.user.display_name, action, record, detail]);
