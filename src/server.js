import { fileURLToPath } from 'node:url';
import { createApp } from './app.js';
import { migrate, pool } from './db.js';
import { config } from './config.js';
import { startAlertEmails } from './alert-emails.js';

export async function startServer({ port = config.port, host } = {}) {
  await migrate();
  const app = createApp({ staticDir: fileURLToPath(new URL('../public', import.meta.url)) });
  const server = await new Promise((done, failed) => { const s = app.listen(port, host, e => e ? failed(e) : done(s)); });
  const stopEmails = startAlertEmails();
  server.once('close', stopEmails);
  for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => { server.close(() => pool.end()); server.closeIdleConnections(); });
  return server;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await startServer();
  console.log(`IT Operations Console is running on port ${config.port}`);
}
