import { isIP } from 'node:net';

/** An error whose message is safe to show to the person. */
export class AppError extends Error {
  constructor(status, message, extra) { super(message); this.status = status; this.extra = extra; }
}
export const bad = message => new AppError(400, message);
export const notFound = what => new AppError(404, `${what} was not found.`);
export const denied = () => new AppError(403, 'Your account is not allowed to do this.');

const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g;
export const clean = v => String(v ?? '').replace(CONTROL, '').trim();

export function text(v, label, { max = 200, required = false } = {}) {
  if (v !== undefined && v !== null && !['string', 'number'].includes(typeof v)) throw bad(`${label} is not valid.`);
  const s = clean(v);
  if (required && !s) throw bad(`${label} is required.`);
  if (s.length > max) throw bad(`${label} is too long (${max} characters at most).`);
  return s;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function uuid(v, label = 'Id') {
  if (typeof v !== 'string' || !UUID.test(v)) throw bad(`${label} is not valid.`);
  return v.toLowerCase();
}

export function isDate(s) {
  if (!/^(19|20|21)\d\d-\d\d-\d\d$/.test(s)) return false;
  const d = new Date(s + 'T00:00:00Z');
  return !isNaN(d) && d.toISOString().slice(0, 10) === s;
}
export function date(v, label) {
  const s = clean(v);
  if (!s) return null;
  if (!isDate(s)) throw bad(`${label} is not a valid date.`);
  return s;
}

export function number(v, label, { min = 0, max = 99999999999, whole = false } = {}) {
  if (v === '' || v === null || v === undefined) return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n < min || n > max || (whole && !Number.isInteger(n))) throw bad(`${label} is not a valid number.`);
  return n;
}

export function ip(v, label = 'IP address') {
  const s = clean(v);
  if (!s) return null;
  if (!isIP(s) || s.includes('%')) throw bad(`${label} is not valid. Example: 10.10.20.21`);
  return s;
}

export function mac(v) {
  const hex = clean(v).replace(/[^0-9a-f]/gi, '');
  return hex.length === 12 ? hex.toUpperCase().match(/../g).join(':') : null;
}

/** IPv4 network in CIDR form. An address inside the network is moved to the network address, as in the console. */
export function subnet(v) {
  const s = clean(v);
  if (!s) return null;
  const m = /^([\d.]+)\s*\/\s*(\d{1,2})$/.exec(s);
  if (!m || isIP(m[1]) !== 4 || +m[2] > 32) throw bad(`"${s}" is not a valid subnet. Example: 10.10.20.0/24`);
  const prefix = +m[2];
  const n = m[1].split('.').reduce((t, x) => t * 256 + +x, 0);
  const size = 2 ** (32 - prefix);
  const start = Math.floor(n / size) * size;
  return [24, 16, 8, 0].map(b => Math.floor(start / 2 ** b) % 256).join('.') + '/' + prefix;
}

export function oneOf(v, list, label) {
  if (!list.includes(v)) throw bad(`${label} must be one of: ${list.join(', ')}.`);
  return v;
}
