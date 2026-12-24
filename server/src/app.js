'use strict';
const path = require('node:path');
const crypto = require('node:crypto');
const express = require('express');
const sharp = require('sharp');
const nodemailer = require('nodemailer');
const { openDb, getSetting, setSetting, audit } = require('./db');
const { HttpError, sha256, hashPassword, verifyPassword, normalizeEmail, normalizeMobile, escapeHtml, toCsv, str, istDay, istDayStart } = require('./util');
const C = require('./constants');
const { createAuth, publicUser, uniqueGuard } = require('./auth');
const { Views } = require('./views');
const { Push } = require('./push');
const { Blogger } = require('./blogger');
const { Newsroom } = require('./newsroom');
const { createStorage } = require('./storage');
const { loadSanitizer } = require('./html');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');

function createMailer(cfg) {
  if (!cfg.smtpUrl || !cfg.mailFrom) return { enabled: false };
  const t = nodemailer.createTransport(cfg.smtpUrl);
  return { enabled: true, send: (to, subject, text) => t.sendMail({ from: cfg.mailFrom, to, subject, text }) };
}

/** Creates the first admin from ADMIN_EMAIL / ADMIN_PASSWORD, for hosts without a shell. */
async function ensureAdmin(db, cfg) {
  if (!cfg.adminEmail || cfg.adminPassword.length < 8) return;
  if (await db.get("SELECT 1 AS x FROM users WHERE role = 'admin'")) return;
  const { changes, id } = await db.run(`INSERT OR IGNORE INTO users (role, status, name, email, password_hash, must_change, created_at)
    VALUES ('admin', 'active', 'Admin', ?, ?, 1, ?)`, normalizeEmail(cfg.adminEmail), await hashPassword(cfg.adminPassword), Date.now());
  if (changes) await audit(db, null, 'account_created', { targetUserId: id, detail: 'Admin (admin)' });
}

/**
 * `deps` lets tests replace the outside world: fetch, sendPush, mailer, blobPut.
 * `deps.defer(promise)` keeps work alive after the response; serverless hosts need it.
 */
async function createApp(cfg, deps = {}) {
  await loadSanitizer();
  const db = await openDb(cfg);
  await ensureAdmin(db, cfg);
  const defer = deps.defer || ((p) => { p.catch((e) => console.error('background work failed:', e)); });
  const storage = createStorage(cfg, deps.blobPut);
  const mailer = deps.mailer || createMailer(cfg);
  const views = new Views(db, cfg, deps.fetch);
  const push = new Push(db, cfg, deps.sendPush, defer);
  const blogger = new Blogger(cfg.blogger, deps.fetch);
  const news = new Newsroom({ db, cfg, blogger, push, views });
  const auth = createAuth({ db, cfg, mailer, defer });
  const { requireUser, requireEditor, requireAdmin } = auth;

  /** Everything periodic. The leases make it safe to call from any instance, as often as you like. */
  async function tick() {
    const step = async (name, ms, fn) => {
      if (await db.take(`tick|${name}`, 1, ms)) await fn().catch((e) => console.error(`${name} failed:`, e.message));
    };
    await step('schedule', 15_000, () => news.runSchedule());
    await push.drain();
    await step('feed sync', 15 * 60_000, () => views.sync());
    await step('cleanup', 10 * 60_000, async () => { await views.cleanup(); await auth.cleanup(); });
  }
  // Serverless instances cannot run timers, so traffic drives the clock (readers' pages poll every 30 s).
  let lastTick = 0;
  const tickOnTraffic = (_req, _res, next) => {
    if (cfg.serverless && Date.now() - lastTick > 20_000) { lastTick = Date.now(); defer(tick()); }
    next();
  };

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

  app.get('/healthz', async (_req, res) => { await db.get('SELECT 1 AS x'); res.json({ ok: true }); });

  // ---- Public API for the Blogger theme (cross-origin, no cookies) ----
  const pub = express.Router();
  pub.use(tickOnTraffic);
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
    const [total, posts] = await Promise.all([views.total(), views.counts([b?.path])]);
    res.json({ counted, total, posts });
  });
  pub.get('/views', async (req, res) => {
    const paths = String(req.query.paths || '').split(',').filter(Boolean).slice(0, 80);
    const [total, posts] = await Promise.all([views.total(), views.counts(paths)]);
    res.json({ total, posts });
  });
  pub.get('/breaking', async (_req, res) => {
    res.set('Cache-Control', 'public, max-age=30');
    res.json({ items: await db.all("SELECT title, url FROM articles WHERE status = 'published' AND breaking = 1 AND breaking_until > ? ORDER BY published_at DESC LIMIT 8", Date.now()) });
  });
  const PUBLIC_REPORTER = "role = 'reporter' AND status = 'active' AND show_public = 1";
  pub.get('/reporters', async (_req, res) => {
    res.set('Cache-Control', 'public, max-age=300');
    const rows = await db.all(`SELECT id, name, photo, designation, district, area FROM users WHERE ${PUBLIC_REPORTER} ORDER BY created_at`);
    res.json({ items: rows.map(({ id, ...r }) => ({ ...r, url: `${cfg.publicUrl}/r/${id}` })) });
  });
  app.use('/api/public', pub);

  // ---- Public reporter profile, linked from bylines ----
  app.get('/r/:id', async (req, res, next) => {
    const u = await db.get(`SELECT * FROM users WHERE id = ? AND ${PUBLIC_REPORTER}`, Number(req.params.id) || 0);
    if (!u) return next();
    const e = escapeHtml;
    const posts = await db.all(`SELECT p.title, p.path, p.published_at, p.district, p.baseline_views + p.views AS n FROM posts p JOIN articles a ON a.id = p.article_id
      WHERE a.author_id = ? AND a.status = 'published' ORDER BY p.published_at DESC LIMIT 50`, u.id);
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
    if (!['GET', 'HEAD'].includes(req.method) && !cfg.selfOrigins.includes(req.headers.origin)) throw new HttpError(403, 'origin not allowed');
    next();
  });
  // Daily Vercel Cron, or any uptime pinger. Harmless to call by hand: tick() rations itself.
  api.get('/cron', async (_req, res) => { await tick(); res.json({ ok: true }); });
  api.use(tickOnTraffic);
  api.use(auth.session);

  api.post('/upload', requireUser, express.raw({ type: '*/*', limit: '15mb' }), async (req, res) => {
    await auth.throttle(`up|${req.user.id}`, 100, 3600_000);
    if (!Buffer.isBuffer(req.body) || !req.body.length) throw new HttpError(400, 'फोटो नहीं मिली।');
    const name = `${istDay().replace(/-/g, '')}-${crypto.randomBytes(9).toString('hex')}.jpg`;
    let jpeg;
    try {
      // Re-encoding drops EXIF, which would otherwise publish a reporter's GPS location.
      const img = sharp(req.body, { limitInputPixels: 60_000_000 });
      if (!['jpeg', 'png', 'webp', 'gif', 'heif'].includes((await img.metadata()).format)) throw new Error('format');
      jpeg = await img.rotate().resize({ width: 1600, height: 1600, fit: 'inside', withoutEnlargement: true })
        .flatten({ background: '#ffffff' }).jpeg({ quality: 80, mozjpeg: true }).toBuffer();
    } catch { throw new HttpError(400, 'यह फोटो नहीं खुल सकी। JPG, PNG या WebP चुनें।'); }
    const url = await storage.save(name, jpeg);
    await db.run('INSERT INTO uploads (url, user_id, created_at) VALUES (?, ?, ?)', url, req.user.id, Date.now());
    res.status(201).json({ url });
  });

  api.use(express.json({ limit: '1mb' }));
  api.use((req, _res, next) => { req.body ??= {}; next(); });

  api.get('/config', async (_req, res) => res.json({
    districts: C.DISTRICTS, wideLocations: C.WIDE_LOCATIONS, categories: C.CATEGORIES, designations: C.DESIGNATIONS,
    siteUrl: cfg.siteUrl, siteOrigins: cfg.siteOrigins, vapidKey: push.enabled ? cfg.vapid.publicKey : '',
    emailEnabled: mailer.enabled, bloggerConnected: blogger.configured, autoPush: (await getSetting(db, 'auto_push')) === '1',
  }));
  api.use('/auth', auth.router);

  // Push subscription (public, called by subscribe page and service worker)
  api.post('/push/subscribe', async (req, res) => { await auth.throttle(`sub|${sha256(req.ip)}`, 60, 3600_000); await push.subscribe(req.body); res.json({ ok: true }); });
  api.post('/push/rotate', async (req, res) => { await auth.throttle(`sub|${sha256(req.ip)}`, 60, 3600_000); await push.rotate(req.body.old, req.body.subscription); res.json({ ok: true }); });
  api.post('/push/prefs', async (req, res) => res.json(await push.prefs(req.body.endpoint)));
  api.post('/push/unsubscribe', async (req, res) => { await push.unsubscribe(req.body.endpoint); res.json({ ok: true }); });
  api.post('/push/event', async (req, res) => { await push.event(req.body); res.json({ ok: true }); });
  api.get('/latest', async (_req, res) => res.json({
    items: (await db.all('SELECT title, path, image, district, published_at FROM posts WHERE live = 1 ORDER BY published_at DESC LIMIT 20'))
      .map(({ path: p, ...x }) => ({ ...x, url: cfg.siteUrl + p })),
  }));

  // Profile
  async function updateProfile(target, b, { identity }) {
    const f = {
      name: str(b.name, 100) || target.name, designation: str(b.designation, 100),
      district: b.district ? C.asDistrict(b.district) || target.district : '', area: str(b.area, 100), bio: str(b.bio, 1500),
      accreditation: str(b.accreditation, 200), photo: await news.ownImage(b.photo), show_public: b.show_public ? 1 : 0, show_phone: b.show_phone ? 1 : 0,
    };
    if (identity) Object.assign(f, identity);
    await uniqueGuard(() => db.run(`UPDATE users SET ${Object.keys(f).map((k) => `${k} = @${k}`).join(', ')} WHERE id = @id`, { ...f, id: target.id }));
    return Object.keys(f).filter((k) => f[k] !== target[k]);
  }
  const readIdentity = (b) => {
    const id = { email: normalizeEmail(b.email), mobile: normalizeMobile(b.mobile) };
    if (!id.email && !id.mobile) throw new HttpError(400, 'ईमेल या मोबाइल में से एक ज़रूरी है।');
    return id;
  };
  const userById = async (id) => {
    const u = await db.get('SELECT * FROM users WHERE id = ?', Number(id) || 0);
    if (!u) throw new HttpError(404, 'खाता नहीं मिला।');
    return u;
  };
  api.put('/profile', requireUser, async (req, res) => {
    const identity = readIdentity(req.body);
    if (identity.email !== req.user.email || identity.mobile !== req.user.mobile) {
      // These are login names, so a borrowed session must not be able to change them.
      await auth.throttle(`pw|${req.user.id}`, 10, 15 * 60_000);
      if (!(await verifyPassword(String(req.body.current ?? '').slice(0, 200), req.user.password_hash))) throw new HttpError(400, 'ईमेल/मोबाइल बदलने के लिए वर्तमान पासवर्ड सही भरें।');
    }
    const changed = await updateProfile(req.user, req.body, { identity });
    if (changed.length) await audit(db, req.user, 'profile_updated', { targetUserId: req.user.id, detail: changed.join(', ') });
    res.json({ user: publicUser(await userById(req.user.id)) });
  });
  api.get('/my/stats', requireUser, async (req, res) => res.json(await news.stats(req.user.id)));

  // Articles
  const trail = (id) => db.all('SELECT at, user_name, action, detail FROM audit WHERE article_id = ? ORDER BY id', id);
  const full = async (user, a) => {
    const { locked_until: _, ...article } = a;
    return { article, canEdit: news.canEdit(user, a), trail: await trail(a.id) };
  };
  api.get('/articles', requireUser, async (req, res) => res.json(await news.list(req.user, req.query)));
  api.post('/articles', requireUser, async (req, res) => res.status(201).json(await full(req.user, await news.create(req.user, req.body))));
  api.get('/articles/:id', requireUser, async (req, res) => res.json(await full(req.user, await news.view(req.user, req.params.id))));
  api.put('/articles/:id', requireUser, async (req, res) => res.json(await full(req.user, await news.save(req.user, req.params.id, req.body))));
  api.delete('/articles/:id', requireUser, async (req, res) => { await news.remove(req.user, req.params.id); res.json({ ok: true }); });
  api.post('/articles/:id/submit', requireUser, async (req, res) => res.json(await full(req.user, await news.submit(req.user, req.params.id))));
  api.post('/articles/:id/action', requireEditor, async (req, res) => res.json(await full(req.user, await news.act(req.user, req.params.id, req.body))));

  // Reporters database. Editors manage reporters; only admins manage editors and admins.
  async function people(q) {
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
    const stats = await news.stats();
    const rows = (await db.all(`SELECT * FROM users WHERE ${where.join(' AND ')} ORDER BY created_at DESC`, arg))
      .map((u) => ({ ...publicUser(u), stats: stats.get(u.id) }));
    const by = { views: (u) => u.stats.views, published: (u) => u.stats.published, approval: (u) => u.stats.approval ?? -1 }[q.sort];
    return by ? rows.sort((a, b) => by(b) - by(a)) : rows;
  }
  const mayManage = (actor, target) => {
    if (target.role !== 'reporter' && actor.role !== 'admin') throw new HttpError(403, 'संपादक खाते केवल एडमिन बदल सकते हैं।');
  };
  api.get('/people', requireEditor, async (req, res) => res.json({ items: await people({ ...req.query, staff: req.query.staff && req.user.role === 'admin' }) }));
  const STATUS_HI = { pending: 'लंबित', active: 'सक्रिय', rejected: 'अस्वीकृत', suspended: 'निलंबित' };
  api.get('/people.csv', requireEditor, async (req, res) => {
    const d = (t) => (t ? istDay(t) : '');
    const csv = toCsv(
      ['नाम', 'स्थिति', 'पद', 'जिला', 'क्षेत्र', 'मोबाइल', 'ईमेल', 'मान्यता/ID', 'जुड़ने की तारीख', 'अंतिम लॉगिन', 'जमा खबरें', 'प्रकाशित', 'अस्वीकृत', 'स्वीकृति %', '30 दिन में प्रकाशित', 'कुल व्यूज'],
      (await people(req.query)).map((u) => [u.name, STATUS_HI[u.status], u.designation, u.district, u.area, u.mobile || '', u.email || '', u.accreditation, d(u.created_at), d(u.last_login),
        u.stats.submitted, u.stats.published, u.stats.rejected, u.stats.approval ?? '', u.stats.published30, u.stats.views]));
    await audit(db, req.user, 'exported_reporters');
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
    const { id } = await uniqueGuard(() => db.run(`INSERT INTO users (role, status, name, email, mobile, password_hash, must_change, designation, district, area, created_at)
      VALUES (?, 'active', ?, ?, ?, ?, 1, ?, ?, ?, ?)`, role, name, email, mobile, hash, str(b.designation, 100), C.asDistrict(b.district) || '', str(b.area, 100), Date.now()));
    await audit(db, req.user, 'account_created', { targetUserId: id, detail: `${name} (${role})` });
    res.status(201).json({ id, password });
  });
  api.get('/people/:id', requireEditor, async (req, res) => {
    const u = await userById(req.params.id);
    mayManage(req.user, u);
    res.json({
      user: publicUser(u), stats: await news.stats(u.id),
      monthly: await db.all(`SELECT strftime('%Y-%m', published_at / 1000 + 19800, 'unixepoch') AS month, COUNT(*) AS n FROM articles
        WHERE author_id = ? AND published_at IS NOT NULL GROUP BY 1 ORDER BY 1 DESC LIMIT 12`, u.id),
      trail: await db.all('SELECT at, user_name, action, detail FROM audit WHERE target_user_id = ? ORDER BY id DESC LIMIT 50', u.id),
    });
  });
  api.put('/people/:id', requireEditor, async (req, res) => {
    const u = await userById(req.params.id);
    mayManage(req.user, u);
    const changed = await updateProfile(u, req.body, { identity: readIdentity(req.body) });
    if (changed.length) await audit(db, req.user, 'profile_updated', { targetUserId: u.id, detail: changed.join(', ') });
    res.json({ ok: true });
  });
  api.post('/people/:id/status', requireEditor, async (req, res) => {
    const u = await userById(req.params.id);
    mayManage(req.user, u);
    if (u.id === req.user.id) throw new HttpError(400, 'आप अपना खाता बंद नहीं कर सकते।');
    const to = req.body.status;
    if (!({ pending: ['active', 'rejected'], active: ['suspended'], suspended: ['active'], rejected: ['active'] })[u.status].includes(to)) throw new HttpError(409, 'यह बदलाव संभव नहीं है।');
    await db.run('UPDATE users SET status = ? WHERE id = ?', to, u.id);
    if (to !== 'active') await auth.endSessions(u.id);
    await audit(db, req.user, `account_${to}`, { targetUserId: u.id, detail: u.name });
    if (u.status === 'pending' && mailer.enabled && u.email) {
      defer(mailer.send(u.email, 'पलामू दुनिया: आपका आवेदन', to === 'active'
        ? `नमस्ते ${u.name},\n\nआपका संवाददाता खाता स्वीकृत हो गया है। यहाँ लॉगिन करें:\n${cfg.publicUrl}`
        : `नमस्ते ${u.name},\n\nआपका आवेदन इस समय स्वीकार नहीं किया जा सका।`).catch((e) => console.error('mail failed:', e.message)));
    }
    res.json({ ok: true });
  });
  api.post('/people/:id/reset-password', requireEditor, async (req, res) => {
    const u = await userById(req.params.id);
    mayManage(req.user, u);
    const password = crypto.randomBytes(8).toString('base64url');
    await db.run('UPDATE users SET password_hash = ?, must_change = 1 WHERE id = ?', await hashPassword(password), u.id);
    await auth.endSessions(u.id);
    await audit(db, req.user, 'credentials_reset', { targetUserId: u.id, detail: u.name });
    res.json({ password });
  });

  // Notifications, analytics, audit, settings
  api.get('/notifications', requireEditor, async (_req, res) => res.json({ ...await push.dashboard(), autoPush: (await getSetting(db, 'auto_push')) === '1' }));
  api.post('/notifications', requireEditor, async (req, res) => {
    await auth.throttle(`push|${req.user.id}`, 20, 3600_000);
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
    const id = await push.create({ title, body: str(b.body, 240), image: await news.ownImage(b.image), url: url.href, audience, userId: req.user.id });
    await audit(db, req.user, 'push_broadcast', { detail: title });
    res.status(201).json({ id });
  });
  api.get('/analytics', requireEditor, async (req, res) => res.json(await views.report(String(req.query.range || 'today'))));
  api.get('/audit', requireEditor, async (req, res) => {
    const before = Number(req.query.before) || Number.MAX_SAFE_INTEGER;
    res.json({ items: await db.all(`SELECT g.*, a.title AS article_title FROM audit g LEFT JOIN articles a ON a.id = g.article_id WHERE g.id < ? ORDER BY g.id DESC LIMIT 100`, before) });
  });
  api.get('/dashboard', requireEditor, async (_req, res) => {
    const row = await db.get(`SELECT
      (SELECT COUNT(*) FROM articles WHERE status = 'pending') AS pendingArticles,
      (SELECT COUNT(*) FROM articles WHERE status = 'scheduled') AS scheduled,
      (SELECT COUNT(*) FROM users WHERE status = 'pending') AS pendingReporters,
      (SELECT COUNT(*) FROM users WHERE status = 'active' AND role = 'reporter') AS activeReporters,
      (SELECT COUNT(*) FROM subscriptions WHERE active = 1) AS subscribers`);
    res.json({ ...row, totalViews: await views.total() });
  });
  api.get('/settings', requireAdmin, async (_req, res) => res.json({
    autoPush: (await getSetting(db, 'auto_push')) === '1', baseline: Number(await getSetting(db, 'site_baseline')), counted: Number(await getSetting(db, 'site_views')),
    bloggerConnected: blogger.configured, pushEnabled: push.enabled, emailEnabled: mailer.enabled,
  }));
  api.put('/settings', requireAdmin, async (req, res) => {
    const n = Number(req.body.baseline);
    if (!Number.isSafeInteger(n) || n < 0) throw new HttpError(400, 'संख्या सही नहीं है।');
    const old = await getSetting(db, 'site_baseline');
    await setSetting(db, 'site_baseline', n);
    await setSetting(db, 'auto_push', req.body.autoPush ? '1' : '0');
    await audit(db, req.user, 'settings_changed', { detail: `baseline ${old} -> ${n}, auto_push ${req.body.autoPush ? 'on' : 'off'}` });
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

  return { app, db, views, push, news, auth, blogger, tick };
}
module.exports = { createApp };
