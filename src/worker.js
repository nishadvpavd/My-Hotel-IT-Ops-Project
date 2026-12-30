// Entry point on Cloudflare Workers. Cloudflare serves the screens in public/ and sends /api and /healthz here.
import { httpServerHandler } from 'cloudflare:node';
import { env } from 'cloudflare:workers';
import express from 'express';
import pg from 'pg';
import { createApp } from './app.js';
import { config } from './config.js';
import { migrate, useConnections } from './db.js';
import { runAlertEmails } from './alert-emails.js';
import { useMailBinding } from './mail.js';

config.clientAddressHeader = 'cf-connecting-ip';                       // set by Cloudflare itself on every request
useConnections(async () => {
  const client = new pg.Client({ connectionString: env.HYPERDRIVE.connectionString });
  await client.connect();
  client.release = () => { client.end().catch(() => {}); };
  return client;
});
useMailBinding(env.EMAIL);

// Brings the database up to date on the first request after a new version goes live.
let ready = false;
async function prepare() { if (!ready) { await migrate(); ready = true; } }
const app = express();
app.disable('x-powered-by');
app.use(async (req, res, next) => {
  try { await prepare(); }
  catch (e) { console.error('The database is not ready:', e); return res.status(503).json({ error: 'The database cannot be reached. Check the Hyperdrive setting.' }); }
  next();
});
app.use(createApp());
app.listen(8080);
const web = httpServerHandler({ port: 8080 });
export default {
  fetch: (...request) => web.fetch(...request),
  /** Every minute, see "triggers" in wrangler.jsonc. */
  async scheduled() { await prepare(); await runAlertEmails(); }
};
