'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const express = require('express');
const sharp = require('sharp');
const nodemailer = require('nodemailer');
const { openDb, getSetting, setSetting, audit } = require('./db');
const { HttpError, hashPassword, verifyPassword, normalizeEmail, normalizeMobile, escapeHtml, toCsv, str, istDay, istDayStart } = require('./util');
const C = require('./constants');
const { createAuth, publicUser, uniqueGuard, checkPassword } = require('./auth');
const { Views } = require('./views');
const { Push } = require('./push');
const { Blogger } = require('./blogger');
const { Newsroom, isEditor } = require('./newsroom');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');

function createMailer(cfg) {
  if (!cfg.smtpUrl || !cfg.mailFrom) return { enabled: false };
  const t = nodemailer.createTransport(cfg.smtpUrl);
  return { enabled: true, send: (to, subject, text) => t.sendMail({ from: cfg.mailFrom, to, subject, text }) };
}

/** `deps` lets tests replace the outside world: fetch, sendPush, mailer. */
function createApp(cfg, deps = {}) {
  const db = openDb(cfg.dbFile, { baselineViews: cfg.baselineViews });
  fs.mkdirSync(cfg.uploadDir, { recursive: true });
  const mailer = deps.mailer || createMailer(cfg);
  const views = new Views(db, cfg, deps.fetch);
  const push = new Push(db, cfg, deps.sendPush);
  const blogger = new Blogger(cfg.blogger, deps.fetch);
  const news = new Newsroom({ db, cfg, blogger, push, views });
  const auth = createAuth({ db, cfg, mailer });
  const { requireUser, requireEditor, requireAdmin } = auth;

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', cfg.trustProxy);
  app.use((req, res, next) => {
    res.set({
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'strict-origin-when-cross-origin',
      'X-Frame-Options': 'DENY',
      'Content-Security-Policy': "default-src 'self'; img-src 'self' https: http: data: blob:; style-src 'self' 'unsafe-inline'; frame-src https://www.youtube.com https://www.youtube-nocookie.com; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
    });
    if (cfg.publicUrl.startsWith('https:')) res.set('Strict-Transport-Security', 'max-age=31536000');
    next();
  });

  app.get('/healthz', (_req, res) => { db.prepare('SELECT 1').get(); res.json({ ok: true }); });

  // ---- Public API for the Blogger theme (cross-origin, no cookies) ----
  const pub = express.Router();
  pub.use((req, res, next) => {
    res.set({ Vary: 'Origin', 'Cache-Control': 'no-store' });
    if (cfg.siteOrigins.includes(req.headers.origin)) res.set('Access-Control-Allow-Origin', req.headers.origin);
    next();
  });
  // text/plain keeps this a "simple" CORS request, so readers never pay for a preflight.
  pub.post('/hit', express.text({ type: '*/*', limit: '2kb' }), async (req, res) => {
    if (!cfg.siteOrigins.includes(req.headers.origin)) throw new HttpError(403, 'origin not allowed');
    let b;
    try { b = JSON.parse(req.body); } catch { throw new HttpError(400, 'bad request'); }
    const counted = await views.hit({ path: b?.path, visitor: b?.visitor, ip: req.ip, ua: req.headers['user-agent'] });
    res.json({ counted, total: views.total(), posts: views.counts([b?.path]) });
  });
  pub.get('/views', (req, res) => {
    const paths = String(req.query.paths || '').split(',').filter(Boolean).slice(0, 80);
    res.json({ total: views.total(), posts: views.counts(paths) });
  });
  pub.get('/breaking', (_req, res) => {
    res.set('Cache-Control', 'public, max-age=30');
    res.json({ items: db.prepare("SELECT title, url FROM articles WHERE status = 'published' AND breaking = 1 AND breaking_until > ? ORDER BY published_at DESC LIMIT 8").all(Date.now()) });
  });
  const PUBLIC_REPORTER = "role = 'reporter' AND status = 'active' AND show_public = 1";
  pub.get('/reporters', (_req, res) => {
    res.set('Cache-Control', 'public, max-age=300');
    const rows = db.prepare(`SELECT id, name, photo, designation, district, area FROM users WHERE ${PUBLIC_REPORTER} ORDER BY created_at`).all();
    res.json({ items: rows.map(({ id, ...r }) => ({ ...r, url: `${cfg.publicUrl}/r/${id}` })) });
  });
  app.use('/api/public', pub);

  // ---- Public reporter profile, linked from bylines ----
  app.get('/r/:id', (req, res, next) => {
    const u = db.prepare(`SELECT * FROM users WHERE id = ? AND ${PUBLIC_REPORTER}`).get(Number(req.params.id) || 0);
    if (!u) return next();
    const e = escapeHtml;
    const posts = db.prepare(`SELECT p.title, p.path, p.published_at, p.district, p.baseline_views + p.views AS n FROM posts p JOIN articles a ON a.id = p.article_id
      WHERE a.author_id = ? AND a.status = 'published' ORDER BY p.published_at DESC LIMIT 50`).all(u.id);
    const date = (t) => new Date(t).toLocaleDateString('hi-IN', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Asia/Kolkata' });
    res.send(`<!DOCTYPE html><html lang="hi"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${e(u.name)} | पलामू दुनिया</title><meta name="description" content="${e([u.name, u.designation, u.district].filter(Boolean).join(', '))}">
<link rel="icon" href="/icon-192.png"><link rel="stylesheet" href="/app.css"></head><body>
<header class="top"><a class="brand" href="${e(cfg.siteUrl)}"><img src="/icon-192.png" alt="" width="36" height="36"> पलामू दुनिया</a></header>
<main class="narrow"><section class="card profile">${u.photo ? `<img class="avatar big" src="${e(u.photo)}" alt="">` : `<span class="avatar big">${e([...u.name][0])}</span>`}
<div><h1>${e(u.name)}</h1><p>${e(u.designation)}</p><p class="muted">${e([u.area, u.district].filter(Boolean).join(', '))}</p>
${u.show_phone && u.mobile ? `<p><a href="tel:+91${e(u.mobile)}">+91 ${e(u.mobile)}</a></p>` : ''}</div></section>
${u.bio ? `<section class="card"><p class="pre">${e(u.bio)}</p></section>` : ''}
<section class="card"><h2>प्रकाशित खबरें</h2>${posts.length ? `<ul class="plain">${posts.map((p) => `<li><a href="${e(cfg.siteUrl + p.path)}">${e(p.title)}</a><br><span class="muted">${date(p.published_at)}${p.district ? ` · ${e(p.district)}` : ''} · ${p.n.toLocaleString('en-IN')} व्यूज</span></li>`).join('')}</ul>` : '<p class="muted">अभी कोई खबर प्रकाशित नहीं हुई है।</p>'}</section>
</main></body></html>`);
  });

  // ---- Same-origin API ----
  const api = express.Router();
  api.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    // CSRF: browsers always send Origin on state-changing requests.
    if (!['GET', 'HEAD'].includes(req.method) && req.headers.origin !== cfg.publicUrl) throw new HttpError(403, 'origin not allowed');
    next();
  });
  api.use(auth.session);

  api.post('/upload', requireUser, express.raw({ type: '*/*', limit: '15mb' }), async (req, res) => {
    auth.throttle(`up|${req.user.id}`, 100, 3600_000);
    if (!Buffer.isBuffer(req.body) || !req.body.length) throw new HttpError(400, 'फोटो नहीं मिली।');
    const name = `${istDay().replace(/-/g, '')}-${crypto.randomBytes(9).toString('hex')}.jpg`;
    try {
      // Re-encoding drops EXIF, which would otherwise publish a reporter's GPS location.
      const img = sharp(req.body, { limitInputPixels: 60_000_000 });
      if (!['jpeg', 'png', 'webp', 'gif', 'heif'].includes((await img.metadata()).format)) throw new Error('format');
      await img.rotate().resize({ width: 1600, height: 1600, fit: 'inside', withoutEnlargement: true })
        .flatten({ background: '#ffffff' }).jpeg({ quality: 80, mozjpeg: true }).toFile(path.join(cfg.uploadDir, name));
    } catch { throw new HttpError(400, 'यह फोटो नहीं खुल सकी। JPG, PNG या WebP चुनें।'); }
    res.status(201).json({ url: `${cfg.publicUrl}/media/${name}` });
  });

  api.use(express.json({ limit: '1mb' }));
  api.use((req, _res, next) => { req.body ??= {}; next(); });

  api.get('/config', (_req, res) => res.json({
    districts: C.DISTRICTS, wideLocations: C.WIDE_LOCATIONS, categories: C.CATEGORIES, designations: C.DESIGNATIONS,
    siteUrl: cfg.siteUrl, siteOrigins: cfg.siteOrigins, vapidKey: push.enabled ? cfg.vapid.publicKey : '',
    emailEnabled: mailer.enabled, bloggerConnected: blogger.configured, autoPush: getSetting(db, 'auto_push') === '1',
  }));
  api.use('/auth', auth.router);

  // Push subscription (public, called by subscribe page and service worker)
  api.post('/push/subscribe', (req, res) => { auth.throttle(`sub|${req.ip}`, 60, 3600_000); push.subscribe(req.body); res.json({ ok: true }); });
  api.post('/push/rotate', (req, res) => { auth.throttle(`sub|${req.ip}`, 60, 3600_000); push.rotate(req.body.old, req.body.subscription); res.json({ ok: true }); });
  api.post('/push/prefs', (req, res) => res.json(push.prefs(req.body.endpoint)));
  api.post('/push/unsubscribe', (req, res) => { push.unsubscribe(req.body.endpoint); res.json({ ok: true }); });
  api.post('/push/event', (req, res) => { push.event(req.body); res.json({ ok: true }); });
  api.get('/latest', (_req, res) => res.json({
    items: db.prepare('SELECT title, path, image, district, published_at FROM posts WHERE live = 1 ORDER BY published_at DESC LIMIT 20').all()
      .map(({ path: p, ...x }) => ({ ...x, url: cfg.siteUrl + p })),
  }));

  // Profile
  function updateProfile(target, b, { identity }) {
    const f = {
      name: str(b.name, 100) || target.name, designation: str(b.designation, 100),
      district: b.district ? C.asDistrict(b.district) || target.district : '', area: str(b.area, 100), bio: str(b.bio, 1500),
      accreditation: str(b.accreditation, 200), photo: news.ownImage(b.photo), show_public: b.show_public ? 1 : 0, show_phone: b.show_phone ? 1 : 0,
    };
    if (identity) Object.assign(f, identity);
    uniqueGuard(() => db.prepare(`UPDATE users SET ${Object.keys(f).map((k) => `${k} = @${k}`).join(', ')} WHERE id = @id`).run({ ...f, id: target.id }));
    return Object.keys(f).filter((k) => f[k] !== target[k]);
  }
  const readIdentity = (b) => {
    const id = { email: normalizeEmail(b.email), mobile: normalizeMobile(b.mobile) };
    if (!id.email && !id.mobile) throw new HttpError(400, 'ईमेल या मोबाइल में से एक ज़रूरी है।');
    return id;
  };
  const userById = (id) => {
    const u = db.prepare('SELECT * FROM users WHERE id = ?').get(Number(id) || 0);
    if (!u) throw new HttpError(404, 'खाता नहीं मिला।');
    return u;
  };
  api.put('/profile', requireUser, async (req, res) => {
    const identity = readIdentity(req.body);
    if (identity.email !== req.user.email || identity.mobile !== req.user.mobile) {
      // These are login names, so a borrowed session must not be able to change them.
      auth.throttle(`pw|${req.user.id}`, 10, 15 * 60_000);
      if (!(await verifyPassword(String(req.body.current ?? '').slice(0, 200), req.user.password_hash))) throw new HttpError(400, 'ईमेल/मोबाइल बदलने के लिए वर्तमान पासवर्ड सही भरें।');
    }
    const changed = updateProfile(req.user, req.body, { identity });
    if (changed.length) audit(db, req.user, 'profile_updated', { targetUserId: req.user.id, detail: changed.join(', ') });
    res.json({ user: publicUser(userById(req.user.id)) });
  });
  api.get('/my/stats', requireUser, (req, res) => res.json(news.stats(req.user.id)));

  // Articles
  const trail = (id) => db.prepare('SELECT at, user_name, action, detail FROM audit WHERE article_id = ? ORDER BY id').all(id);
  const full = (user, a) => ({ article: a, canEdit: news.canEdit(user, a), trail: trail(a.id) });
  api.get('/articles', requireUser, (req, res) => res.json(news.list(req.user, req.query)));
  api.post('/articles', requireUser, (req, res) => res.status(201).json(full(req.user, news.create(req.user, req.body))));
  api.get('/articles/:id', requireUser, (req, res) => res.json(full(req.user, news.view(req.user, req.params.id))));
  api.put('/articles/:id', requireUser, async (req, res) => res.json(full(req.user, await news.save(req.user, req.params.id, req.body))));
  api.delete('/articles/:id', requireUser, (req, res) => { news.remove(req.user, req.params.id); res.json({ ok: true }); });
  api.post('/articles/:id/submit', requireUser, (req, res) => res.json(full(req.user, news.submit(req.user, req.params.id))));
  api.post('/articles/:id/action', requireEditor, async (req, res) => res.json(full(req.user, await news.act(req.user, req.params.id, req.body))));

  // Reporters database. Editors manage reporters; only admins manage editors and admins.
  function people(q) {
    const where = ["(role = 'reporter' OR @staff)"];
    const arg = { staff: q.staff ? 1 : 0 };
    if (q.district) { where.push('district = @district'); arg.district = String(q.district).normalize('NFC'); }
    if (q.status) { where.push('status = @status'); arg.status = String(q.status); }
    if (q.joined_from) { where.push('created_at >= @jf'); arg.jf = istDayStart(q.joined_from) || 0; }
    if (q.joined_to) { where.push('created_at < @jt'); arg.jt = (istDayStart(q.joined_to) || 0) + 86400_000; }
    if (q.q) {
      where.push("(name LIKE @q ESCAPE '\\' OR email LIKE @q ESCAPE '\\' OR mobile LIKE @q ESCAPE '\\' OR area LIKE @q ESCAPE '\\')");
      arg.q = `%${str(q.q, 100).replace(/[\\%_]/g, '\\$&')}%`;
    }
    const stats = news.stats();
    const rows = db.prepare(`SELECT * FROM users WHERE ${where.join(' AND ')} ORDER BY created_at DESC`).all(arg)
      .map((u) => ({ ...publicUser(u), stats: stats.get(u.id) }));
    const by = { views: (u) => u.stats.views, published: (u) => u.stats.published, approval: (u) => u.stats.approval ?? -1 }[q.sort];
    return by ? rows.sort((a, b) => by(b) - by(a)) : rows;
  }
  const mayManage = (actor, target) => {
    if (target.role !== 'reporter' && actor.role !== 'admin') throw new HttpError(403, 'संपादक खाते केवल एडमिन बदल सकते हैं।');
  };
  api.get('/people', requireEditor, (req, res) => res.json({ items: people({ ...req.query, staff: req.query.staff && req.user.role === 'admin' }) }));
  const STATUS_HI = { pending: 'लंबित', active: 'सक्रिय', rejected: 'अस्वीकृत', suspended: 'निलंबित' };
  api.get('/people.csv', requireEditor, (req, res) => {
    const d = (t) => (t ? istDay(t) : '');
    const csv = toCsv(
      ['नाम', 'स्थिति', 'पद', 'जिला', 'क्षेत्र', 'मोबाइल', 'ईमेल', 'मान्यता/ID', 'जुड़ने की तारीख', 'अंतिम लॉगिन', 'जमा खबरें', 'प्रकाशित', 'अस्वीकृत', 'स्वीकृति %', '30 दिन में प्रकाशित', 'कुल व्यूज'],
      people(req.query).map((u) => [u.name, STATUS_HI[u.status], u.designation, u.district, u.area, u.mobile || '', u.email || '', u.accreditation, d(u.created_at), d(u.last_login),
        u.stats.submitted, u.stats.published, u.stats.rejected, u.stats.approval ?? '', u.stats.published30, u.stats.views]));
    audit(db, req.user, 'exported_reporters');
    res.type('text/csv; charset=utf-8').attachment(`reporters-${istDay()}.csv`).send(csv);
  });
  api.post('/people', requireEditor, async (req, res) => {
    const b = req.body;
    const role = ['editor', 'admin'].includes(b.role) ? b.role : 'reporter';
    mayManage(req.user, { role });
    const name = str(b.name, 100);
    if (!name) throw new HttpError(400, 'नाम भरें।');
    const { email, mobile } = readIdentity(b);
    const password = crypto.randomBytes(8).toString('base64url');
    const hash = await hashPassword(password);
    const id = uniqueGuard(() => db.prepare(`INSERT INTO users (role, status, name, email, mobile, password_hash, must_change, designation, district, area, created_at)
      VALUES (?, 'active', ?, ?, ?, ?, 1, ?, ?, ?, ?)`).run(role, name, email, mobile, hash, str(b.designation, 100), C.asDistrict(b.district) || '', str(b.area, 100), Date.now()).lastInsertRowid);
    audit(db, req.user, 'account_created', { targetUserId: id, detail: `${name} (${role})` });
    res.status(201).json({ id: Number(id), password });
  });
  api.get('/people/:id', requireEditor, (req, res) => {
    const u = userById(req.params.id);
    mayManage(req.user, u);
    res.json({
      user: publicUser(u), stats: news.stats(u.id),
      monthly: db.prepare(`SELECT strftime('%Y-%m', published_at / 1000 + 19800, 'unixepoch') AS month, COUNT(*) AS n FROM articles
        WHERE author_id = ? AND published_at IS NOT NULL GROUP BY 1 ORDER BY 1 DESC LIMIT 12`).all(u.id),
      trail: db.prepare('SELECT at, user_name, action, detail FROM audit WHERE target_user_id = ? ORDER BY id DESC LIMIT 50').all(u.id),
    });
  });
  api.put('/people/:id', requireEditor, (req, res) => {
    const u = userById(req.params.id);
    mayManage(req.user, u);
    const changed = updateProfile(u, req.body, { identity: readIdentity(req.body) });
    if (changed.length) audit(db, req.user, 'profile_updated', { targetUserId: u.id, detail: changed.join(', ') });
    res.json({ ok: true });
  });
  api.post('/people/:id/status', requireEditor, (req, res) => {
    const u = userById(req.params.id);
    mayManage(req.user, u);
    if (u.id === req.user.id) throw new HttpError(400, 'आप अपना खाता बंद नहीं कर सकते।');
    const to = req.body.status;
    if (!({ pending: ['active', 'rejected'], active: ['suspended'], suspended: ['active'], rejected: ['active'] })[u.status].includes(to)) throw new HttpError(409, 'यह बदलाव संभव नहीं है।');
    db.prepare('UPDATE users SET status = ? WHERE id = ?').run(to, u.id);
    if (to !== 'active') auth.endSessions(u.id);
    audit(db, req.user, `account_${to}`, { targetUserId: u.id, detail: u.name });
    if (u.status === 'pending' && mailer.enabled && u.email) {
      mailer.send(u.email, 'पलामू दुनिया: आपका आवेदन', to === 'active'
        ? `नमस्ते ${u.name},\n\nआपका संवाददाता खाता स्वीकृत हो गया है। यहाँ लॉगिन करें:\n${cfg.publicUrl}`
        : `नमस्ते ${u.name},\n\nआपका आवेदन इस समय स्वीकार नहीं किया जा सका।`).catch((e) => console.error('mail failed:', e.message));
    }
    res.json({ ok: true });
  });
  api.post('/people/:id/reset-password', requireEditor, async (req, res) => {
    const u = userById(req.params.id);
    mayManage(req.user, u);
    const password = crypto.randomBytes(8).toString('base64url');
    db.prepare('UPDATE users SET password_hash = ?, must_change = 1 WHERE id = ?').run(await hashPassword(password), u.id);
    auth.endSessions(u.id);
    audit(db, req.user, 'credentials_reset', { targetUserId: u.id, detail: u.name });
    res.json({ password });
  });

  // Notifications, analytics, audit, settings
  api.get('/notifications', requireEditor, (_req, res) => res.json({ ...push.dashboard(), autoPush: getSetting(db, 'auto_push') === '1' }));
  api.post('/notifications', requireEditor, (req, res) => {
    auth.throttle(`push|${req.user.id}`, 20, 3600_000);
    const b = req.body;
    const title = str(b.title, 120);
    if (!title) throw new HttpError(400, 'शीर्षक लिखें।');
    let url;
    try { url = new URL(b.url || cfg.siteUrl); } catch { throw new HttpError(400, 'लिंक सही नहीं है।'); }
    if (url.protocol !== 'https:') throw new HttpError(400, 'लिंक https:// से शुरू होना चाहिए।');
    let audience = { type: 'all' };
    if (b.audience?.type === 'district' || b.audience?.type === 'category') {
      const value = b.audience.type === 'district' ? C.asDistrict(b.audience.value) : C.asCategory(b.audience.value);
      if (!value) throw new HttpError(400, 'जिला या श्रेणी चुनें।');
      audience = { type: b.audience.type, value };
    }
    const id = push.create({ title, body: str(b.body, 240), image: news.ownImage(b.image), url: url.href, audience, userId: req.user.id });
    audit(db, req.user, 'push_broadcast', { detail: title });
    res.status(201).json({ id });
  });
  api.get('/analytics', requireEditor, (req, res) => res.json(views.report(String(req.query.range || 'today'))));
  api.get('/audit', requireEditor, (req, res) => {
    const before = Number(req.query.before) || Number.MAX_SAFE_INTEGER;
    res.json({ items: db.prepare(`SELECT g.*, a.title AS article_title FROM audit g LEFT JOIN articles a ON a.id = g.article_id WHERE g.id < ? ORDER BY g.id DESC LIMIT 100`).all(before) });
  });
  api.get('/dashboard', requireEditor, (_req, res) => {
    const one = (sql, ...a) => db.prepare(sql).get(...a).c;
    res.json({
      pendingArticles: one("SELECT COUNT(*) AS c FROM articles WHERE status = 'pending'"),
      scheduled: one("SELECT COUNT(*) AS c FROM articles WHERE status = 'scheduled'"),
      pendingReporters: one("SELECT COUNT(*) AS c FROM users WHERE status = 'pending'"),
      activeReporters: one("SELECT COUNT(*) AS c FROM users WHERE status = 'active' AND role = 'reporter'"),
      subscribers: one('SELECT COUNT(*) AS c FROM subscriptions WHERE active = 1'),
      totalViews: views.total(),
    });
  });
  api.get('/settings', requireAdmin, (_req, res) => res.json({
    autoPush: getSetting(db, 'auto_push') === '1', baseline: Number(getSetting(db, 'site_baseline')), counted: Number(getSetting(db, 'site_views')),
    bloggerConnected: blogger.configured, pushEnabled: push.enabled, emailEnabled: mailer.enabled,
  }));
  api.put('/settings', requireAdmin, (req, res) => {
    const n = Number(req.body.baseline);
    if (!Number.isSafeInteger(n) || n < 0) throw new HttpError(400, 'संख्या सही नहीं है।');
    const old = getSetting(db, 'site_baseline');
    setSetting(db, 'site_baseline', n);
    setSetting(db, 'auto_push', req.body.autoPush ? '1' : '0');
    audit(db, req.user, 'settings_changed', { detail: `baseline ${old} -> ${n}, auto_push ${req.body.autoPush ? 'on' : 'off'}` });
    res.json({ ok: true });
  });
  api.use((_req, _res, next) => next(new HttpError(404, 'नहीं मिला।')));
  app.use('/api', api);

  app.use('/media', express.static(cfg.uploadDir, { maxAge: '365d', immutable: true, index: false }));
  app.use(express.static(PUBLIC_DIR, { setHeaders: (res) => res.set('Cache-Control', 'no-cache') }));
  app.use((_req, res) => res.status(404).type('text/plain; charset=utf-8').send('पेज नहीं मिला'));
  app.use((err, _req, res, _next) => {
    const status = err.status || err.statusCode || 500;
    if (status >= 500 && !(err instanceof HttpError)) console.error(err);
    const msg = err instanceof HttpError ? err.message : status === 413 ? 'फाइल बहुत बड़ी है।' : status < 500 ? 'अनुरोध सही नहीं है।' : 'सर्वर त्रुटि। दोबारा कोशिश करें।';
    res.status(status).json({ error: msg });
  });

  return { app, db, views, push, news, auth, blogger };
}
module.exports = { createApp, isEditor, checkPassword };
