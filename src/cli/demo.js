// The test copy: the real application with its own small database (PGlite) in the data folder and made-up hotels. For one person on one PC.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';

const check = process.argv.includes('--check');                        // for the automatic test: start, answer once, stop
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

const { startServer } = await import('../server.js');
const { fillDemo, keepDemoDevicesOnline, DEMO_PASSWORD } = await import('../demo-data.js');
const port = await freePort(8080);
const server = await startServer({ port, host: '127.0.0.1' });
await fillDemo();
await keepDemoDevicesOnline();
setInterval(() => keepDemoDevicesOnline().catch(() => {}), 60_000).unref();

const address = `http://localhost:${port}`;
console.log(`
The IT Operations Console test copy is running at ${address}

  Hotel chain:       organisation ID SEAVIEW     user ID admin
  Standalone hotel:  organisation ID PALM        user ID admin
  Add more hotels:   organisation ID (empty)     user ID platform

  Password for all three: ${DEMO_PASSWORD}

Keep this window open while you test. Close it to stop.
To start again from the beginning, close it and delete the "data" folder.`);

if (check) {
  const res = await fetch(address + '/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-ITOps': '1' },
    body: JSON.stringify({ organisation: 'SEAVIEW', username: 'admin', password: DEMO_PASSWORD }) });
  const cookie = res.headers.get('set-cookie').split(';')[0];
  const rows = await (await fetch(address + '/api/overview', { headers: { cookie } })).json();
  const page = await (await fetch(address)).text();
  console.log('CHECK', rows.length, 'branches,', rows.reduce((t, r) => t + r.assets, 0), 'assets,', page.includes('IT Operations Console') ? 'screens served' : 'NO SCREENS');
  if (rows.length !== 3 || !rows[0].assets || !page.includes('IT Operations Console')) process.exitCode = 1;
  server.closeAllConnections(); server.close();
  const { pool } = await import('../db.js');
  await pool.end(); await socket.stop(); await database.close();
} else if (process.platform === 'win32' && existsSync(process.env.ComSpec || '')) {
  spawn(process.env.ComSpec, ['/c', 'start', address], { stdio: 'ignore' }).on('error', () => {});
}
