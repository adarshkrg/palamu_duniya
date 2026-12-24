'use strict';
const { sha256, istDay, istDayStart, Limiter } = require('./util');
const { getSetting } = require('./db');
const { classifyLabels } = require('./constants');

const BOT = /bot|crawl|spider|slurp|headless|lighthouse|pagespeed|preview|facebookexternalhit|facebot|whatsapp|telegram|embedly|curl|wget|python|java\/|go-http|okhttp|axios|node-fetch|scrapy|phantom|puppeteer|playwright|selenium|monitor|uptime|gptbot|ccbot|bytespider|mediapartners|google-read-aloud|feedfetcher/i;
const isBot = (ua) => !ua || ua.length < 20 || BOT.test(ua);
const POST_PATH = /^\/\d{4}\/\d{2}\/[^/]+\.html$/;

function normalizePath(raw) {
  if (typeof raw !== 'string' || !raw.startsWith('/') || raw.length > 600) return null;
  const p = raw.split(/[?#]/)[0].replace(/\/+$/, '') || '/';
  return p;
}

class Views {
  constructor(db, cfg, fetchImpl = fetch) {
    this.db = db; this.cfg = cfg; this.fetch = fetchImpl;
    this.limiter = new Limiter();
    this.lastQuickSync = 0;
    this.q = {
      post: db.prepare('SELECT id, baseline_views + views AS n FROM posts WHERE path = ?'),
      seen: db.prepare('SELECT expires_at FROM view_seen WHERE k = ?'),
      mark: db.prepare('INSERT INTO view_seen (k, expires_at) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET expires_at = excluded.expires_at'),
      incPost: db.prepare('UPDATE posts SET views = views + 1 WHERE id = ?'),
      incDay: db.prepare('INSERT INTO view_daily (post_id, day, views) VALUES (?, ?, 1) ON CONFLICT(post_id, day) DO UPDATE SET views = views + 1'),
      incSite: db.prepare("UPDATE settings SET v = CAST(v AS INTEGER) + 1 WHERE k = 'site_views'"),
    };
  }
  total() { return Number(getSetting(this.db, 'site_baseline')) + Number(getSetting(this.db, 'site_views')); }
  counts(paths) {
    const out = {};
    for (const raw of paths) {
      const p = normalizePath(raw);
      const row = p && this.q.post.get(p);
      if (row) out[p] = row.n;
    }
    return out;
  }

  /** Counts a page view. Returns true when it was counted. */
  async hit({ path: raw, visitor, ip, ua }) {
    const p = normalizePath(raw);
    if (!p || isBot(ua)) return false;
    let post = null;
    if (POST_PATH.test(p)) {
      post = this.q.post.get(p);
      if (!post) {
        // Probably published in Blogger a moment ago; look once, at most every 30 s.
        if (Date.now() - this.lastQuickSync > 30_000) {
          this.lastQuickSync = Date.now();
          await this.sync({ quick: true }).catch((e) => console.error('feed sync failed:', e.message));
          post = this.q.post.get(p);
        }
        if (!post) return false;
      }
    } else if (p !== '/' && !/^\/(search|p\/|\d{4}\/)/.test(p)) return false;

    const win = this.cfg.viewWindowMs;
    // Mobile carriers put many readers behind one IP, so uniqueness is by visitor id and
    // the IP is only a ceiling against someone cycling ids.
    const vid = typeof visitor === 'string' && /^[\w-]{16,64}$/.test(visitor) ? visitor : `${ip}|${ua}`;
    const key = sha256(`${vid}|${p}`);
    const now = Date.now();
    const seen = this.q.seen.get(key);
    if (seen && seen.expires_at > now) return false;
    if (!this.limiter.take(`${ip}|${p}`, this.cfg.viewIpCap, win)) return false;
    if (!this.limiter.take(`${ip}`, this.cfg.viewIpCap * 30, win)) return false;

    this.db.transaction(() => {
      this.q.mark.run(key, now + win);
      this.q.incSite.run();
      if (post) { this.q.incPost.run(post.id); this.q.incDay.run(post.id, istDay(now)); }
    })();
    return true;
  }

  upsertPost({ path, title, image = '', district = '', category = '', publishedAt, articleId = null }) {
    this.db.prepare(`INSERT INTO posts (path, title, image, district, category, published_at, article_id, live)
      VALUES (@path, @title, @image, @district, @category, @publishedAt, @articleId, 1)
      ON CONFLICT(path) DO UPDATE SET title = excluded.title, district = excluded.district, category = excluded.category,
        image = CASE WHEN excluded.image <> '' THEN excluded.image ELSE posts.image END,
        published_at = excluded.published_at, article_id = COALESCE(excluded.article_id, posts.article_id), live = 1`)
      .run({ path, title, image, district, category, publishedAt, articleId });
  }

  /** Mirrors the public Blogger feed so only real posts can collect views. */
  async sync({ quick = false } = {}) {
    const size = quick ? 25 : 150;
    const seen = new Set();
    for (let start = 1; ; start += size) {
      const u = `${this.cfg.siteUrl}/feeds/posts/summary?alt=json&orderby=published&start-index=${start}&max-results=${size}`;
      const r = await this.fetch(u, { signal: AbortSignal.timeout(20_000) });
      if (!r.ok) throw new Error(`feed returned ${r.status}`);
      const feed = (await r.json()).feed;
      const entries = feed.entry || [];
      this.db.transaction(() => {
        for (const e of entries) {
          const href = e.link?.find((l) => l.rel === 'alternate')?.href;
          if (!href) continue;
          const p = normalizePath(new URL(href).pathname);
          const { district, category } = classifyLabels((e.category || []).map((c) => c.term));
          seen.add(p);
          this.upsertPost({
            path: p, title: e.title?.$t || '', image: (e.media$thumbnail?.url || '').replace(/\/s72(-[\w-]+)?\//, '/s400/').replace(/=s72[\w-]*$/, '=s400'),
            district, category, publishedAt: Date.parse(e.published.$t),
          });
        }
      })();
      if (quick) return seen.size;
      const total = Number(feed.openSearch$totalResults?.$t || 0);
      if (!entries.length || start + entries.length > total) {
        // Never mass-hide on a feed that looks empty.
        if (seen.size) {
          this.db.transaction(() => {
            const hide = this.db.prepare('UPDATE posts SET live = 0 WHERE id = ?');
            const cutoff = Date.now() - 3600_000; // fresh posts may lag behind in the feed
            for (const row of this.db.prepare('SELECT id, path FROM posts WHERE live = 1 AND published_at < ?').all(cutoff)) {
              if (!seen.has(row.path)) hide.run(row.id);
            }
          })();
        }
        return seen.size;
      }
      // Blogger may return fewer than asked for; advance by what it actually returned.
      start += entries.length - size;
    }
  }

  /** range: today | week | month | all */
  report(range) {
    const days = { today: 1, week: 7, month: 30 }[range];
    const since = days ? istDay(Date.now() - (days - 1) * 86400_000) : null;
    const n = since
      ? '(SELECT COALESCE(SUM(d.views), 0) FROM view_daily d WHERE d.post_id = p.id AND d.day >= @since)'
      : '(p.baseline_views + p.views)';
    const base = `WITH v AS (SELECT p.*, ${n} AS n FROM posts p)`;
    const arg = since ? { since } : {};
    const group = (col) => this.db.prepare(`${base} SELECT CASE WHEN ${col} = '' THEN 'अन्य' ELSE ${col} END AS name, SUM(n) AS views, COUNT(*) AS posts
      FROM v GROUP BY 1 HAVING views > 0 ORDER BY views DESC`).all(arg);
    return {
      total: this.total(),
      top: this.db.prepare(`${base} SELECT title, path, district, category, published_at, n AS views FROM v WHERE n > 0 ORDER BY n DESC, published_at DESC LIMIT 25`).all(arg),
      byDistrict: group('district'),
      byCategory: group('category'),
      byReporter: this.db.prepare(`${base} SELECT u.id, COALESCE(u.name, 'सीधे Blogger से') AS name, SUM(v.n) AS views, COUNT(*) AS posts
        FROM v LEFT JOIN articles a ON a.id = v.article_id LEFT JOIN users u ON u.id = a.author_id
        GROUP BY u.id HAVING views > 0 ORDER BY views DESC`).all(arg),
    };
  }
  cleanup() {
    this.limiter.sweep();
    this.db.prepare('DELETE FROM view_seen WHERE expires_at < ?').run(Date.now());
  }
}
module.exports = { Views, normalizePath, isBot, istDayStart };
