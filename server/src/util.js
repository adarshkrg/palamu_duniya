'use strict';
const crypto = require('node:crypto');
const { promisify } = require('node:util');
const scrypt = promisify(crypto.scrypt);

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const token = (n = 32) => crypto.randomBytes(n).toString('base64url');

async function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(pw, salt, 32, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  return `${salt.toString('hex')}:${key.toString('hex')}`;
}
async function verifyPassword(pw, stored) {
  const [salt, key] = stored.split(':').map((h) => Buffer.from(h, 'hex'));
  const got = await scrypt(pw, salt, 32, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  return crypto.timingSafeEqual(got, key);
}

function normalizeEmail(v) {
  const s = String(v ?? '').trim().toLowerCase();
  if (!s) return null;
  if (s.length > 200 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s)) throw new HttpError(400, 'ईमेल सही नहीं है।');
  return s;
}
function normalizeMobile(v) {
  if (!String(v ?? '').trim()) return null;
  const d = String(v).replace(/\D/g, '').replace(/^(?:0|91)(?=\d{10}$)/, '');
  if (!/^[6-9]\d{9}$/.test(d)) throw new HttpError(400, 'मोबाइल नंबर 10 अंकों का होना चाहिए।');
  return d;
}

/** Fixed-window in-memory limiter. take() returns false once `max` is exceeded. */
class Limiter {
  constructor() { this.m = new Map(); }
  take(key, max, windowMs) {
    const now = Date.now();
    let e = this.m.get(key);
    if (!e || e.until <= now) this.m.set(key, (e = { n: 0, until: now + windowMs }));
    if (e.n >= max) return false;
    e.n += 1;
    return true;
  }
  clear(key) { this.m.delete(key); }
  sweep() { const now = Date.now(); for (const [k, e] of this.m) if (e.until <= now) this.m.delete(k); }
}

const IST = 5.5 * 3600_000;
const istDay = (ms = Date.now()) => new Date(ms + IST).toISOString().slice(0, 10);
const istDayStart = (day) => Date.parse(`${day}T00:00:00+05:30`);

const escapeHtml = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/** CSV with a BOM (so Excel reads Hindi) and formula-injection guarding. */
function toCsv(header, rows) {
  const cell = (v) => {
    let s = String(v ?? '');
    if (typeof v === 'string' && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
    return `"${s.replace(/"/g, '""')}"`;
  };
  return `\uFEFF${[header, ...rows].map((r) => r.map(cell).join(',')).join('\r\n')}\r\n`;
}
const str = (v, max) => (typeof v === 'string' ? v.normalize('NFC').trim().slice(0, max) : '');

module.exports = { HttpError, sha256, token, hashPassword, verifyPassword, normalizeEmail, normalizeMobile, Limiter, istDay, istDayStart, escapeHtml, toCsv, str };
