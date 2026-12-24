'use strict';
const crypto = require('node:crypto');
const express = require('express');
const { HttpError, sha256, token, hashPassword, verifyPassword, normalizeEmail, normalizeMobile, str } = require('./util');
const { audit } = require('./db');
const { asDistrict } = require('./constants');

const COOKIE = 'pd_session';
const SESSION_MS = 14 * 86400_000;
const MIN = 60_000;

const checkPassword = (pw) => {
  if (typeof pw !== 'string' || pw.length < 8 || pw.length > 200) throw new HttpError(400, 'पासवर्ड कम से कम 8 अक्षरों का रखें।');
  return pw;
};
/** What a user may see about themselves, or an editor about a reporter. */
const publicUser = (u) => { const { password_hash: _, ...rest } = u; return rest; };

async function uniqueGuard(fn) {
  try { return await fn(); } catch (e) {
    if (/UNIQUE constraint failed/i.test(e.message)) throw new HttpError(409, 'यह ईमेल या मोबाइल नंबर पहले से दर्ज है।');
    throw e;
  }
}

function createAuth({ db, cfg, mailer, defer }) {
  const secure = cfg.publicUrl.startsWith('https:');
  // Compared against when the account does not exist, so both cases take equally long.
  const dummyHash = hashPassword(token());

  const findUser = async (identifier) => {
    const s = String(identifier ?? '').trim();
    try {
      return s.includes('@')
        ? await db.get('SELECT * FROM users WHERE email = ?', normalizeEmail(s))
        : await db.get('SELECT * FROM users WHERE mobile = ?', normalizeMobile(s));
    } catch { return undefined; }
  };
  const endSessions = (userId, exceptHash = '') => db.run('DELETE FROM sessions WHERE user_id = ? AND token_hash <> ?', userId, exceptHash);

  async function startSession(res, user) {
    const t = token();
    await db.run('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)', sha256(t), user.id, Date.now() + SESSION_MS);
    await db.run('UPDATE users SET last_login = ? WHERE id = ?', Date.now(), user.id);
    res.cookie(COOKIE, t, { httpOnly: true, sameSite: 'lax', secure, maxAge: SESSION_MS, path: '/' });
  }
  function assertActive(u) {
    if (u.status === 'pending') throw new HttpError(403, 'आपका आवेदन संपादक की मंज़ूरी के लिए लंबित है।');
    if (u.status !== 'active') throw new HttpError(403, 'यह खाता सक्रिय नहीं है। संपादक से संपर्क करें।');
  }

  async function session(req, _res, next) {
    const m = /(?:^|;\s*)pd_session=([\w-]+)/.exec(req.headers.cookie || '');
    if (m) {
      req.sessionHash = sha256(m[1]);
      req.user = await db.get(`SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id
        WHERE s.token_hash = ? AND s.expires_at > ? AND u.status = 'active'`, req.sessionHash, Date.now());
    }
    next();
  }
  const requireUser = (req, _res, next) => {
    if (!req.user) throw new HttpError(401, 'कृपया लॉगिन करें।');
    if (req.user.must_change) throw new HttpError(403, 'पहले नया पासवर्ड बनाएं।');
    next();
  };
  const requireEditor = (req, res, next) => requireUser(req, res, () => {
    if (req.user.role === 'reporter') throw new HttpError(403, 'यह सुविधा केवल संपादकों के लिए है।');
    next();
  });
  const requireAdmin = (req, res, next) => requireUser(req, res, () => {
    if (req.user.role !== 'admin') throw new HttpError(403, 'यह सुविधा केवल एडमिन के लिए है।');
    next();
  });
  const throttle = async (key, max, ms) => { if (!(await db.take(key, max, ms))) throw new HttpError(429, 'बहुत अधिक प्रयास। कुछ देर बाद कोशिश करें।'); };

  async function issue(user, kind, code, ttl) {
    await db.batch([
      ['DELETE FROM auth_codes WHERE user_id = ? AND kind = ?', user.id, kind],
      ['INSERT INTO auth_codes (user_id, kind, code_hash, expires_at) VALUES (?, ?, ?, ?)', user.id, kind, sha256(code), Date.now() + ttl],
    ]);
  }

  const r = express.Router();
  r.get('/me', (req, res) => res.json({ user: req.user ? publicUser(req.user) : null }));

  r.post('/register', async (req, res) => {
    await throttle(`reg|${req.ip}`, 10, 60 * MIN);
    const b = req.body;
    const name = str(b.name, 100);
    const email = normalizeEmail(b.email);
    const mobile = normalizeMobile(b.mobile);
    const district = asDistrict(b.district);
    if (!name || !email || !mobile || !district) throw new HttpError(400, 'नाम, ईमेल, मोबाइल और जिला भरना ज़रूरी है।');
    const hash = await hashPassword(checkPassword(b.password));
    const { id } = await uniqueGuard(() => db.run(`INSERT INTO users (role, status, name, email, mobile, password_hash, district, area, designation, accreditation, show_public, created_at)
      VALUES ('reporter', 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, name, email, mobile, hash, district, str(b.area, 100), str(b.designation, 100), str(b.accreditation, 200), b.show_public ? 1 : 0, Date.now()));
    await audit(db, { id, name }, 'registered', { targetUserId: id });
    res.status(201).json({ ok: true });
  });

  r.post('/login', async (req, res) => {
    const u = await findUser(req.body.identifier);
    const key = `login|${u ? u.id : sha256(String(req.body.identifier))}`;
    await throttle(`login-ip|${req.ip}`, 50, 15 * MIN);
    await throttle(`${key}|${req.ip}`, 8, 15 * MIN);
    await throttle(key, 40, 15 * MIN);
    const ok = await verifyPassword(String(req.body.password ?? '').slice(0, 200), u ? u.password_hash : await dummyHash);
    if (!u || !ok) throw new HttpError(401, 'ईमेल/मोबाइल या पासवर्ड गलत है।');
    assertActive(u);
    await db.run('DELETE FROM limits WHERE k = ?', `${key}|${req.ip}`);
    await startSession(res, u);
    res.json({ user: publicUser(u) });
  });

  r.post('/logout', async (req, res) => {
    if (req.sessionHash) await db.run('DELETE FROM sessions WHERE token_hash = ?', req.sessionHash);
    res.clearCookie(COOKIE, { path: '/' }).json({ ok: true });
  });

  // Answers are identical whether or not the account exists; mail goes out after responding.
  const mailLater = (p) => defer(p.catch((e) => console.error('mail failed:', e.message)));
  r.post('/forgot', async (req, res) => {
    if (!mailer.enabled) throw new HttpError(503, 'ईमेल सेवा चालू नहीं है। पासवर्ड रीसेट के लिए संपादक से संपर्क करें।');
    await throttle(`forgot-ip|${req.ip}`, 20, 60 * MIN);
    const u = await findUser(req.body.identifier);
    if (u?.email && u.status === 'active' && await db.take(`forgot|${u.id}`, 4, 60 * MIN)) {
      const t = token();
      await issue(u, 'reset', t, 60 * MIN);
      mailLater(mailer.send(u.email, 'पलामू दुनिया: पासवर्ड रीसेट', `नमस्ते ${u.name},\n\nनया पासवर्ड बनाने के लिए यह लिंक खोलें (1 घंटे तक मान्य):\n${cfg.publicUrl}/#/reset/${t}\n\nयदि यह अनुरोध आपने नहीं किया है, तो इस ईमेल को अनदेखा करें।`));
    }
    res.json({ ok: true });
  });
  r.post('/reset', async (req, res) => {
    await throttle(`reset-ip|${req.ip}`, 20, 60 * MIN);
    const hash = await hashPassword(checkPassword(req.body.password));
    const c = await db.get("DELETE FROM auth_codes WHERE kind = 'reset' AND code_hash = ? AND expires_at > ? RETURNING user_id", sha256(String(req.body.token)), Date.now());
    if (!c) throw new HttpError(400, 'लिंक अमान्य है या उसकी समय-सीमा समाप्त हो गई है।');
    await db.run('UPDATE users SET password_hash = ?, must_change = 0 WHERE id = ?', hash, c.user_id);
    await endSessions(c.user_id);
    await audit(db, await db.get('SELECT * FROM users WHERE id = ?', c.user_id), 'password_reset', { targetUserId: c.user_id });
    res.json({ ok: true });
  });

  r.post('/otp/request', async (req, res) => {
    if (!mailer.enabled) throw new HttpError(503, 'OTP लॉगिन के लिए ईमेल सेवा चालू नहीं है।');
    await throttle(`otp-ip|${req.ip}`, 20, 60 * MIN);
    const u = await findUser(req.body.identifier);
    if (u?.email && u.status === 'active' && await db.take(`otp|${u.id}`, 5, 60 * MIN)) {
      const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
      await issue(u, 'otp', code, 10 * MIN);
      mailLater(mailer.send(u.email, 'पलामू दुनिया: लॉगिन OTP', `आपका OTP है: ${code}\n\nयह 10 मिनट तक मान्य है। इसे किसी से साझा न करें।`));
    }
    res.json({ ok: true });
  });
  r.post('/otp/verify', async (req, res) => {
    await throttle(`otpv-ip|${req.ip}`, 30, 15 * MIN);
    const u = await findUser(req.body.identifier);
    const c = u && await db.get("UPDATE auth_codes SET attempts = attempts + 1 WHERE user_id = ? AND kind = 'otp' AND expires_at > ? AND attempts < 5 RETURNING *", u.id, Date.now());
    if (!c || c.code_hash !== sha256(String(req.body.code ?? '').trim())) throw new HttpError(401, 'OTP गलत है या समाप्त हो गया है।');
    await db.run('DELETE FROM auth_codes WHERE id = ?', c.id);
    assertActive(u);
    await startSession(res, u);
    res.json({ user: publicUser(u) });
  });

  r.post('/password', async (req, res) => {
    if (!req.user) throw new HttpError(401, 'कृपया लॉगिन करें।');
    await throttle(`pw|${req.user.id}`, 10, 15 * MIN);
    if (!(await verifyPassword(String(req.body.current ?? '').slice(0, 200), req.user.password_hash))) throw new HttpError(400, 'वर्तमान पासवर्ड गलत है।');
    const hash = await hashPassword(checkPassword(req.body.password));
    await db.run('UPDATE users SET password_hash = ?, must_change = 0 WHERE id = ?', hash, req.user.id);
    await endSessions(req.user.id, req.sessionHash);
    res.json({ ok: true });
  });

  async function cleanup() {
    await db.run('DELETE FROM sessions WHERE expires_at < ?', Date.now());
    await db.run('DELETE FROM auth_codes WHERE expires_at < ?', Date.now());
  }
  return { router: r, session, requireUser, requireEditor, requireAdmin, endSessions, cleanup, throttle };
}
module.exports = { createAuth, publicUser, uniqueGuard, checkPassword };
