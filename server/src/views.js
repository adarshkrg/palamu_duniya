'use strict';
const { sha256, istDay, istDayStart } = require('./util');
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
  }
  async total() {
    return (await this.db.get("SELECT SUM(CAST(v AS INTEGER)) AS n FROM settings WHERE k IN ('site_baseline', 'site_views')")).n;
  }
  async counts(raw) {
    const paths = [...new Set(raw.map(normalizePath).filter(Boolean))];
    if (!paths.length) return {};
    const rows = await this.db.all('SELECT path, baseline_views + views AS n FROM posts WHERE path IN (SELECT value FROM json_each(?))', JSON.stringify(paths));
    return Object.fromEntries(rows.map((r) => [r.path, r.n]));
  }

  /** Counts a page view. Returns true when it was counted. */
  async hit({ path: raw, visitor, ip, ua }) {
    const p = normalizePath(raw);
    if (!p || isBot(ua)) return false;
    const isPost = POST_PATH.test(p);
    if (!isPost && p !== '/' && !/^\/(search|p\/|\d{4}\/)/.test(p)) return false;
    const findPost = () => this.db.get('SELECT id FROM posts WHERE path = ?', p);
    let post = isPost ? await findPost() : null;
    if (isPost && !post) {
      // Probably published in Blogger a moment ago; look once, at most every 30 s.
      if (await this.db.take('quick-sync', 1, 30_000)) {
        await this.sync({ quick: true }).catch((e) => console.error('feed sync failed:', e.message));
        post = await findPost();
      }
      if (!post) return false;
    }

    const win = this.cfg.viewWindowMs;
    // Mobile carriers put many readers behind one IP, so uniqueness is by visitor id and
    // the IP is only a ceiling against someone cycling ids.
    const vid = typeof visitor === 'string' && /^[\w-]{16,64}$/.test(visitor) ? visitor : `${ip}|${ua}`;
    const key = sha256(`${vid}|${p}`);
    const now = Date.now();
    const seen = await this.db.get('SELECT 1 AS x FROM view_seen WHERE k = ? AND expires_at > ?', key, now);
    if (seen) return false;
    if (!(await this.db.take(`v|${sha256(`${ip}|${p}`)}`, this.cfg.viewIpCap, win))) return false;
    if (!(await this.db.take(`v|${sha256(ip)}`, this.cfg.viewIpCap * 30, win))) return false;
    // The row comes back only for the request that claims it, so simultaneous hits count once.
    const claimed = await this.db.get(`INSERT INTO view_seen (k, expires_at) VALUES (@key, @until)
      ON CONFLICT(k) DO UPDATE SET expires_at = excluded.expires_at WHERE view_seen.expires_at <= @now RETURNING k`, { key, until: now + win, now });
    if (!claimed) return false;
    await this.db.batch([
      ["UPDATE settings SET v = CAST(v AS INTEGER) + 1 WHERE k = 'site_views'"],
      ...(post ? [
        ['UPDATE posts SET views = views + 1 WHERE id = ?', post.id],
        ['INSERT INTO view_daily (post_id, day, views) VALUES (?, ?, 1) ON CONFLICT(post_id, day) DO UPDATE SET views = views + 1', post.id, istDay(now)],
      ] : []),
    ]);
    return true;
  }

  upsertStmt({ path, title, image = '', district = '', category = '', publishedAt, articleId = null }) {
    return [`INSERT INTO posts (path, title, image, district, category, published_at, article_id, live)
      VALUES (@path, @title, @image, @district, @category, @publishedAt, @articleId, 1)
      ON CONFLICT(path) DO UPDATE SET title = excluded.title, district = excluded.district, category = excluded.category,
        image = CASE WHEN excluded.image <> '' THEN excluded.image ELSE posts.image END,
        published_at = excluded.published_at, article_id = COALESCE(excluded.article_id, posts.article_id), live = 1`,
    { path, title, image, district, category, publishedAt, articleId }];
  }
  async upsertPost(p) { await this.db.batch([this.upsertStmt(p)]); }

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
      const rows = [];
      for (const e of entries) {
          const href = e.link?.find((l) => l.rel === 'alternate')?.href;
          if (!href) continue;
          const p = normalizePath(new URL(href).pathname);
          const { district, category } = classifyLabels((e.category || []).map((c) => c.term));
          seen.add(p);
          rows.push(this.upsertStmt({
            path: p, title: e.title?.$t || '', image: (e.media$thumbnail?.url || '').replace(/\/s72(-[\w-]+)?\//, '/s400/').replace(/=s72[\w-]*$/, '=s400'),
            district, category, publishedAt: Date.parse(e.published.$t),
          }));
      }
      await this.db.batch(rows);
      if (quick) return seen.size;
      const total = Number(feed.openSearch$totalResults?.$t || 0);
      if (!entries.length || start + entries.length > total) {
        // Never mass-hide on a feed that looks empty.
        if (seen.size) {
          const cutoff = Date.now() - 3600_000; // fresh posts may lag behind in the feed
          await this.db.run('UPDATE posts SET live = 0 WHERE live = 1 AND published_at < ? AND path NOT IN (SELECT value FROM json_each(?))', cutoff, JSON.stringify([...seen]));
        }
        return seen.size;
      }
      // Blogger may return fewer than asked for; advance by what it actually returned.
      start += entries.length - size;
    }
  }

  /** range: today | week | month | all */
  async report(range) {
    const days = { today: 1, week: 7, month: 30 }[range];
    const since = days ? istDay(Date.now() - (days - 1) * 86400_000) : null;
    const n = since
      ? '(SELECT COALESCE(SUM(d.views), 0) FROM view_daily d WHERE d.post_id = p.id AND d.day >= @since)'
      : '(p.baseline_views + p.views)';
    const base = `WITH v AS (SELECT p.*, ${n} AS n FROM posts p)`;
    const arg = since ? { since } : {};
    const group = (col) => this.db.all(`${base} SELECT CASE WHEN ${col} = '' THEN 'अन्य' ELSE ${col} END AS name, SUM(n) AS views, COUNT(*) AS posts
      FROM v GROUP BY 1 HAVING views > 0 ORDER BY views DESC`, arg);
    const [total, top, byDistrict, byCategory, byReporter] = await Promise.all([
      this.total(),
      this.db.all(`${base} SELECT title, path, district, category, published_at, n AS views FROM v WHERE n > 0 ORDER BY n DESC, published_at DESC LIMIT 25`, arg),
      group('district'),
      group('category'),
      this.db.all(`${base} SELECT u.id, COALESCE(u.name, 'सीधे Blogger से') AS name, SUM(v.n) AS views, COUNT(*) AS posts
        FROM v LEFT JOIN articles a ON a.id = v.article_id LEFT JOIN users u ON u.id = a.author_id
        GROUP BY u.id HAVING views > 0 ORDER BY views DESC`, arg),
    ]);
    return { total, top, byDistrict, byCategory, byReporter };
  }
  async cleanup() {
    const now = Date.now();
    await this.db.batch([['DELETE FROM view_seen WHERE expires_at < ?', now], ['DELETE FROM limits WHERE until < ?', now]]);
  }
}
module.exports = { Views, normalizePath, isBot, istDayStart };
