import { Router } from 'express';
import { pool, transaction } from '../db.js';
import { config } from '../config.js';
import { checkPassword, hashPassword, sameSecret } from '../secrets.js';
import { startSession, endSession, requireUser } from '../auth.js';
import { readUsername } from './platform.js';
import { AppError, bad, clean, text } from '../validate.js';

export const session = Router();

const PER_ADDRESS = 30, PER_ACCOUNT = 8;
const address = req => (config.clientAddressHeader && req.headers[config.clientAddressHeader]) || req.ip || '';
async function checkAddress(req) {
  const { rows: [f] } = await pool.query("SELECT count(*)::int AS n FROM sign_in_failures WHERE address = $1 AND at > now() - interval '15 minutes'", [address(req)]);
  if (f.n >= PER_ADDRESS) throw new AppError(429, 'Too many failed sign-ins. Try again in 15 minutes.');
}
async function countFailure(req) {
  await pool.query("DELETE FROM sign_in_failures WHERE at < now() - interval '15 minutes'");
  await pool.query('INSERT INTO sign_in_failures (address) VALUES ($1)', [address(req)]);
}

let unknownUser;                                                      // checked for unknown names, so they take as long as a wrong password

/* ---------- first use: the platform administrator ---------- */
const setupNeeded = async db => config.setupCode.length >= 12
  && !(await db.query("SELECT 1 FROM users WHERE role = 'platform_admin' AND created_at <= now()")).rowCount;
session.get('/setup', async (req, res) => { res.json({ needed: await setupNeeded(pool) }); });
session.post('/setup', async (req, res) => {
  await checkAddress(req);
  const username = readUsername(req.body.username), name = text(req.body.displayName, 'Name', { required: true });
  checkNewPassword(req.body.next, username);
  if (!sameSecret(clean(req.body.code), config.setupCode)) { await countFailure(req); throw bad('The setup code is not right, or setup is already done.'); }
  const hash = await hashPassword(req.body.next);
  const id = await transaction(async db => {
    await db.query('SELECT pg_advisory_xact_lock(727002)');
    if (!await setupNeeded(db)) throw bad('The setup code is not right, or setup is already done.');
    return (await db.query(`INSERT INTO users (username, display_name, password_hash, role, must_change_password)
      VALUES ($1, $2, $3, 'platform_admin', false) RETURNING id`, [username, name, hash])).rows[0].id;
  });
  await startSession(res, id);
  res.status(201).json({ ok: true });
});

function checkNewPassword(next, username) {
  if (typeof next !== 'string' || next.length < 12 || next.length > 200) throw bad('Use at least 12 characters for the new password.');
  if (next.toLowerCase().includes(username.toLowerCase())) throw bad('The new password must not contain your user ID.');
}

session.post('/login', async (req, res) => {
  const orgCode = clean(req.body.organisation), username = clean(req.body.username);
  const password = typeof req.body.password === 'string' ? req.body.password : '';
  if (!username || !password || password.length > 200) throw bad('Enter your user ID and password.');
  await checkAddress(req);

  const { rows: [u] } = await pool.query(`
    SELECT u.id, u.password_hash, u.active AND (u.org_id IS NULL OR o.active) AS usable, coalesce(u.locked_until > now(), false) AS locked
    FROM users u LEFT JOIN organisations o ON o.id = u.org_id
    WHERE lower(u.username) = lower($2) AND CASE WHEN $1 = '' THEN u.org_id IS NULL ELSE o.code = upper($1) END`, [orgCode, username]);
  const right = await checkPassword(password, u ? u.password_hash : (unknownUser ??= await hashPassword('no such user')));
  if (!u || !right || !u.usable || u.locked) {
    await countFailure(req);
    if (u && !right && !u.locked) {
      await pool.query(`UPDATE users SET
          failed_logins = CASE WHEN failed_logins + 1 >= $2 THEN 0 ELSE failed_logins + 1 END,
          locked_until = CASE WHEN failed_logins + 1 >= $2 THEN now() + interval '15 minutes' ELSE locked_until END
        WHERE id = $1`, [u.id, PER_ACCOUNT]);
    }
    throw new AppError(401, 'The organisation ID, user ID or password is not right, or the account is locked for a few minutes.');
  }
  await pool.query('UPDATE users SET failed_logins = 0, locked_until = NULL, last_login_at = now() WHERE id = $1', [u.id]);
  await startSession(res, u.id);
  res.json({ ok: true });
});

session.post('/logout', requireUser, async (req, res) => {
  await endSession(req, res);
  res.json({ ok: true });
});

session.post('/password', requireUser, async (req, res) => {
  const { current, next } = req.body;
  if (typeof current !== 'string' || typeof next !== 'string' || current.length > 200) throw bad('Enter your current and new password.');
  checkNewPassword(next, req.user.username);
  if (next === current) throw bad('The new password must be different from the current one.');
  const { rows: [u] } = await transaction(db => db.query('SELECT password_hash FROM users WHERE id = $1', [req.user.id]));  // in a transaction, so never from a cache
  if (!await checkPassword(current, u.password_hash)) throw bad('Your current password is not right.');
  await pool.query('UPDATE users SET password_hash = $2, must_change_password = false WHERE id = $1', [req.user.id, await hashPassword(next)]);
  await pool.query('DELETE FROM sessions WHERE user_id = $1 AND token_hash <> $2', [req.user.id, req.sessionHash]);
  res.json({ ok: true });
});
