// Entry point on Cloudflare Workers. Cloudflare serves the screens in public/ and sends /api and /healthz here.
import { httpServerHandler } from 'cloudflare:node';
import { env } from 'cloudflare:workers';
import express from 'express';
import pg from 'pg';
import { createApp } from './app.js';
import { config } from './config.js';
import { migrate, useConnections } from './db.js';

config.clientAddressHeader = 'cf-connecting-ip';                       // set by Cloudflare itself on every request
useConnections(async () => {
  const client = new pg.Client({ connectionString: env.HYPERDRIVE.connectionString });
  await client.connect();
  client.release = () => { client.end().catch(() => {}); };
  return client;
});

// Brings the database up to date on the first request after a new version goes live.
let ready = false;
const app = express();
app.disable('x-powered-by');
app.use(async (req, res, next) => {
  if (!ready) {
    try { await migrate(); ready = true; }
    catch (e) { console.error('The database is not ready:', e); return res.status(503).json({ error: 'The database cannot be reached. Check the Hyperdrive setting.' }); }
  }
  next();
});
app.use(createApp());
app.listen(8080);
export default httpServerHandler({ port: 8080 });
