import test, { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { makeOrg, makeUser, pool, setup, signIn, teardown } from './helpers.js';
import { config } from '../src/config.js';
import { runAlertEmails } from '../src/alert-emails.js';
import { useMailBinding } from '../src/mail.js';

/* A pretend Cloudflare Email Service. No email leaves this machine. */
let inbox = [], answer = null, service;
before(async () => {
  await setup();
  service = createServer(async (req, res) => {
    let body = ''; for await (const c of req) body += c;
    inbox.push({ path: req.url, auth: req.headers.authorization, ...JSON.parse(body) });
    const [status, code, result] = answer?.(inbox.at(-1)) ?? [200];
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(status === 200 ? { success: true, errors: [], result: { delivered: [], permanent_bounces: [], suppressed_recipients: [], ...result } } : { success: false, errors: [{ code, message: 'secret detail' }], result: null }));
  }).listen(0);
  await new Promise(r => service.once('listening', r));
  Object.assign(config.mail, { from: 'alerts@hotel.example', accountId: 'acc', token: 'tok', apiUrl: `http://127.0.0.1:${service.address().port}` });
});
after(async () => { service.close(); await teardown(); });

let n = 0, org, north, south;
beforeEach(async () => {
  inbox = []; answer = null;
  await pool.query('TRUNCATE alert_settings, emailed_alerts, alert_emails, devices CASCADE');
  org = await makeOrg('MAIL' + ++n, 'chain', ['NORTH', 'SOUTH']); [north, south] = org.branches;
});
const device = (branch, hostname, more = {}) => pool.query(`INSERT INTO devices (org_id, branch_id, uid, source, kind, hostname, reachable, readings, last_reachable_at) VALUES ($1,$2,$3,'agent',$4,$3,$5,$6,now())`,
  [org.id, branch, hostname, more.kind ?? 'server', more.reachable ?? true, more.readings ?? {}]);
const disk = free => ({ disks: [{ name: 'C:', totalBytes: 1000, freeBytes: free }] });
const read = (hostname, readings) => pool.query('UPDATE devices SET readings = $2 WHERE uid = $1', [hostname, readings]);
const save = async (branch, recipients, rules = {}, emailOn = true) => { const r = await org.admin('PUT', '/alert-settings/' + branch, { emailOn, recipients, rules }); assert.equal(r.status, 200, r.body.error); };
const later = minutes => pool.query("UPDATE alert_emails SET created_at = created_at - make_interval(mins => $1), next_try_at = next_try_at - make_interval(mins => $1)", [minutes]);
const run = async () => { inbox = []; await runAlertEmails(); return inbox.map(m => m.to).sort(); };

test('each hotel gets its own high alerts, once', async () => {
  await device(north, 'N-SRV', { readings: disk(20) });
  await device(north, 'N-WARN', { readings: disk(80) });
  await device(south, 'S-PRINTER', { kind: 'printer', reachable: false });
  assert.deepEqual(await run(), [], 'emails are off until a hotel enters addresses');
  await save(north, ['it@north.example', 'gm@north.example']); await save(south, ['it@south.example']);
  assert.deepEqual(await run(), ['gm@north.example', 'it@north.example', 'it@south.example']);
  const mail = inbox.find(m => m.to === 'it@north.example');
  assert.equal(mail.subject, 'High alert at NORTH: N-SRV, C: is almost full: 2% free');
  assert.equal(mail.from, 'alerts@hotel.example'); assert.equal(mail.auth, 'Bearer tok'); assert.equal(mail.path, '/accounts/acc/email/sending/send');
  assert.doesNotMatch(mail.text, /N-WARN|S-PRINTER/);
  await read('N-SRV', disk(10));
  await later(10);
  assert.deepEqual(await run(), [], 'the same problem with another number is not news');
});

test('an alert that comes back soon is not emailed again, one that returns later is', async () => {
  await save(north, ['it@north.example']);
  await device(north, 'SRV', { readings: disk(20) });
  assert.equal((await run()).length, 1);
  await read('SRV', disk(500)); await later(10); assert.equal((await run()).length, 0);
  await read('SRV', disk(20)); assert.equal((await run()).length, 0);
  await read('SRV', disk(500)); await run();
  await pool.query("UPDATE emailed_alerts SET cleared_at = now() - interval '2 hours'"); await run();
  await read('SRV', disk(20)); assert.equal((await run()).length, 1);
});

test('new alerts shortly after an email wait and go out together', async () => {
  await save(north, ['it@north.example']);
  await device(north, 'A', { readings: disk(20) });
  await run();
  await device(north, 'B', { readings: disk(20) }); await device(north, 'C', { reachable: false });
  assert.equal((await run()).length, 0);
  await later(6);
  assert.equal((await run()).length, 1);
  assert.equal(inbox[0].subject, '2 high alerts at NORTH');
  assert.match(inbox[0].text, /B \(server\)/); assert.match(inbox[0].text, /C \(server\): Not reachable/);
});

test('two runs at the same time send one email', async () => {
  await save(north, ['it@north.example']);
  await device(north, 'SRV', { readings: disk(20) });
  await Promise.all([runAlertEmails(), runAlertEmails(), runAlertEmails()]);
  assert.equal(inbox.length, 1);
});

test('a problem of the mail service is tried again, a refused address is not', async () => {
  await save(north, ['ok@north.example', 'bad@north.example']);
  await device(north, 'SRV', { readings: disk(20) });
  answer = m => m.to.startsWith('bad') ? [400, 10205] : [503, 10100];
  assert.equal((await run()).length, 2);
  assert.equal((await run()).length, 0, 'waits before the next try');
  answer = null; await later(3);
  assert.deepEqual(await run(), ['ok@north.example']);
  const { emails } = (await org.admin('GET', '/alert-settings')).body;
  assert.deepEqual(emails.map(e => [e.recipient, e.status]).sort(), [['bad@north.example', 'failed'], ['ok@north.example', 'sent']]);
  assert.doesNotMatch(JSON.stringify(emails), /secret detail|tok/);
  answer = () => [200, 0, { permanent_bounces: ['x'] }];
  await device(north, 'SRV2', { readings: disk(20) }); await later(10); await run();
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM alert_emails WHERE status = 'failed'")).rows[0].n, 3);
  answer = () => [500, 10002]; await device(north, 'SRV3', { readings: disk(20) }); await later(10);
  for (let i = 0; i < 8; i++) { await run(); await later(300); }
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM alert_emails WHERE status = 'waiting'")).rows[0].n, 0, 'gives up in the end');
});

test('someone taken off the list gets nothing that is still waiting', async () => {
  await save(north, ['stays@north.example', 'left@north.example']);
  await device(north, 'SRV', { readings: disk(20) });
  answer = () => [503, 10100]; await run();
  await save(north, ['stays@north.example']);
  answer = null; await later(3);
  assert.deepEqual(await run(), ['stays@north.example']);
});

test('a hotel changes its rules without touching another hotel', async () => {
  await device(north, 'N', { readings: disk(150) }); await device(south, 'S', { readings: disk(150) });
  await save(north, ['it@north.example'], { 'disk-space': { warn: 30, crit: 20 } }); await save(south, ['it@south.example']);
  assert.deepEqual(await run(), ['it@north.example']);
  const levels = async () => Object.fromEntries((await org.admin('GET', '/alerts')).body.map(a => [a.name, a.level]));
  assert.deepEqual(await levels(), { N: 'crit' });
  await save(north, ['it@north.example'], { 'disk-space': { level: 'warn', warn: 30, crit: 20 } }); assert.deepEqual(await levels(), { N: 'warn' });
  await save(north, ['it@north.example'], { 'disk-space': { warn: 30, crit: '' } }); assert.deepEqual(await levels(), { N: 'warn' });
  await save(north, ['it@north.example'], { 'disk-space': { level: 'off' } }); assert.deepEqual(await levels(), {});
  await device(south, 'TILL', { kind: 'pos', reachable: false });
  await save(south, ['it@south.example'], { unreachable: { email: false } });
  assert.deepEqual(await run(), [], 'high, but not emailed');
  assert.deepEqual(await levels(), { TILL: 'crit' });
  await pool.query("UPDATE devices SET unreachable_since = now() - interval '4 minutes' WHERE uid = 'TILL'");
  await save(south, ['it@south.example'], { unreachable: { wait: 5 } }); assert.deepEqual(await levels(), {});
  await save(south, ['it@south.example'], { unreachable: { wait: 3 } }); assert.deepEqual(await levels(), { TILL: 'crit' });
  assert.deepEqual((await org.admin('GET', '/devices')).body.find(d => d.hostname === 'N').alerts, []);
});

test('settings are checked, logged and kept apart', async () => {
  const put = (who, body, branch = north) => who('PUT', '/alert-settings/' + branch, body).then(r => r.status);
  for (const bad of [{ emailOn: true, recipients: [], rules: {} }, { recipients: ['nobody'], rules: {} }, { recipients: ['a@b.example\nBcc: c@d.example'], rules: {} }, { recipients: 'a@b.example', rules: {} },
    { recipients: Array.from({ length: 11 }, (_, i) => `a${i}@b.example`), rules: {} }, { recipients: [], rules: { 'disk-space': { warn: 5, crit: 10 } } },
    { recipients: [], rules: { memory: { warn: '', crit: '' } } }, { recipients: [], rules: { memory: { level: 'loud' } } }, { recipients: [] }]) assert.equal(await put(org.admin, bad), 400, JSON.stringify(bad));
  await save(north, ['It@North.example', 'it@north.example'], { memory: { warn: 80 }, 'disk-space': { warn: 10, crit: 5 } });
  const { rows: [s] } = await pool.query('SELECT recipients, rules FROM alert_settings');
  assert.deepEqual(s, { recipients: ['it@north.example'], rules: { memory: { warn: 80 } } }, 'only what differs is stored');
  assert.ok((await org.admin('GET', '/audit')).body.some(l => l.action === 'Alert settings changed' && l.detail.changes['Alert emails'][1] === 'on'));
  await makeUser(org.id, 'south', 'manager', [south]); await makeUser(org.id, 'tech', 'technician');
  const manager = await signIn(org.code, 'south'), other = await makeOrg('OTHER' + n, 'standalone', ['ONLY']);
  assert.deepEqual((await manager('GET', '/alert-settings')).body.branches.map(b => b.branchName), ['SOUTH']);
  assert.equal(await put(manager, { recipients: [], rules: {} }), 403);
  assert.equal(await put(other.admin, { recipients: [], rules: {} }), 403);
  assert.equal((await other.admin('POST', `/alert-settings/${north}/test`, {})).status, 403);
  assert.equal((await (await signIn(org.code, 'tech'))('GET', '/alert-settings')).status, 403);
  assert.doesNotMatch(JSON.stringify((await other.admin('GET', '/alert-settings')).body), /north/i);
});

test('a test email goes to the addresses of the hotel', async () => {
  assert.equal((await org.admin('POST', `/alert-settings/${north}/test`, {})).status, 400);
  await save(north, ['it@north.example']);
  inbox = [];
  assert.deepEqual((await org.admin('POST', `/alert-settings/${north}/test`, {})).body, [{ recipient: 'it@north.example', status: 'sent', error: null }]);
  assert.match(inbox[0].subject, /^Test: alert emails for NORTH/);
  assert.equal((await org.admin('POST', `/alert-settings/${north}/test`, {})).status, 400);
});

test('without a mail service nothing is lost, and the test copy sends nothing', async () => {
  await save(north, ['it@north.example']);
  await device(north, 'EVIL\r\nBcc: x@y.example', { readings: disk(20) });
  const from = config.mail.from;
  try {
    config.mail.from = '';
    assert.equal((await run()).length, 0);
    assert.equal((await pool.query('SELECT 1 FROM emailed_alerts')).rowCount, 0);
  } finally { config.mail.from = from; }
  assert.equal((await run()).length, 1);
  assert.doesNotMatch(inbox[0].subject, /[\r\n]/);
  await device(north, 'B', { readings: disk(20) }); await later(10);
  try {
    Object.assign(config.mail, { from: '', sample: true });
    assert.equal((await run()).length, 0);
    assert.equal((await org.admin('GET', '/alert-settings')).body.emails[0].status, 'sample');
  } finally { Object.assign(config.mail, { from, sample: false }); }
});

test('on Cloudflare the binding is used and needs no token', async () => {
  const sent = [];
  useMailBinding({ send: async m => { if (m.to.startsWith('no')) throw Object.assign(new Error('x'), { code: 'E_RECIPIENT_PLAN_RESTRICTED' }); sent.push(m); return { messageId: '1' }; } });
  try {
    await save(north, ['it@north.example', 'no@north.example']);
    await device(north, 'SRV', { readings: disk(20) });
    assert.equal((await run()).length, 0);
    assert.deepEqual(sent.map(m => [m.to, m.from]), [['it@north.example', 'alerts@hotel.example']]);
    assert.equal((await pool.query("SELECT error FROM alert_emails WHERE status = 'failed'")).rowCount, 1);
  } finally { useMailBinding(undefined); }
});
