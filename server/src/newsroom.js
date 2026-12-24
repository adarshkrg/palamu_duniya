'use strict';
const { HttpError, str } = require('./util');
const { audit, getSetting } = require('./db');
const { asDistrict, asCategory } = require('./constants');
const { cleanBody, plainText, renderPost } = require('./html');

const isEditor = (u) => u.role === 'editor' || u.role === 'admin';
const BREAKING_MS = 24 * 3600_000;
const MAX_ATTEMPTS = 5;

// action -> statuses it may start from
const FROM = {
  publish: ['pending', 'scheduled', 'revisions', 'rejected', 'archived'],
  schedule: ['pending', 'scheduled', 'revisions', 'rejected', 'archived'],
  revisions: ['pending', 'scheduled'],
  reject: ['pending', 'scheduled', 'revisions'],
  archive: ['pending', 'scheduled', 'revisions', 'rejected', 'published'],
};

class Newsroom {
  constructor({ db, cfg, blogger, push, views }) {
    Object.assign(this, { db, cfg, blogger, push, views });
    this.busy = new Set();
  }

  get(id) {
    const a = this.db.prepare(`SELECT a.*, u.name AS author_name, u.role AS author_role, COALESCE(p.baseline_views + p.views, 0) AS views
      FROM articles a JOIN users u ON u.id = a.author_id LEFT JOIN posts p ON p.article_id = a.id WHERE a.id = ?`).get(Number(id));
    if (!a) throw new HttpError(404, 'खबर नहीं मिली।');
    return a;
  }
  /** Loads an article the user may see. Drafts are private to their author. */
  view(user, id) {
    const a = this.get(id);
    if (a.author_id !== user.id && (!isEditor(user) || a.status === 'draft')) throw new HttpError(404, 'खबर नहीं मिली।');
    return a;
  }
  canEdit(user, a) {
    if (isEditor(user)) return a.status !== 'draft' || a.author_id === user.id;
    return a.author_id === user.id && ['draft', 'revisions'].includes(a.status);
  }

  fields(user, b) {
    const f = {
      title: str(b.title, 300), summary: str(b.summary, 600), body: cleanBody(b.body),
      district: asDistrict(b.district) || '', category: asCategory(b.category) || '',
      image: this.ownImage(b.image),
    };
    if (f.body.length > 500_000) throw new HttpError(413, 'खबर बहुत लंबी है।');
    if (isEditor(user)) {
      f.tags = [...new Set(str(b.tags, 300).split(',').map((t) => t.trim()).filter(Boolean))].slice(0, 10).join(', ');
      f.slug = str(b.slug, 120).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
      f.breaking = b.breaking ? 1 : 0;
      if (b.push_on_publish !== undefined) f.push_on_publish = b.push_on_publish ? 1 : 0;
    }
    return f;
  }
  ownImage(v) {
    const s = str(v, 300);
    if (s && !(s.startsWith(`${this.cfg.publicUrl}/media/`) && /^[\w-]+\.jpg$/.test(s.slice(`${this.cfg.publicUrl}/media/`.length)))) {
      throw new HttpError(400, 'फोटो पोर्टल से ही अपलोड करें।');
    }
    return s;
  }

  create(user, body) {
    const f = this.fields(user, body);
    if (isEditor(user) && body.push_on_publish === undefined) f.push_on_publish = getSetting(this.db, 'auto_push') === '1' ? 1 : 0;
    else if (!isEditor(user)) f.push_on_publish = getSetting(this.db, 'auto_push') === '1' ? 1 : 0;
    const now = Date.now();
    const row = { ...f, author_id: user.id, created_at: now, updated_at: now };
    const cols = Object.keys(row);
    const id = Number(this.db.prepare(`INSERT INTO articles (${cols.join(', ')}) VALUES (${cols.map((c) => `@${c}`).join(', ')})`).run(row).lastInsertRowid);
    audit(this.db, user, 'created', { articleId: id });
    return this.get(id);
  }

  async save(user, id, body) {
    const a = this.view(user, id);
    if (!this.canEdit(user, a)) throw new HttpError(403, 'यह खबर अब संपादित नहीं की जा सकती।');
    return this.locked(a.id, async () => {
      const f = this.fields(user, body);
      if (a.status === 'published' || a.status === 'scheduled') this.requireComplete({ ...a, ...f });
      if (a.blogger_id) delete f.slug; // the permalink is fixed once Blogger has the post
      if (a.status === 'published' && 'breaking' in f && f.breaking !== a.breaking) {
        f.breaking_until = f.breaking ? Date.now() + BREAKING_MS : null;
      }
      const changed = Object.keys(f).filter((k) => k !== 'breaking_until' && f[k] !== a[k]);
      if (!changed.length) return a;
      const r = this.db.prepare(`UPDATE articles SET ${Object.keys(f).map((k) => `${k} = @${k}`).join(', ')},
        version = version + 1, updated_at = @now WHERE id = @id AND version = @version`)
        .run({ ...f, now: Date.now(), id: a.id, version: Number(body.version) });
      if (!r.changes) throw new HttpError(409, 'यह खबर किसी और ने बदल दी है। पेज दोबारा खोलें।');
      audit(this.db, user, 'edited', { articleId: a.id, detail: changed.join(', ') });
      const saved = this.get(a.id);
      if (a.status === 'published') {
        try {
          await this.blogger.patch(a.blogger_id, this.bloggerPost(saved));
          this.setError(a.id, '');
        } catch (e) {
          this.setError(a.id, e.message);
          throw new HttpError(502, `बदलाव यहाँ सेव हुए, पर वेबसाइट पर नहीं पहुँचे: ${e.message}`);
        }
        this.recordPost(saved);
      }
      return this.get(a.id);
    });
  }

  remove(user, id) {
    const a = this.view(user, id);
    if (a.author_id !== user.id || a.status !== 'draft' || a.submitted_at) throw new HttpError(403, 'केवल अपना ड्राफ्ट हटाया जा सकता है।');
    this.db.prepare('DELETE FROM articles WHERE id = ?').run(a.id);
    audit(this.db, user, 'deleted_draft', { detail: a.title });
  }

  requireComplete(a) {
    const miss = [];
    if (!a.title) miss.push('शीर्षक');
    if (!plainText(a.body)) miss.push('खबर');
    if (!a.district) miss.push('जिला');
    if (!a.category) miss.push('श्रेणी');
    if (miss.length) throw new HttpError(400, `ये भरना ज़रूरी है: ${miss.join(', ')}`);
  }

  submit(user, id) {
    const a = this.view(user, id);
    if (a.author_id !== user.id || !['draft', 'revisions'].includes(a.status)) throw new HttpError(409, 'यह खबर अभी जमा नहीं की जा सकती।');
    this.requireComplete(a);
    const now = Date.now();
    this.db.prepare("UPDATE articles SET status = 'pending', submitted_at = COALESCE(submitted_at, ?), updated_at = ?, version = version + 1 WHERE id = ?").run(now, now, a.id);
    audit(this.db, user, a.status === 'revisions' ? 'resubmitted' : 'submitted', { articleId: a.id });
    return this.get(a.id);
  }

  async act(user, id, { action, note, scheduled_at: at, version }) {
    const a = this.view(user, id);
    if (!Object.hasOwn(FROM, action)) throw new HttpError(400, 'अमान्य कार्रवाई।');
    if (!FROM[action].includes(a.status)) throw new HttpError(409, 'इस स्थिति में यह कार्रवाई संभव नहीं है।');
    if (Number(version) !== a.version) throw new HttpError(409, 'यह खबर किसी और ने बदल दी है। पेज दोबारा खोलें।');
    const msg = str(note, 2000);
    return this.locked(a.id, async () => {
      if (action === 'publish') { await this.publish(a.id, user); return this.get(a.id); }
      if (action === 'schedule') {
        this.requireComplete(a);
        if (!this.blogger.configured) throw new HttpError(503, 'Blogger कनेक्ट नहीं है, इसलिए शेड्यूल नहीं हो सकता।');
        const t = Number(at);
        if (!(t > Date.now()) || t > Date.now() + 366 * 86400_000) throw new HttpError(400, 'आगे का सही समय चुनें।');
        this.move(a, user, 'scheduled', { scheduled_at: t, next_attempt_at: t, attempts: 0, publish_error: '' });
        audit(this.db, user, 'scheduled', { articleId: a.id, detail: new Date(t).toISOString() });
        return this.get(a.id);
      }
      if (action === 'revisions' && !msg) throw new HttpError(400, 'संवाददाता के लिए टिप्पणी लिखें।');
      // Anything that reached the website must come off it first.
      if (a.blogger_id) await this.takeDown(a);
      const to = { revisions: 'revisions', reject: 'rejected', archive: 'archived' }[action];
      this.move(a, user, to, { editor_note: msg || a.editor_note, scheduled_at: null, breaking_until: null });
      audit(this.db, user, { revisions: 'revisions_requested', reject: 'rejected', archive: 'archived' }[action], { articleId: a.id, detail: msg });
      return this.get(a.id);
    });
  }

  move(a, user, status, extra = {}) {
    const f = { status, reviewed_by: user?.id ?? a.reviewed_by, updated_at: Date.now(), ...extra };
    this.db.prepare(`UPDATE articles SET ${Object.keys(f).map((k) => `${k} = @${k}`).join(', ')}, version = version + 1 WHERE id = @id`).run({ ...f, id: a.id });
  }
  setError(id, msg) { this.db.prepare('UPDATE articles SET publish_error = ? WHERE id = ?').run(String(msg).slice(0, 500), id); }

  async locked(id, fn) {
    if (this.busy.has(id)) throw new HttpError(409, 'इस खबर पर पहले से काम चल रहा है। थोड़ी देर बाद कोशिश करें।');
    this.busy.add(id);
    try { return await fn(); } finally { this.busy.delete(id); }
  }

  bloggerPost(a) {
    const author = this.db.prepare('SELECT * FROM users WHERE id = ?').get(a.author_id);
    return {
      title: a.title,
      content: renderPost(a, author, this.cfg),
      labels: [...new Set([a.district, a.category, ...a.tags.split(',').map((t) => t.trim())].filter(Boolean))],
    };
  }
  recordPost(a) {
    this.views.upsertPost({
      path: new URL(a.url).pathname, title: a.title, image: a.image, district: a.district, category: a.category,
      publishedAt: a.published_at, articleId: a.id,
    });
  }

  /**
   * Publishes to Blogger. Each step is recorded before the next, so a retry after a
   * failure picks up where it stopped rather than creating a second post.
   */
  async publish(id, user) {
    let a = this.get(id);
    this.requireComplete(a);
    if (!this.blogger.configured) throw new HttpError(503, 'Blogger कनेक्ट नहीं है। सर्वर पर BLOGGER_* सेटिंग्स भरें।');
    const post = this.bloggerPost(a);
    try {
      let bid = a.blogger_id;
      const resumed = Boolean(bid);
      if (!bid) {
        // Blogger builds the permalink from the title, and Hindi titles give "blog-post_12.html".
        // Publishing under the English slug and then renaming keeps a readable URL.
        const draft = await this.blogger.createDraft({ ...post, title: a.slug.replace(/-/g, ' ') || post.title });
        bid = draft.id;
        this.db.prepare('UPDATE articles SET blogger_id = ? WHERE id = ?').run(bid, a.id);
      }
      let live = resumed ? await this.blogger.get(bid) : null;
      if (live?.status !== 'LIVE') live = await this.blogger.publish(bid);
      const url = this.cfg.siteUrl + new URL(live.url).pathname;
      this.db.prepare('UPDATE articles SET url = ? WHERE id = ?').run(url, a.id);
      if (resumed || a.slug) await this.blogger.patch(bid, post);
    } catch (e) {
      this.setError(a.id, e.message);
      throw new HttpError(502, `प्रकाशन विफल: ${e.message}`);
    }
    const now = Date.now();
    this.move(a, user, 'published', {
      published_at: a.published_at || now, submitted_at: a.submitted_at || now, scheduled_at: null, publish_error: '',
      breaking_until: a.breaking ? now + BREAKING_MS : null,
    });
    a = this.get(a.id);
    this.recordPost(a);
    audit(this.db, user, 'published', { articleId: a.id, detail: a.url });
    // One automatic push per story, even if it is archived and published again.
    if (a.push_on_publish && !a.notification_id && this.push.enabled) {
      const nid = this.push.create({
        title: a.breaking ? `⚡ ${a.title}` : a.title, body: a.summary.slice(0, 180), image: a.image, url: a.url,
        audience: { type: 'match', district: a.district, category: a.category }, articleId: a.id, userId: user?.id ?? a.reviewed_by,
      });
      this.db.prepare('UPDATE articles SET notification_id = ? WHERE id = ?').run(nid, a.id);
      audit(this.db, user, 'push_sent', { articleId: a.id });
    }
  }

  async takeDown(a) {
    try {
      const live = await this.blogger.get(a.blogger_id);
      if (live.status === 'LIVE') await this.blogger.revert(a.blogger_id);
    } catch (e) { throw new HttpError(502, `वेबसाइट से नहीं हटी: ${e.message}`); }
    this.db.prepare('UPDATE posts SET live = 0 WHERE article_id = ?').run(a.id);
  }

  /** Called on a timer: publishes due stories, backing off on failure. */
  async runSchedule(now = Date.now()) {
    const due = this.db.prepare("SELECT id FROM articles WHERE status = 'scheduled' AND next_attempt_at <= ? ORDER BY scheduled_at").all(now);
    for (const { id } of due) {
      if (this.busy.has(id)) continue;
      await this.locked(id, async () => {
        if (this.get(id).status !== 'scheduled') return;
        await this.publish(id, null);
      }).catch((e) => {
        const n = this.get(id).attempts + 1;
        this.setError(id, e.message);
        if (n >= MAX_ATTEMPTS) {
          this.move(this.get(id), null, 'pending', { attempts: n, scheduled_at: null });
          audit(this.db, null, 'schedule_failed', { articleId: id, detail: e.message });
        } else {
          this.db.prepare('UPDATE articles SET attempts = ?, next_attempt_at = ? WHERE id = ?').run(n, now + 60_000 * 2 ** n, id);
        }
      });
    }
  }

  list(user, q) {
    const where = [];
    const arg = {};
    if (q.scope === 'mine' || !isEditor(user)) { where.push('a.author_id = @me'); arg.me = user.id; } else where.push("a.status <> 'draft'");
    for (const [k, col] of [['status', 'a.status'], ['district', 'a.district'], ['category', 'a.category']]) {
      if (q[k]) { where.push(`${col} = @${k}`); arg[k] = String(q[k]).normalize('NFC'); }
    }
    if (q.reporter) { where.push('a.author_id = @reporter'); arg.reporter = Number(q.reporter); }
    const when = 'COALESCE(a.submitted_at, a.created_at)';
    const day = (s) => { const t = Date.parse(`${s}T00:00:00+05:30`); if (Number.isNaN(t)) throw new HttpError(400, 'तारीख सही नहीं है।'); return t; };
    if (q.from) { where.push(`${when} >= @from`); arg.from = day(q.from); }
    if (q.to) { where.push(`${when} < @to`); arg.to = day(q.to) + 86400_000; }
    if (q.q) { where.push("a.title LIKE @q ESCAPE '\\'"); arg.q = `%${str(q.q, 100).replace(/[\\%_]/g, '\\$&')}%`; }
    const w = where.join(' AND ');
    const page = Math.max(1, Number(q.page) || 1);
    return {
      total: this.db.prepare(`SELECT COUNT(*) AS c FROM articles a WHERE ${w}`).get(arg).c,
      items: this.db.prepare(`SELECT a.id, a.status, a.title, a.district, a.category, a.image, a.url, a.breaking, a.editor_note, a.publish_error,
          a.scheduled_at, a.submitted_at, a.published_at, a.created_at, a.updated_at, u.name AS author_name,
          COALESCE(p.baseline_views + p.views, 0) AS views
        FROM articles a JOIN users u ON u.id = a.author_id LEFT JOIN posts p ON p.article_id = a.id
        WHERE ${w} ORDER BY ${when} DESC, a.id DESC LIMIT 30 OFFSET @off`).all({ ...arg, off: (page - 1) * 30 }),
    };
  }

  /** Per-reporter numbers, for one user or for everyone. */
  stats(userId = null) {
    const rows = this.db.prepare(`SELECT u.id,
        COUNT(a.submitted_at) AS submitted,
        COUNT(a.published_at) AS published,
        COALESCE(SUM(a.status = 'rejected'), 0) AS rejected,
        COALESCE(SUM(a.status = 'pending'), 0) AS pending,
        COALESCE(SUM(a.published_at > @since), 0) AS published30,
        COALESCE(SUM(p.baseline_views + p.views), 0) AS views
      FROM users u LEFT JOIN articles a ON a.author_id = u.id LEFT JOIN posts p ON p.article_id = a.id
      WHERE @id IS NULL OR u.id = @id GROUP BY u.id`).all({ since: Date.now() - 30 * 86400_000, id: userId });
    for (const r of rows) {
      const decided = r.published + r.rejected;
      r.approval = decided ? Math.round((r.published / decided) * 100) : null;
    }
    return userId === null ? new Map(rows.map((r) => [r.id, r])) : rows[0];
  }
}
module.exports = { Newsroom, isEditor };
