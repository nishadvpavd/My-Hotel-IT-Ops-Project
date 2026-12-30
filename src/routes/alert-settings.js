import { Router } from 'express';
import { tenant, managers, audit, openBranch } from '../auth.js';
import { LEVELS, RULES, hotelRules } from '../alerts.js';
import { queueEmail, sendWaiting, testEmail } from '../alert-emails.js';
import { mailState } from '../mail.js';
import * as v from '../validate.js';

/** What counts as an alert in each hotel, and who is emailed about the high ones. */
export const alertSettings = Router();
const MOST = 10;

alertSettings.get('/alert-settings', managers, async (req, res) => {
  const [branches, emails] = await tenant(req, async db => [
    (await db.query(`SELECT b.id AS "branchId", b.name AS "branchName", coalesce(s.email_on, false) AS "emailOn", coalesce(s.recipients, '{}') AS recipients, coalesce(s.rules, '{}') AS changed
      FROM branches b LEFT JOIN alert_settings s ON s.branch_id = b.id WHERE b.active ORDER BY b.name`)).rows,
    (await db.query(`SELECT e.id::int, e.branch_id AS "branchId", b.name AS "branchName", e.kind, e.recipient, e.subject, e.status, e.error, e.created_at AS "createdAt"
      FROM alert_emails e JOIN branches b ON b.id = e.branch_id WHERE b.active ORDER BY e.id DESC LIMIT 50`)).rows]);
  res.json({ service: mailState(), catalogue: RULES, emails,
    branches: branches.map(({ changed, ...b }) => ({ ...b, rules: hotelRules(changed), changed: Object.keys(changed).filter(id => RULES[id]).length })) });
});

const ADDRESS = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z][a-z0-9-]+$/i;
function readRecipients(raw) {
  if (!Array.isArray(raw)) throw v.bad('The email addresses must be a list.');
  const list = new Map();
  for (const x of raw) {
    const address = v.text(x, 'Email address', { max: 254 });
    if (!address) continue;
    if (!ADDRESS.test(address)) throw v.bad(`"${address}" is not a valid email address.`);
    list.set(address.toLowerCase(), address);
  }
  if (list.size > MOST) throw v.bad(`Use ${MOST} email addresses at most for one hotel. A group address counts as one.`);
  return [...list.values()];
}

/** Keeps only what differs from the standard rules, so a better standard later reaches the hotels that did not change it. */
function readRules(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw v.bad('The rules must be an object.');
  const standard = hotelRules(), changed = {};
  for (const [id, { label, limits, wait }] of Object.entries(RULES)) {
    const r = raw[id];
    if (r === undefined) continue;
    if (!r || typeof r !== 'object') throw v.bad(`${label}: the rule is not valid.`);
    const chosen = { level: v.oneOf(r.level ?? 'standard', LEVELS, `${label}: level`), email: r.email !== false };
    if (wait !== undefined) chosen.wait = r.wait === undefined ? wait : v.number(r.wait, `${label}: minutes to wait`, { max: 1440 }) ?? 0;
    if (limits) {
      // An empty limit means never. One that is left out stays standard.
      for (const at of ['warn', 'crit']) chosen[at] = r[at] === undefined ? limits[at] : v.number(r[at], `${label}: limit`, { max: 1000 });
      if (chosen.warn === null && chosen.crit === null) throw v.bad(`${label}: enter a limit, or choose Off.`);
      if (chosen.warn !== null && chosen.crit !== null && (limits.bad === 'below' ? chosen.crit > chosen.warn : chosen.crit < chosen.warn))
        throw v.bad(`${label}: the high limit must be ${limits.bad === 'below' ? 'lower' : 'higher'} than the warning limit, or the same.`);
    }
    const different = Object.fromEntries(Object.entries(chosen).filter(([k, x]) => x !== standard[id][k]));
    if (Object.keys(different).length) changed[id] = different;
  }
  return changed;
}

const NAMES = { standard: 'standard', crit: 'always high', warn: 'always warning', off: 'off' };
function describe(id, rules) {
  const { level, email, warn, crit, wait } = rules[id];
  return [NAMES[level], warn != null && `warning at ${warn}`, crit != null && `high at ${crit}`, wait > 0 && `after ${wait} minutes`, email ? 'emailed' : 'not emailed'].filter(Boolean).join(', ');
}

alertSettings.put('/alert-settings/:branchId', managers, async (req, res) => {
  const emailOn = req.body.emailOn === true, recipients = readRecipients(req.body.recipients), changed = readRules(req.body.rules);
  if (emailOn && !recipients.length) throw v.bad('Enter at least one email address, or switch the emails off.');
  await tenant(req, async db => {
    const branch = await openBranch(db, req.params.branchId);
    await db.query('INSERT INTO alert_settings (org_id, branch_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [req.user.org_id, branch.id]);
    const { rows: [old] } = await db.query('SELECT * FROM alert_settings WHERE branch_id = $1 FOR UPDATE', [branch.id]);
    await db.query('UPDATE alert_settings SET email_on = $2, recipients = $3, rules = $4, updated_at = now() WHERE branch_id = $1', [branch.id, emailOn, recipients, changed]);
    // After switching on, the first email lists everything that is wrong at that moment.
    if (!emailOn) await db.query('DELETE FROM emailed_alerts WHERE branch_id = $1', [branch.id]);
    // Someone who was taken off the list gets nothing that is still waiting.
    await db.query("DELETE FROM alert_emails WHERE branch_id = $1 AND status = 'waiting' AND NOT ($2 AND recipient = ANY($3))", [branch.id, emailOn, recipients]);
    const before = hotelRules(old.rules), after = hotelRules(changed), changes = {};
    const note = (name, from, to) => { if (from !== to) changes[name] = [from, to]; };
    note('Alert emails', old.email_on ? 'on' : 'off', emailOn ? 'on' : 'off');
    note('Email addresses', old.recipients.join(', '), recipients.join(', '));
    for (const id of Object.keys(RULES)) note(RULES[id].label, describe(id, before), describe(id, after));
    if (Object.keys(changes).length) await audit(db, req, 'Alert settings changed', branch.name, { branchId: branch.id, changes });
  });
  res.json({ ok: true });
});

alertSettings.post('/alert-settings/:branchId/test', managers, async (req, res) => {
  if (mailState() === 'off') throw v.bad('The email service is not set up yet, so no email can be sent.');
  const branchId = v.uuid(req.params.branchId, 'Branch');
  const ids = await tenant(req, async db => {
    const branch = await openBranch(db, branchId);
    const { rows: [s] } = await db.query('SELECT recipients FROM alert_settings WHERE branch_id = $1 FOR UPDATE', [branchId]);
    if (!s?.recipients.length) throw v.bad('Save at least one email address for this hotel first.');
    if ((await db.query("SELECT 1 FROM alert_emails WHERE branch_id = $1 AND kind = 'test' AND created_at > now() - interval '2 minutes'", [branchId])).rowCount)
      throw v.bad('A test was sent a moment ago. Wait two minutes before the next one.');
    await queueEmail(db, req.user.org_id, branchId, 'test', s.recipients, testEmail(req.user.org_name, branch.name));
    await audit(db, req, 'Test alert email sent', branch.name, { branchId });
    return (await db.query("SELECT id FROM alert_emails WHERE branch_id = $1 AND kind = 'test' ORDER BY id DESC LIMIT $2", [branchId, s.recipients.length])).rows.map(r => r.id);
  });
  await sendWaiting({ branchId, seconds: 20 });
  res.json(await tenant(req, async db => (await db.query('SELECT recipient, status, error FROM alert_emails WHERE id = ANY($1) ORDER BY id', [ids])).rows));
});
