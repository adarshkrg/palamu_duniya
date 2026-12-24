'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { loadConfig } = require('../src/config');
const { createApp } = require('../src/app');
const { hashPassword } = require('../src/util');

const UA = 'Mozilla/5.0 (Linux; Android 14; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36';
const SITE = 'https://www.palamuduniya.com';
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

async function wipe(url) {
  const c = require('@libsql/client/web').createClient({ url });
  const t = (await c.execute("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite%'")).rows;
  await c.executeMultiple(`PRAGMA foreign_keys = OFF; ${t.map((r) => `DROP TABLE ${r.name};`).join(' ')}`);
  c.close();
}

/** In-memory Blogger: OAuth, API v3 posts, and the public feed. `fail` makes the named step fail. */
function fakeBlogger() {
  const b = { posts: new Map(), calls: [], fail: null, n: 100 };
  const slug = (t) => t.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || `blog-post_${b.n}`;
  b.addLive = (title, labels, name) => {
    const id = String(++b.n);
    b.posts.set(id, { id, title, labels, content: '', status: 'LIVE', url: `http://www.palamuduniya.com/2026/12/${name}.html`, published: new Date(Date.now() - 86400_000).toISOString() });
  };
  b.fetch = async (url, init = {}) => {
    const u = new URL(url);
    if (u.hostname === 'oauth2.googleapis.com') return json({ access_token: 'at', expires_in: 3600 });
    if (u.pathname.startsWith('/feeds/')) {
      const live = [...b.posts.values()].filter((p) => p.status === 'LIVE');
      const start = Number(u.searchParams.get('start-index')) - 1;
      return json({ feed: {
        openSearch$totalResults: { $t: String(live.length) },
        entry: live.slice(start, start + Math.min(2, Number(u.searchParams.get('max-results')))).map((p) => ({
          title: { $t: p.title }, published: { $t: p.published }, category: p.labels.map((term) => ({ term })), link: [{ rel: 'alternate', href: p.url }] })),
      } });
    }
    const m = /\/blogs\/42\/posts(?:\/(\d+))?(?:\/(\w+))?$/.exec(u.pathname);
    const step = `${init.method} ${m[2] || (m[1] ? 'post' : 'new')}`;
    b.calls.push(step);
    if (b.fail === step) return json({ error: { message: 'backend error' } }, 500);
    const body = init.body ? JSON.parse(init.body) : {};
    if (!m[1]) {
      const id = String(++b.n);
      b.posts.set(id, { id, ...body, status: 'DRAFT' });
      return json(b.posts.get(id));
    }
    const p = b.posts.get(m[1]);
    if (m[2] === 'publish') Object.assign(p, { status: 'LIVE', published: new Date().toISOString(), url: p.url || `http://www.palamuduniya.com/2026/12/${slug(p.title)}.html` });
    else if (m[2] === 'revert') p.status = 'DRAFT';
    else if (init.method === 'PATCH') Object.assign(p, body);
    return json(p);
  };
  return b;
}

async function start(env = {}, deps = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-'));
  const blogger = fakeBlogger();
  const pushed = [];
  const mails = [];
  // TEST_LIBSQL_URL runs the suite over the network against a libSQL server, as on Turso.
  const remote = process.env.TEST_LIBSQL_URL;
  if (remote) await wipe(remote);
  const pending = new Set();
  const cfg = loadConfig({
    DATA_DIR: dir, TURSO_DATABASE_URL: remote || `file:${dir}/t.db`, PUBLIC_URL: 'http://localhost:1', SITE_URL: SITE, TRUST_PROXY: '1',
    BLOGGER_BLOG_ID: '42', BLOGGER_CLIENT_ID: 'c', BLOGGER_CLIENT_SECRET: 's', BLOGGER_REFRESH_TOKEN: 'r', VAPID_PUBLIC_KEY: 'pub', VAPID_PRIVATE_KEY: 'priv', ...env,
  });
  const ctx = await createApp(cfg, {
    ...deps,
    defer: (p) => { const q = p.catch(() => {}).finally(() => pending.delete(q)); pending.add(q); },
    fetch: blogger.fetch,
    sendPush: async (sub, payload) => {
      if (sub.endpoint.includes('gone')) throw Object.assign(new Error('gone'), { statusCode: 410 });
      pushed.push({ endpoint: sub.endpoint, ...JSON.parse(payload) });
    },
    mailer: { enabled: true, send: async (to, subject, text) => { mails.push({ to, subject, text }); } },
  });
  const server = await new Promise((r) => { const s = ctx.app.listen(0, '127.0.0.1', () => r(s)); });
  const settle = async () => { while (pending.size) await Promise.all(pending); await ctx.push.drain(); };
  const base = `http://127.0.0.1:${server.address().port}`;

  function client() {
    let cookie = '';
    const call = async (method, url, body, headers = {}) => {
      const isBuf = Buffer.isBuffer(body);
      const r = await fetch(base + url, {
        method,
        headers: { origin: cfg.publicUrl, 'user-agent': UA, cookie, ...(body && { 'content-type': isBuf ? 'image/png' : 'application/json' }), ...headers },
        body: isBuf ? body : body && JSON.stringify(body),
      });
      const set = r.headers.get('set-cookie');
      if (set) cookie = set.split(';')[0];
      const text = await r.text();
      let data; try { data = JSON.parse(text); } catch { data = text; }
      return { status: r.status, data, headers: r.headers };
    };
    return Object.fromEntries(['GET', 'POST', 'PUT', 'DELETE'].map((m) => [m.toLowerCase(), (...a) => call(m, ...a)]));
  }
  async function user(role, name, extra = {}) {
    const u = { email: `${name}@example.com`, mobile: null, district: 'पलामू', designation: 'जिला संवाददाता', status: 'active', ...extra };
    const { id } = await ctx.db.run('INSERT INTO users (role, status, name, email, mobile, password_hash, district, designation, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      role, u.status, name, u.email, u.mobile, await hashPassword('password1'), u.district, u.designation, Date.now());
    const c = client();
    if (u.status === 'active') await c.post('/api/auth/login', { identifier: u.email, password: 'password1' });
    return Object.assign(c, { id });
  }
  const hit = (p, { visitor = crypto.randomUUID(), ip = '10.0.0.1', ua = UA, origin = SITE } = {}) => fetch(`${base}/api/public/hit`, {
    method: 'POST', headers: { origin, 'user-agent': ua, 'x-forwarded-for': ip }, body: JSON.stringify({ path: p, visitor }),
  }).then(async (r) => ({ status: r.status, ...(await r.json()) }));
  const subscription = (name) => ({ endpoint: `https://fcm.googleapis.com/fcm/send/${name}`, keys: { p256dh: 'B'.repeat(87), auth: 'a'.repeat(22) } });
  return { ...ctx, cfg, blogger, pushed, mails, base, client, user, hit, subscription, settle, stop: async () => { server.close(); server.closeAllConnections(); await settle(); ctx.db.close(); fs.rmSync(dir, { recursive: true }); } };
}
const story = (o = {}) => ({ title: 'सड़क हादसा', summary: 'सार', body: '<p>पूरी खबर</p>', district: 'गढ़वा', category: 'अपराध', ...o });
module.exports = { start, story, UA, SITE };
