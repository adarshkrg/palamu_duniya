'use strict';
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const sharp = require('sharp');
const { start, story, SITE } = require('./helpers');
const { Push } = require('../src/push');

describe('views', () => {
  let s;
  before(async () => {
    s = await start();
    for (const n of ['a', 'b', 'c', 'd', 'e']) s.blogger.addLive(`Post ${n}`, ['गढ़वा'.normalize('NFD'), 'क्रिकेट'], n);
    await s.views.sync();
  });
  after(() => s.stop());

  test('sync pages through the whole feed even when Blogger returns short pages', async () => {
    const rows = await s.db.all('SELECT * FROM posts');
    assert.equal(rows.length, 5);
    assert.equal(rows[0].category, 'खेल');
    assert.equal(rows[0].district.normalize('NFC'), 'गढ़वा'.normalize('NFC'));
  });
  test('starts from the historic baseline and counts each reader once per window', async () => {
    const visitor = 'visitor-aaaaaaaaaaaa';
    const first = await s.hit('/2026/12/a.html', { visitor });
    assert.deepEqual([first.counted, first.total, first.posts['/2026/12/a.html']], [true, 19199, 1]);
    const again = await s.hit('/2026/12/a.html?m=1#x', { visitor });
    assert.deepEqual([again.counted, again.total], [false, 19199]);
    assert.equal((await s.hit('/2026/12/a.html')).posts['/2026/12/a.html'], 2, 'another reader on the same IP counts');
    await s.db.run('UPDATE view_seen SET expires_at = 0');
    assert.equal((await s.hit('/2026/12/a.html', { visitor })).counted, true, 'counts again after the window');
  });
  test('simultaneous hits from one reader count once', async () => {
    const visitor = 'visitor-bbbbbbbbbbbb';
    const r = await Promise.all(Array.from({ length: 5 }, () => s.hit('/2026/12/d.html', { visitor })));
    assert.equal(r.filter((x) => x.counted).length, 1);
  });
  test('ignores bots, unknown posts, junk paths and other origins', async () => {
    assert.equal((await s.hit('/2026/12/b.html', { ua: 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)' })).counted, false);
    assert.equal((await s.hit('/2026/12/nope.html')).counted, false);
    assert.equal((await s.hit('/wp-admin')).counted, false);
    assert.equal((await s.hit('/2026/12/b.html', { origin: 'https://evil.example' })).status, 403);
    assert.equal((await s.views.counts(['/2026/12/b.html']))['/2026/12/b.html'], 0);
  });
  test('cycling visitor ids from one IP is capped', async () => {
    let n = 0;
    for (let i = 0; i < 40; i++) n += (await s.hit('/2026/12/c.html', { ip: '10.9.9.9' })).counted ? 1 : 0;
    assert.equal(n, s.cfg.viewIpCap);
  });
  test('home page counts towards the site only', async () => {
    const before = await s.views.total();
    assert.equal((await s.hit('/')).total, before + 1);
  });
  test('a post published in Blogger moments ago is picked up on first view', async () => {
    await s.db.run("DELETE FROM limits WHERE k = 'quick-sync'");
    s.blogger.posts = new Map([...s.blogger.posts].reverse());
    s.blogger.addLive('New', ['रांची'], 'fresh');
    s.blogger.posts = new Map([...s.blogger.posts].reverse());
    assert.equal((await s.hit('/2026/12/fresh.html')).counted, true);
  });
  test('responses are readable from the news site only, and never cached', async () => {
    const r = await s.client().get('/api/public/views?paths=/2026/12/a.html,/x', undefined, { origin: SITE });
    assert.equal(r.headers.get('access-control-allow-origin'), SITE);
    assert.equal(r.headers.get('cache-control'), 'no-store');
    assert.equal(r.data.posts['/2026/12/a.html'], 3);
    assert.equal((await s.client().get('/api/public/views', undefined, { origin: 'https://evil.example' })).headers.get('access-control-allow-origin'), null);
  });
  test('reports by period', async () => {
    const ed = await s.user('editor', 'ved');
    await s.db.run("UPDATE view_daily SET day = '2020-01-01' WHERE post_id = (SELECT id FROM posts WHERE path = '/2026/12/c.html')");
    const today = (await ed.get('/api/analytics?range=today')).data;
    assert.ok(!today.top.some((p) => p.path === '/2026/12/c.html'));
    const all = (await ed.get('/api/analytics?range=all')).data;
    assert.equal(all.top[0].path, '/2026/12/c.html');
    assert.ok(all.byDistrict.length && all.byCategory.length && all.byReporter.length);
  });
});

describe('accounts', () => {
  let s; let ed; let admin;
  before(async () => { s = await start(); ed = await s.user('editor', 'editor'); admin = await s.user('admin', 'admin'); });
  after(() => s.stop());
  const reg = { name: 'राम', email: 'Ram@Example.com', mobile: '+91 98765 43210', district: 'पलामू', password: 'longenough', show_public: true };

  test('registration needs approval, then email and mobile both log in', async () => {
    const c = s.client();
    assert.equal((await c.post('/api/auth/register', reg)).status, 201);
    assert.equal((await c.post('/api/auth/register', { ...reg, email: 'x@y.com' })).status, 409, 'duplicate mobile');
    assert.equal((await c.post('/api/auth/login', { identifier: '9876543210', password: 'longenough' })).status, 403);
    const { id } = (await ed.get('/api/people?status=pending')).data.items[0];
    assert.equal((await ed.post(`/api/people/${id}/status`, { status: 'active' })).status, 200);
    assert.equal((await c.post('/api/auth/login', { identifier: '09876543210', password: 'longenough' })).status, 200);
    assert.equal((await c.post('/api/auth/login', { identifier: 'ram@example.com', password: 'longenough' })).status, 200);
    assert.equal((await c.get('/api/auth/me')).data.user.password_hash, undefined);
    assert.equal((await s.client().get('/api/public/reporters')).data.items[0].name, 'राम');
    await ed.post(`/api/people/${id}/status`, { status: 'suspended' });
    assert.equal((await c.get('/api/articles')).status, 401, 'suspension ends the session at once');
    assert.equal((await s.client().get('/api/public/reporters')).data.items.length, 0);
    assert.equal((await s.client().get(`/r/${id}`)).status, 404);
  });
  test('registering cannot grant a role', async () => {
    await s.client().post('/api/auth/register', { ...reg, email: 'h@h.com', mobile: '9000000001', role: 'admin', status: 'active' });
    const u = await s.db.get("SELECT * FROM users WHERE email = 'h@h.com'");
    assert.deepEqual([u.role, u.status], ['reporter', 'pending']);
  });
  test('reporters are refused every editor endpoint', async () => {
    const r = await s.user('reporter', 'plain');
    for (const p of ['people', 'people.csv', 'people/1', 'notifications', 'analytics', 'audit', 'dashboard', 'settings']) assert.equal((await r.get(`/api/${p}`)).status, 403, p);
    for (const p of ['people', `people/${r.id}/status`, `people/${r.id}/reset-password`, 'notifications', 'articles/1/action']) assert.equal((await r.post(`/api/${p}`, {})).status, 403, p);
    assert.equal((await s.client().get('/api/articles')).status, 401);
  });
  test('editors cannot touch editor or admin accounts', async () => {
    assert.equal((await ed.post(`/api/people/${admin.id}/reset-password`, {})).status, 403);
    assert.equal((await ed.post('/api/people', { name: 'x', email: 'n@n.com', role: 'admin' })).status, 403);
    assert.equal((await ed.get('/api/settings')).status, 403);
    assert.equal((await admin.post('/api/people', { name: 'नया संपादक', email: 'n@n.com', role: 'editor' })).status, 201);
  });
  test('an account made by an editor must change its temporary password', async () => {
    const { password } = (await ed.post('/api/people', { name: 'श्याम', mobile: '9111111111' })).data;
    const c = s.client();
    assert.equal((await c.post('/api/auth/login', { identifier: '9111111111', password })).status, 200);
    assert.equal((await c.get('/api/articles')).status, 403);
    assert.equal((await c.post('/api/auth/password', { current: password, password: 'my-new-pass' })).status, 200);
    assert.equal((await c.get('/api/articles')).status, 200);
  });
  test('password reset link works once and ends other sessions', async () => {
    const r = await s.user('reporter', 'forgetful');
    assert.deepEqual((await s.client().post('/api/auth/forgot', { identifier: 'nobody@example.com' })).data, { ok: true });
    assert.deepEqual((await s.client().post('/api/auth/forgot', { identifier: 'forgetful@example.com' })).data, { ok: true });
    const token = /reset\/([\w-]+)/.exec(s.mails.at(-1).text)[1];
    assert.equal((await s.client().post('/api/auth/reset', { token, password: 'brand-new-1' })).status, 200);
    assert.equal((await s.client().post('/api/auth/reset', { token, password: 'brand-new-2' })).status, 400);
    assert.equal((await r.get('/api/articles')).status, 401);
  });
  test('OTP login, with five guesses at most', async () => {
    await s.user('reporter', 'otp');
    const c = s.client();
    const identifier = 'otp@example.com';
    await c.post('/api/auth/otp/request', { identifier });
    const code = /(\d{6})/.exec(s.mails.at(-1).text)[1];
    assert.equal((await c.post('/api/auth/otp/verify', { identifier, code })).status, 200);
    await c.post('/api/auth/otp/request', { identifier });
    const code2 = /(\d{6})/.exec(s.mails.at(-1).text)[1];
    const wrong = code2 === '000000' ? '111111' : '000000';
    for (let i = 0; i < 5; i++) assert.equal((await c.post('/api/auth/otp/verify', { identifier, code: wrong })).status, 401);
    assert.equal((await c.post('/api/auth/otp/verify', { identifier, code: code2 })).status, 401);
  });
  test('password guessing is throttled', async () => {
    await s.user('reporter', 'victim');
    const c = s.client();
    let last;
    for (let i = 0; i < 9; i++) last = await c.post('/api/auth/login', { identifier: 'victim@example.com', password: `wrong${i}` });
    assert.equal(last.status, 429);
  });
  test('cross-site requests are refused', async () => {
    assert.equal((await ed.post('/api/people', { name: 'x', email: 'c@c.com' }, { origin: 'https://evil.example' })).status, 403);
  });
  test('changing a login name needs the password', async () => {
    const r = await s.user('reporter', 'mover');
    const p = { name: 'mover', email: 'moved@example.com', district: 'पलामू' };
    assert.equal((await r.put('/api/profile', p)).status, 400);
    assert.equal((await r.put('/api/profile', { ...p, current: 'password1' })).data.user.email, 'moved@example.com');
  });
  test('CSV opens in Excel and cannot carry formulas', async () => {
    await s.user('reporter', '=HYPERLINK("http://evil")', { email: 'csv@example.com' });
    const r = await fetch(`${s.base}/api/people.csv`).then((x) => x.status);
    assert.equal(r, 401);
    const { data } = await ed.get('/api/people.csv');
    assert.ok(data.includes('"\'=HYPERLINK(""http://evil"")"'));
  });
});

describe('editorial workflow', () => {
  let s; let ed; let rep; let other;
  before(async () => { s = await start(); ed = await s.user('editor', 'editor'); rep = await s.user('reporter', 'reporter'); other = await s.user('reporter', 'other'); });
  after(() => s.stop());
  const submit = async (o) => { const { id } = (await rep.post('/api/articles', story(o))).data.article; return (await rep.post(`/api/articles/${id}/submit`, {})).data.article; };
  const act = (a, action, extra) => ed.post(`/api/articles/${a.id}/action`, { action, version: a.version, ...extra });

  test('draft, submit, revisions, resubmit, publish', async () => {
    let r = await rep.post('/api/articles', story({ title: '' }));
    assert.equal(r.status, 201);
    let a = r.data.article;
    assert.equal((await ed.get(`/api/articles/${a.id}`)).status, 404, 'drafts are private');
    assert.equal((await other.get(`/api/articles/${a.id}`)).status, 404);
    assert.equal((await rep.post(`/api/articles/${a.id}/submit`, {})).status, 400, 'a headline is required');
    a = (await rep.put(`/api/articles/${a.id}`, { ...story(), version: a.version, breaking: true, slug: 'sneaky' })).data.article;
    assert.deepEqual([a.breaking, a.slug], [0, ''], 'reporters cannot set editor fields');
    a = (await rep.post(`/api/articles/${a.id}/submit`, {})).data.article;
    assert.equal(a.status, 'pending');
    assert.equal((await rep.put(`/api/articles/${a.id}`, { ...story(), version: a.version })).status, 403, 'locked while under review');
    assert.equal((await rep.post(`/api/articles/${a.id}/action`, { action: 'publish', version: a.version })).status, 403);
    assert.equal((await act(a, 'revisions')).status, 400, 'feedback is required');
    a = (await act(a, 'revisions', { note: 'फोटो जोड़ें' })).data.article;
    assert.equal((await rep.get('/api/articles')).data.items.find((x) => x.id === a.id).editor_note, 'फोटो जोड़ें');
    a = (await rep.post(`/api/articles/${a.id}/submit`, {})).data.article;
    a = (await ed.put(`/api/articles/${a.id}`, { ...story({ title: 'संपादित शीर्षक' }), slug: 'Garhwa Road Accident!', tags: 'सड़क, NH-39', breaking: true, version: a.version })).data.article;
    r = await act(a, 'publish');
    assert.equal(r.status, 200, JSON.stringify(r.data));
    a = r.data.article;
    assert.equal(a.url, `${SITE}/2026/12/garhwa-road-accident.html`);
    const live = s.blogger.posts.get(a.blogger_id);
    assert.equal(live.title, 'संपादित शीर्षक');
    assert.deepEqual(live.labels.map((l) => l.normalize('NFC')), ['गढ़वा', 'अपराध', 'सड़क', 'NH-39'].map((l) => l.normalize('NFC')));
    assert.ok(live.content.includes(`<a href="${s.cfg.publicUrl}/r/${rep.id}">reporter</a>`));
    assert.equal((await s.client().get('/api/public/breaking')).data.items[0].title, 'संपादित शीर्षक');
    await s.hit('/2026/12/garhwa-road-accident.html');
    assert.equal((await rep.get('/api/articles')).data.items[0].views, 1);
    assert.deepEqual((({ submitted, published, approval, views }) => ({ submitted, published, approval, views }))((await rep.get('/api/my/stats')).data), { submitted: 1, published: 1, approval: 100, views: 1 });
    assert.deepEqual(r.data.trail.map((t) => t.action), ['created', 'edited', 'submitted', 'revisions_requested', 'resubmitted', 'edited', 'published', 'push_sent']);
    const page = (await s.client().get(`/r/${rep.id}`)).data;
    assert.ok(page.includes('संपादित शीर्षक'));
  });
  test('editing a live story updates the site; taking it down removes it', async () => {
    let a = (await act(await submit(), 'publish')).data.article;
    a = (await ed.put(`/api/articles/${a.id}`, { ...story({ title: 'सुधरा हुआ' }), version: a.version })).data.article;
    assert.equal(s.blogger.posts.get(a.blogger_id).title, 'सुधरा हुआ');
    a = (await act(a, 'archive')).data.article;
    assert.equal(a.status, 'archived');
    assert.equal(s.blogger.posts.get(a.blogger_id).status, 'DRAFT');
    a = (await act(a, 'publish')).data.article;
    assert.equal(s.blogger.posts.get(a.blogger_id).status, 'LIVE');
  });
  for (const step of ['POST new', 'POST publish', 'PATCH post']) {
    test(`a failure at "${step}" is reported and a retry never duplicates the post`, async () => {
      const a = await submit();
      const ready = (await ed.put(`/api/articles/${a.id}`, { ...story({ title: `विफल ${step}` }), slug: `retry-${step}`, version: a.version })).data.article;
      const count = s.blogger.posts.size;
      s.blogger.fail = step;
      assert.equal((await act(ready, 'publish')).status, 502);
      const cur = (await ed.get(`/api/articles/${a.id}`)).data.article;
      assert.equal(cur.status, 'pending');
      assert.match(cur.publish_error, /backend error/);
      s.blogger.fail = null;
      const done = (await act(cur, 'publish')).data.article;
      assert.equal(done.status, 'published');
      assert.equal(s.blogger.posts.size, count + 1);
      assert.equal(s.blogger.posts.get(done.blogger_id).title, `विफल ${step}`);
    });
  }
  test('two editors: the second, stale save is refused', async () => {
    const a = await submit();
    assert.equal((await ed.put(`/api/articles/${a.id}`, { ...story({ title: 'पहला' }), version: a.version })).status, 200);
    assert.equal((await ed.put(`/api/articles/${a.id}`, { ...story({ title: 'दूसरा' }), version: a.version })).status, 409);
    assert.equal((await act(a, 'publish')).status, 409);
  });
  test('double-clicking publish creates one post', async () => {
    const a = await submit();
    const count = s.blogger.posts.size;
    const r = await Promise.all([act(a, 'publish'), act(a, 'publish')]);
    assert.deepEqual(r.map((x) => x.status).sort(), [200, 409]);
    assert.equal(s.blogger.posts.size, count + 1);
  });
  test('scheduled stories publish when due and back off on failure', async () => {
    let a = await submit();
    assert.equal((await act(a, 'schedule', { scheduled_at: Date.now() - 1 })).status, 400);
    a = (await act(a, 'schedule', { scheduled_at: Date.now() + 60_000 })).data.article;
    await s.news.runSchedule();
    assert.equal((await s.news.get(a.id)).status, 'scheduled');
    s.blogger.fail = 'POST new';
    await s.news.runSchedule(Date.now() + 61_000);
    assert.equal((await s.news.get(a.id)).status, 'scheduled');
    assert.equal((await s.news.get(a.id)).attempts, 1);
    s.blogger.fail = null;
    await s.news.runSchedule(Date.now() + 62_000);
    assert.equal((await s.news.get(a.id)).status, 'scheduled', 'waits before retrying');
    await s.news.runSchedule(Date.now() + 3600_000);
    assert.equal((await s.news.get(a.id)).status, 'published');
  });
  test('two instances running the schedule publish a due story once', async () => {
    const a = await submit();
    await act(a, 'schedule', { scheduled_at: Date.now() + 60_000 });
    const count = s.blogger.posts.size;
    await Promise.all([s.news.runSchedule(Date.now() + 61_000), s.news.runSchedule(Date.now() + 61_000)]);
    assert.equal((await s.news.get(a.id)).status, 'published');
    assert.equal(s.blogger.posts.size, count + 1);
  });
  test('queue filters', async () => {
    const q = async (x) => (await ed.get(`/api/articles?${new URLSearchParams(x)}`)).data;
    assert.ok((await q({ status: 'published', district: 'गढ़वा', category: 'अपराध', reporter: rep.id })).total > 0);
    assert.equal((await q({ district: 'रांची' })).total, 0);
    assert.equal((await q({ to: '2020-01-01' })).total, 0);
    assert.equal((await q({ from: 'junk' })).status, undefined);
  });
  test('stored HTML is cleaned', async () => {
    const { article: a } = (await rep.post('/api/articles', story({ body: '<div onclick="x()">ठीक<script>alert(1)</script></div><img src=x onerror=alert(1)><a href="javascript:alert(1)">l</a><iframe src="https://evil.example"></iframe><iframe src="https://www.youtube.com/embed/abc"></iframe>' }))).data;
    assert.ok(!/script|onclick|onerror|evil/.test(a.body), a.body);
    assert.ok(a.body.includes('youtube.com/embed/abc'));
  });
  test('uploads are re-encoded without location data; non-images are refused', async () => {
    const png = await sharp({ create: { width: 2400, height: 100, channels: 3, background: 'red' } }).withExif({ IFD3: { GPSLatitudeRef: 'N' } }).png().toBuffer();
    const r = await rep.post('/api/upload', png);
    assert.equal(r.status, 201);
    const file = await fetch(s.base + new URL(r.data.url).pathname);
    const meta = await sharp(Buffer.from(await file.arrayBuffer())).metadata();
    assert.deepEqual([meta.format, meta.width, meta.exif], ['jpeg', 1600, undefined]);
    assert.equal((await rep.post('/api/upload', Buffer.from('<svg onload="alert(1)"/>'))).status, 400);
    assert.equal((await rep.post('/api/articles', story({ image: 'https://evil.example/x.jpg' }))).status, 400);
    assert.equal((await rep.post('/api/articles', story({ image: r.data.url }))).status, 201);
  });
});

describe('push', () => {
  let s; let ed;
  const sent = () => s.pushed.splice(0).map((p) => p.endpoint.split('/').pop()).sort();
  before(async () => {
    s = await start();
    ed = await s.user('editor', 'editor');
    const sub = (name, districts = [], categories = []) => s.client().post('/api/push/subscribe', { subscription: s.subscription(name), districts, categories });
    assert.equal((await sub('all')).status, 200);
    await sub('garhwa', ['गढ़वा']); await sub('ranchi', ['रांची']); await sub('sport', [], ['खेल']); await sub('gone');
  });
  after(() => s.stop());

  test('only real push services can be registered', async () => {
    for (const endpoint of ['http://fcm.googleapis.com/x', 'https://169.254.169.254/', 'https://fcm.googleapis.com.evil.example/x', 'https://localhost/']) {
      assert.equal((await s.client().post('/api/push/subscribe', { subscription: { ...s.subscription('x'), endpoint } })).status, 400, endpoint);
    }
  });
  test('broadcast by audience; dead subscriptions are dropped', async () => {
    const send = async (audience) => { const r = await ed.post('/api/notifications', { title: 'T', url: `${SITE}/x`, audience }); await s.settle(); assert.equal(r.status, 201); return sent(); };
    assert.deepEqual(await send({ type: 'all' }), ['all', 'garhwa', 'ranchi', 'sport']);
    assert.equal((await ed.get('/api/notifications')).data.subscribers, 4);
    assert.deepEqual(await send({ type: 'district', value: 'रांची' }), ['all', 'ranchi', 'sport']);
    assert.deepEqual(await send({ type: 'category', value: 'खेल' }), ['all', 'garhwa', 'ranchi', 'sport']);
    assert.equal((await ed.post('/api/notifications', { title: 'T', url: 'javascript:alert(1)' })).status, 400);
  });
  test('publishing pushes once to matching readers, and only when ticked', async () => {
    const make = async (on) => {
      let a = (await ed.post('/api/articles', story({ push_on_publish: on }))).data.article;
      a = (await ed.post(`/api/articles/${a.id}/submit`, {})).data.article;
      a = (await ed.post(`/api/articles/${a.id}/action`, { action: 'publish', version: a.version })).data.article;
      await s.settle();
      return a;
    };
    await make(false);
    assert.deepEqual(sent(), []);
    let a = await make(true);
    assert.deepEqual(sent(), ['all', 'garhwa']);
    a = (await ed.post(`/api/articles/${a.id}/action`, { action: 'archive', version: a.version })).data.article;
    await ed.post(`/api/articles/${a.id}/action`, { action: 'publish', version: a.version });
    await s.settle();
    assert.deepEqual(sent(), [], 'no second push');
  });
  test('parallel server instances never send the same notification twice', async () => {
    await ed.post('/api/notifications', { title: 'P' });
    const twin = new Push(s.db, s.cfg, s.push.send, () => {});
    await Promise.all([s.settle(), twin.drain(), new Push(s.db, s.cfg, s.push.send, () => {}).drain()]);
    assert.deepEqual(sent(), ['all', 'garhwa', 'ranchi', 'sport']);
  });
  test('delivery and click counts', async () => {
    await ed.post('/api/notifications', { title: 'T' });
    await s.settle();
    const [p] = s.pushed.splice(0);
    for (const type of ['delivered', 'clicked', 'clicked']) await s.client().post('/api/push/event', { n: p.n, s: p.s, type });
    await s.client().post('/api/push/event', { n: p.n, s: 'forged', type: 'clicked' });
    const [n] = (await ed.get('/api/notifications')).data.history;
    assert.deepEqual([n.recipients, n.sent, n.delivered, n.clicked], [4, 4, 1, 1]);
  });
  test('a rotated subscription keeps its preferences', async () => {
    await s.client().post('/api/push/rotate', { old: s.subscription('ranchi').endpoint, subscription: s.subscription('ranchi2') });
    assert.deepEqual((await s.push.prefs(s.subscription('ranchi2').endpoint)).districts, ['रांची']);
    assert.equal((await s.push.prefs(s.subscription('ranchi').endpoint)).subscribed, false);
  });
});

describe('Vercel', () => {
  let s;
  const saved = [];
  before(async () => {
    s = await start({ VERCEL: '1', VERCEL_URL: 'app-abc.vercel.app', VERCEL_PROJECT_PRODUCTION_URL: 'app.vercel.app', PUBLIC_URL: '', TRUST_PROXY: '',
      BLOB_READ_WRITE_TOKEN: 't', ADMIN_EMAIL: 'boss@example.com ', ADMIN_PASSWORD: 'first-password' },
    { blobPut: async (name) => { saved.push(name); return { url: `https://x.public.blob.vercel-storage.com/${name}` }; } });
  });
  after(() => s.stop());

  test('first admin comes from the environment and must change the password', async () => {
    const c = s.client();
    const h = { origin: 'https://app-abc.vercel.app' };
    const r = await c.post('/api/auth/login', { identifier: 'boss@example.com', password: 'first-password' }, h);
    assert.equal(r.status, 200, 'login works on the deployment address too');
    assert.equal(r.data.user.must_change, 1);
    assert.match(r.headers.get('set-cookie'), /Secure/);
    assert.equal((await c.post('/api/auth/logout', {}, { origin: 'https://evil.vercel.app' })).status, 403);
  });
  test('photos go to Blob and nothing else is accepted as a photo', async () => {
    const r = await s.user('reporter', 'photo');
    const png = await sharp({ create: { width: 10, height: 10, channels: 3, background: 'red' } }).png().toBuffer();
    const { data } = await r.post('/api/upload', png);
    assert.equal(data.url, `https://x.public.blob.vercel-storage.com/${saved[0]}`);
    assert.equal((await r.post('/api/articles', story({ image: data.url }))).status, 201);
    assert.equal((await r.post('/api/articles', story({ image: 'https://other.public.blob.vercel-storage.com/media/x.jpg' }))).status, 400);
  });
  test('ordinary traffic publishes scheduled stories, with no timers', async () => {
    const ed = await s.user('editor', 'sched');
    let a = (await ed.post('/api/articles', story())).data.article;
    a = (await ed.post(`/api/articles/${a.id}/submit`, {})).data.article;
    await ed.post(`/api/articles/${a.id}/action`, { action: 'schedule', scheduled_at: Date.now() + 1000, version: a.version });
    await s.db.run('UPDATE articles SET next_attempt_at = 1 WHERE id = ?', a.id);
    await s.settle();
    await s.db.run("DELETE FROM limits WHERE k LIKE 'tick|%'");
    assert.equal((await s.client().get('/api/cron')).status, 200);
    assert.equal((await s.news.get(a.id)).status, 'published');
  });
});

test('every dependency loads where require() of ES modules is off, as on some serverless hosts', () => {
  const { execFileSync } = require('node:child_process');
  execFileSync(process.execPath, ['--no-experimental-require-module', '-e', "require('./src/app'); require('./src/html').loadSanitizer().catch(() => process.exit(1)); require('@vercel/functions'); require('@vercel/blob'); require('@libsql/client/web')"],
    { cwd: require('node:path').join(__dirname, '..'), stdio: 'pipe' });
});
