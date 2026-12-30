// The test copy: the real application with its own small database (PGlite) in the data folder and made-up hotels. For one person on one PC.
import { spawn } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import https from 'node:https';
import { createServer } from 'node:net';
import { networkInterfaces } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';

const check = process.argv.includes('--check');                        // for the automatic test: start, answer once, stop
const network = process.argv.includes('--network');                    // also take reports from agents on the local network
const AGENT_PORT = 8081;                                              // fixed, because agents are set up with it
const folder = process.env.DEMO_DATA || fileURLToPath(new URL('../../../data', import.meta.url));
const freePort = wanted => new Promise((done, failed) => {
  const s = createServer().once('error', e => wanted ? done(freePort(0)) : failed(e));
  s.listen(wanted, '127.0.0.1', () => { const { port } = s.address(); s.close(() => done(port)); });
});

console.log('Starting the test copy. The first start can take a minute.');
const database = await PGlite.create(folder);
const databasePort = await freePort(0);
const socket = new PGLiteSocketServer({ db: database, host: '127.0.0.1', port: databasePort });
await socket.start();
Object.assign(process.env, { DATABASE_URL: `postgres://postgres:postgres@127.0.0.1:${databasePort}/postgres`, DATABASE_CONNECTIONS: '1', INSECURE_COOKIES: '1' });

// Real emails only if someone fills in email.txt. Otherwise the console lists what it would have sent.
const mailFile = process.env.DEMO_MAIL_SETTINGS || fileURLToPath(new URL('../../../email.txt', import.meta.url));
if (existsSync(mailFile)) process.loadEnvFile(mailFile);
const { config } = await import('../config.js');
config.mail.sample = true;

const { startServer } = await import('../server.js');
const { fillDemo, keepDemoDevicesOnline, DEMO_PASSWORD } = await import('../demo-data.js');
const port = await freePort(8080);
const server = await startServer({ port, host: '127.0.0.1' });
await fillDemo();
await keepDemoDevicesOnline();
setInterval(() => keepDemoDevicesOnline().catch(() => {}), 60_000).unref();

/** The certificate is kept in the data folder, because agents remember its fingerprint. */
async function certificate() {
  const files = ['agent-key.pem', 'agent-certificate.pem'].map(f => join(folder, f));
  if (!files.every(existsSync)) {
    const { generate } = await import('selfsigned');
    const made = await generate([{ name: 'commonName', value: 'IT Operations Console test copy' }],
      { keyType: 'ec', algorithm: 'sha256', notAfterDate: new Date(Date.now() + 5 * 365 * 86400_000) });
    writeFileSync(files[0], made.private, { mode: 0o600 });
    writeFileSync(files[1], made.cert);
  }
  const [key, cert] = files.map(f => readFileSync(f, 'utf8'));
  return { key, cert, fingerprint: new X509Certificate(cert).fingerprint256.replaceAll(':', '').toLowerCase() };
}

let agents, fingerprint;
if (network) {
  const { createAgentApp } = await import('../app.js');
  const { key, cert, fingerprint: f } = await certificate();
  fingerprint = f;
  agents = https.createServer({ key, cert, minVersion: 'TLSv1.2' }, createAgentApp());
  await new Promise((done, failed) => { agents.once('error', failed).listen(AGENT_PORT, '0.0.0.0', done); }).catch(e => {
    console.error(`Agents cannot connect, because port ${AGENT_PORT} cannot be opened (${e.code}). Close the program that uses it, for example another copy of this window, and start again.`);
    process.exit(1);
  });
}
const isPrivate = a => /^(10|192\.168|172\.(1[6-9]|2\d|3[01]))\./.test(a);
const here = Object.values(networkInterfaces()).flat().filter(i => i.family === 'IPv4' && !i.internal && isPrivate(i.address)).map(i => `https://${i.address}:${AGENT_PORT}`);

const address = `http://localhost:${port}`;
console.log(`
The IT Operations Console test copy is running at ${address}

  Hotel chain:       organisation ID SEAVIEW     user ID admin
  Standalone hotel:  organisation ID PALM        user ID admin
  Add more hotels:   organisation ID (empty)     user ID platform

  Password for all three: ${DEMO_PASSWORD}

${!network ? '' : `Agents on this local network can report to this PC.
  Server address:  ${here.join('  or  ') || 'none found. Connect this PC to the network and start again.'}
  Fingerprint:     ${fingerprint}
  Key:             create one in the console, under Agent keys

  On the other PC, open itops-agent.exe and type the address and the key. Continue only if it shows the same fingerprint.
  Or, in an administrator window on the other PC:
    itops-agent.exe install --server ${here[0] || 'https://<address of this PC>:' + AGENT_PORT} --fingerprint ${fingerprint} --key <the key>

  If Windows asks about the firewall, allow private networks only. Reports are encrypted on the way.
  Other PCs can send reports, but they cannot open the console.

`}Keep this window open while you test. Close it to stop.
To start again from the beginning, close it and delete the "data" folder.`);

if (check) {
  const res = await fetch(address + '/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-ITOps': '1' },
    body: JSON.stringify({ organisation: 'SEAVIEW', username: 'admin', password: DEMO_PASSWORD }) });
  const cookie = res.headers.get('set-cookie').split(';')[0];
  const rows = await (await fetch(address + '/api/overview', { headers: { cookie } })).json();
  const page = await (await fetch(address)).text();
  console.log('CHECK', rows.length, 'branches,', rows.reduce((t, r) => t + r.assets, 0), 'assets,', page.includes('IT Operations Console') ? 'screens served' : 'NO SCREENS');
  if (rows.length !== 3 || !rows[0].assets || !page.includes('IT Operations Console')) process.exitCode = 1;
  if (network) {
    const status = (path, method = 'GET') => new Promise((done, failed) => {
      https.request({ host: '127.0.0.1', port: AGENT_PORT, path, method, rejectUnauthorized: false }, r => {
        const same = r.socket.getPeerCertificate().fingerprint256.replaceAll(':', '').toLowerCase() === fingerprint;
        r.resume(); done(same ? r.statusCode : 'WRONG CERTIFICATE');
      }).on('error', failed).end();
    });
    const got = [await status('/healthz'), await status('/'), await status('/api/login', 'POST'), await status('/api/agent/v1/report', 'POST')].join();
    console.log('CHECK agent address', got, fingerprint);
    if (got !== '200,404,404,401') process.exitCode = 1;
    agents.closeAllConnections(); agents.close();
  }
  server.closeAllConnections(); server.close();
  const { pool } = await import('../db.js');
  await pool.end(); await socket.stop(); await database.close();
} else if (process.platform === 'win32' && existsSync(process.env.ComSpec || '')) {
  spawn(process.env.ComSpec, ['/c', 'start', address], { stdio: 'ignore' }).on('error', () => {});
}
