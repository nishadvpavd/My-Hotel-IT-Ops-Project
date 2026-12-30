import { BlockList, isIPv4 } from 'node:net';
import express from 'express';
import { pool } from './db.js';
import { config } from './config.js';
import { requireUser, requirePasswordChanged, managers } from './auth.js';
import { AppError } from './validate.js';
import { session } from './routes/session.js';
import { platform } from './routes/platform.js';
import { organisation } from './routes/organisation.js';
import { inventory, importRoute } from './routes/inventory.js';
import { alertSettings } from './routes/alert-settings.js';
import { devices, requireAgentKey, receiveReport } from './routes/devices.js';

const agentReport = [requireAgentKey, express.json({ limit: '2mb' }), needBody, receiveReport];

const privateNetwork = new BlockList();
for (const [net, bits] of [['10.0.0.0', 8], ['172.16.0.0', 12], ['192.168.0.0', 16], ['169.254.0.0', 16], ['127.0.0.0', 8]]) privateNetwork.addSubnet(net, bits, 'ipv4');

/** Only takes agent reports, only from private IPv4 addresses. The test copy opens this to the local network, never the console. */
export function createAgentApp() {
  const app = express();
  app.disable('x-powered-by');
  app.use((req, res, next) => {
    const from = (req.socket.remoteAddress || '').replace(/^::ffff:/, '');
    if (!isIPv4(from) || !privateNetwork.check(from, 'ipv4')) return req.socket.destroy();
    next();
  });
  app.get('/healthz', (req, res) => { res.json({ ok: true }); });
  app.post('/api/agent/v1/report', ...agentReport);
  app.use(() => { throw new AppError(404, 'This address only takes reports from monitoring agents. Open the console on the PC that runs it.'); });
  app.use(answerError);
  return app;
}

/** staticDir: folder with the screens. Left out on Cloudflare, which serves them itself. */
export function createApp({ staticDir } = {}) {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', config.trustProxy);
  app.set('query parser', 'simple');

  app.use((req, res, next) => {
    res.set({
      'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
      'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY'
    });
    if (config.secureCookies) res.set('Strict-Transport-Security', 'max-age=31536000');
    next();
  });

  app.get('/healthz', async (req, res) => { await pool.query('SELECT 1'); res.json({ ok: true }); });

  const api = express.Router();
  api.use((req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });

  // The key is checked before the body is read, so strangers cannot send large bodies.
  api.post('/agent/v1/report', ...agentReport);

  // Browsers only send this header from our own pages, so another site cannot act for a signed-in user.
  api.use((req, res, next) => {
    if (req.method !== 'GET' && req.headers['x-itops'] !== '1') throw new AppError(403, 'This request did not come from the console.');
    next();
  });
  api.post('/import/console', requireUser, requirePasswordChanged, managers, express.json({ limit: '20mb' }), needBody, importRoute);
  api.use(express.json({ limit: '200kb' }), (req, res, next) => { if (!['GET', 'DELETE'].includes(req.method)) return needBody(req, res, next); next(); });
  api.use(session);
  api.use(requireUser);
  api.get('/me', (req, res) => {
    const u = req.user;
    res.json({ username: u.username, displayName: u.display_name, role: u.role, mustChangePassword: u.must_change_password, id: u.id,
      organisation: u.org_id && { code: u.org_code, name: u.org_name, kind: u.org_kind } });
  });
  api.use(requirePasswordChanged);
  api.use('/platform', platform);
  api.use(organisation, inventory, devices, alertSettings);
  api.use(() => { throw new AppError(404, 'There is nothing at this address.'); });
  app.use('/api', api);

  if (staticDir) app.use(express.static(staticDir));

  app.use(answerError);
  return app;
}

function needBody(req, res, next) {
  if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) throw new AppError(400, 'The request needs a JSON body.');
  next();
}

function answerError(err, req, res, next) {
  if (res.headersSent) return next(err);
  if (err instanceof AppError) return res.status(err.status).json({ error: err.message, ...err.extra });
  if (err.code === '23505') return res.status(400).json({ error: 'That ID or code is already in use.' });
  if (err.code === '23503') return res.status(400).json({ error: 'A linked record, such as a branch, was not found.' });
  if (/^22/.test(err.code)) return res.status(400).json({ error: 'A value could not be stored. Check for unusual characters.' });
  if (err.type === 'entity.too.large') return res.status(413).json({ error: 'The file or request is too large.' });
  if (err.status >= 400 && err.status < 500) return res.status(err.status).json({ error: 'The request could not be read.' });
  console.error(req.method, req.path, err);
  res.status(500).json({ error: 'Something went wrong on the server. Nothing was saved.' });
}
