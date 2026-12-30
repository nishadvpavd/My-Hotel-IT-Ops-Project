import { Router } from 'express';
import { pool } from '../db.js';
import { checkPassword, hashPassword } from '../secrets.js';
import { startSession, endSession, requireUser } from '../auth.js';
import { AppError, bad, clean } from '../validate.js';

export const session = Router();

const WINDOW = 15 * 60_000, PER_ADDRESS = 30, PER_ACCOUNT = 8;
const failures = new Map();                                           // client address -> times of failed sign-ins
const recent = ip => (failures.get(ip) || []).filter(t => t > Date.now() - WINDOW);
setInterval(() => { for (const ip of failures.keys()) if (!recent(ip).length) failures.delete(ip); }, WINDOW).unref();

const unknownUser = hashPassword('no such user');                     // so an unknown name takes as long as a wrong password

session.post('/login', async (req, res) => {
  const orgCode = clean(req.body.organisation), username = clean(req.body.username);
  const password = typeof req.body.password === 'string' ? req.body.password : '';
  if (!username || !password || password.length > 200) throw bad('Enter your user ID and password.');
  const past = recent(req.ip);
  if (past.length >= PER_ADDRESS) throw new AppError(429, 'Too many failed sign-ins. Try again in 15 minutes.');

  const { rows: [u] } = await pool.query(`
    SELECT u.id, u.password_hash, u.active AND (u.org_id IS NULL OR o.active) AS usable, coalesce(u.locked_until > now(), false) AS locked
    FROM users u LEFT JOIN organisations o ON o.id = u.org_id
    WHERE lower(u.username) = lower($2) AND CASE WHEN $1 = '' THEN u.org_id IS NULL ELSE o.code = upper($1) END`, [orgCode, username]);
  const right = await checkPassword(password, u ? u.password_hash : await unknownUser);
  if (!u || !right || !u.usable || u.locked) {
    failures.set(req.ip, [...past, Date.now()]);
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
  if (next.length < 12 || next.length > 200) throw bad('Use at least 12 characters for the new password.');
  if (next.toLowerCase().includes(req.user.username.toLowerCase())) throw bad('The new password must not contain your user ID.');
  if (next === current) throw bad('The new password must be different from the current one.');
  const { rows: [u] } = await pool.query('SELECT password_hash FROM users WHERE id = $1', [req.user.id]);
  if (!await checkPassword(current, u.password_hash)) throw bad('Your current password is not right.');
  await pool.query('UPDATE users SET password_hash = $2, must_change_password = false WHERE id = $1', [req.user.id, await hashPassword(next)]);
  await pool.query('DELETE FROM sessions WHERE user_id = $1 AND token_hash <> $2', [req.user.id, req.sessionHash]);
  res.json({ ok: true });
});
