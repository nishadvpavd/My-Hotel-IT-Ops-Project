import { pool, asTenant } from './db.js';
import { config } from './config.js';
import { currentAlerts } from './current-alerts.js';
import { mailState, sendMail } from './mail.js';

/*
 * Runs every minute. First it finds high alerts that nobody was told about yet and writes the emails to the database,
 * then it sends what is waiting. Because of that, an email is not lost when the mail service or this server stops for a while.
 */
const SAME_PROBLEM = '60 minutes';                                    // an alert that comes back within this time is not emailed again
const PAUSE = '5 minutes';                                            // at most one alert email per branch in this time. What is new meanwhile goes into the next one
const RETRY = [2, 5, 15, 60, 240];                                    // minutes between tries
const LISTED = 25;

const oneLine = (s, max) => { const t = String(s).replace(/\s+/g, ' ').trim(); return t.length > max ? t.slice(0, max - 1) + '…' : t; };
function ago(date) {
  const min = Math.max(0, Math.round((Date.now() - date) / 60_000));
  return min < 2 ? 'just now' : min < 120 ? `${min} minutes ago` : min < 2880 ? `${Math.round(min / 60)} hours ago` : `${Math.round(min / 1440)} days ago`;
}

/** One email about all new high alerts of a branch. */
export function alertEmail(orgName, branchName, alerts) {
  const place = orgName === branchName ? branchName : `${branchName}, ${orgName}`;
  const [first] = alerts;
  const lines = alerts.slice(0, LISTED).map(a => `- ${oneLine(a.name, 100)}${a.kind ? ` (${a.kind})` : ''}: ${oneLine(a.text, 200)}${a.lastReportAt ? `\n  Last report: ${ago(a.lastReportAt)}` : ''}`);
  if (alerts.length > LISTED) lines.push(`- and ${alerts.length - LISTED} more`);
  return {
    subject: oneLine(alerts.length === 1 ? `High alert at ${branchName}: ${first.name}, ${first.text}` : `${alerts.length} high alerts at ${branchName}`, 180),
    body: [`${alerts.length === 1 ? 'A new high alert' : `${alerts.length} new high alerts`} at ${place}:`, lines.join('\n'),
      `Open the IT Operations Console to see what is wrong now${config.mail.consoleUrl ? `: ${config.mail.consoleUrl}` : '.'}`,
      'You get this email because your address is on the alert list of this hotel. To change that, ask a manager to open Alert settings in the console.'].join('\n\n') + '\n'
  };
}
export const testEmail = (orgName, branchName) => ({
  subject: oneLine(`Test: alert emails for ${branchName}`, 180),
  body: `This is a test from the IT Operations Console of ${orgName}.\n\nHigh alerts of ${branchName} will come to this address.\n`
});

export const queueEmail = (db, orgId, branchId, kind, recipients, { subject, body }) => db.query(`
  INSERT INTO alert_emails (org_id, branch_id, kind, recipient, subject, body) SELECT $1, $2, $3, unnest($4::text[]), $5, $6`, [orgId, branchId, kind, recipients, subject, body]);

/** Compares the alerts of now with those already emailed, for the given branches of one organisation. */
async function findNew(org) {
  await asTenant({ orgId: org.id, branchIds: org.branches.map(b => b.id) }, async db => {
    await db.query("SELECT pg_advisory_xact_lock(hashtextextended('alert emails ' || $1, 0))", [org.id]);     // two runs at the same time
    const id = a => `${a.branchId} ${a.id} ${a.key}`;
    const now = new Map((await currentAlerts(db)).filter(a => a.email).map(a => [id(a), a]));
    await db.query('DELETE FROM emailed_alerts WHERE cleared_at < now() - $1::interval', [SAME_PROBLEM]);
    const told = new Map((await db.query('SELECT branch_id AS "branchId", subject_id AS id, key, cleared_at FROM emailed_alerts')).rows.map(t => [id(t), t]));
    for (const [k, t] of told) {
      if (now.has(k) === !t.cleared_at) continue;
      await db.query('UPDATE emailed_alerts SET cleared_at = CASE WHEN $4 THEN NULL ELSE now() END WHERE branch_id = $1 AND subject_id = $2 AND key = $3', [t.branchId, t.id, t.key, now.has(k)]);
    }
    const waiting = new Set((await db.query("SELECT DISTINCT branch_id FROM alert_emails WHERE kind = 'alert' AND created_at > now() - $1::interval", [PAUSE])).rows.map(r => r.branch_id));
    for (const branch of org.branches) {
      const fresh = [...now].filter(([k, a]) => a.branchId === branch.id && !told.has(k)).map(([, a]) => a);
      if (!fresh.length || waiting.has(branch.id)) continue;
      await db.query('INSERT INTO emailed_alerts (org_id, branch_id, subject_id, key) SELECT $1, $2, x.id, x.key FROM jsonb_to_recordset($3) AS x(id uuid, key text)',
        [org.id, branch.id, JSON.stringify(fresh.map(({ id, key }) => ({ id, key })))]);
      await queueEmail(db, org.id, branch.id, 'alert', branch.recipients, alertEmail(org.name, branch.name, fresh));
    }
  });
}

/** Sends waiting emails, one at a time. The next try is set before sending, so a crash in between delays an email but does not lose it. */
export async function sendWaiting({ branchId = null, seconds = 45 } = {}) {
  const state = mailState(), until = Date.now() + seconds * 1000;
  if (state === 'off') return;
  while (Date.now() < until) {
    const { rows: [m] } = await pool.query(`UPDATE alert_emails SET attempts = attempts + 1, next_try_at = now() + make_interval(mins => ($1::int[])[least(attempts + 1, $2)])
      WHERE id = (SELECT id FROM alert_emails WHERE status = 'waiting' AND next_try_at <= now() AND ($3::uuid IS NULL OR branch_id = $3) ORDER BY next_try_at, id LIMIT 1 FOR UPDATE SKIP LOCKED)
      RETURNING id, recipient, subject, body, attempts`, [RETRY, RETRY.length, branchId]);
    if (!m) return;
    let status = state === 'sample' ? 'sample' : 'sent', error = null;
    if (state === 'ready') {
      try { await sendMail({ to: m.recipient, subject: m.subject, text: m.body }); }
      catch (e) {
        status = e.permanent || m.attempts > RETRY.length ? 'failed' : 'waiting';
        error = e.message;
      }
    }
    await pool.query("UPDATE alert_emails SET status = $2, error = $3, sent_at = CASE WHEN $2 = 'sent' THEN now() END WHERE id = $1", [m.id, status, error]);
  }
}

export async function runAlertEmails() {
  // Nothing is marked as told while no email can go out, so what is wrong then is emailed once the service is set up.
  if (mailState() === 'off') return;
  const { rows: orgs } = await pool.query(`
    SELECT o.id, o.name, json_agg(json_build_object('id', b.id, 'name', b.name, 'recipients', s.recipients)) AS branches
    FROM alert_settings s JOIN branches b ON b.id = s.branch_id JOIN organisations o ON o.id = b.org_id
    WHERE s.email_on AND cardinality(s.recipients) > 0 AND b.active AND o.active GROUP BY o.id`);
  for (const org of orgs) {
    try { await findNew(org); } catch (e) { console.error('Alerts could not be checked for one organisation:', e); }   // the others still get theirs
  }
  await pool.query("UPDATE alert_emails SET status = 'failed', error = 'It was too old to send.' WHERE status = 'waiting' AND created_at < now() - interval '1 day'");
  await sendWaiting();
  await pool.query("DELETE FROM alert_emails WHERE created_at < now() - interval '90 days'");
}

/** For servers that keep running. Cloudflare calls runAlertEmails itself, see worker.js. */
export function startAlertEmails(every = 60_000) {
  let timer, stopped = false;
  const next = () => { if (!stopped) timer = setTimeout(run, every); };
  const run = () => runAlertEmails().catch(e => console.error('Alert emails:', e.message)).finally(next);
  next();
  return () => { stopped = true; clearTimeout(timer); };
}
