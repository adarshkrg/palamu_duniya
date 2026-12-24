'use strict';
const webpush = require('web-push');
const { token, HttpError } = require('./util');
const { asDistrict, asCategory } = require('./constants');

// The server POSTs to whatever endpoint a browser hands it, so only real push services are allowed.
const PUSH_HOSTS = [/^fcm\.googleapis\.com$/, /^(.+\.)?push\.services\.mozilla\.com$/, /^(.+\.)?push\.apple\.com$/, /^(.+\.)?notify\.windows\.com$/];

function checkEndpoint(raw) {
  let u;
  try { u = new URL(raw); } catch { throw new HttpError(400, 'invalid endpoint'); }
  if (u.protocol !== 'https:' || u.port || raw.length > 1000 || !PUSH_HOSTS.some((r) => r.test(u.hostname))) {
    throw new HttpError(400, 'unsupported push service');
  }
  return u.href;
}

class Push {
  constructor(db, cfg, send) {
    this.db = db; this.cfg = cfg;
    this.enabled = Boolean(cfg.vapid.publicKey && cfg.vapid.privateKey);
    this.send = send || ((sub, payload, opts) => webpush.sendNotification(sub, payload, opts));
    this.running = null;
  }

  subscribe({ subscription, districts, categories }) {
    const endpoint = checkEndpoint(subscription?.endpoint);
    const { p256dh, auth } = subscription.keys || {};
    // 65-byte uncompressed point and 16-byte secret, base64url
    if (!/^[\w-]{86,88}=*$/.test(p256dh || '') || !/^[\w-]{22}=*$/.test(auth || '')) throw new HttpError(400, 'invalid keys');
    const pick = (list, f) => JSON.stringify([...new Set((Array.isArray(list) ? list : []).slice(0, 40).map(f).filter(Boolean))]);
    this.db.prepare(`INSERT INTO subscriptions (ref, endpoint, p256dh, auth, districts, categories, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(endpoint) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth,
        districts = excluded.districts, categories = excluded.categories, active = 1`)
      .run(token(16), endpoint, p256dh, auth, pick(districts, asDistrict), pick(categories, asCategory), Date.now());
  }
  prefs(endpoint) {
    const s = this.db.prepare('SELECT districts, categories FROM subscriptions WHERE endpoint = ? AND active = 1').get(String(endpoint));
    return s ? { subscribed: true, districts: JSON.parse(s.districts), categories: JSON.parse(s.categories) } : { subscribed: false };
  }
  /** The browser rotated its subscription: carry preferences to the new endpoint. */
  rotate(oldEndpoint, subscription) {
    const old = this.prefs(oldEndpoint);
    this.subscribe({ subscription, districts: old.districts, categories: old.categories });
    if (oldEndpoint !== subscription.endpoint) this.unsubscribe(oldEndpoint);
  }
  unsubscribe(endpoint) { this.db.prepare('UPDATE subscriptions SET active = 0 WHERE endpoint = ?').run(String(endpoint)); }

  /**
   * audience: {type:'all'} everyone
   *           {type:'district', value} / {type:'category', value} readers who follow it, plus readers with no filter
   *           {type:'match', district, category} readers whose own filters accept the story
   */
  recipients(a) {
    const subs = this.db.prepare('SELECT id, districts, categories FROM subscriptions WHERE active = 1').all();
    if (a.type === 'all') return subs.map((s) => s.id);
    const ok = (json, v) => { const l = JSON.parse(json); return !l.length || l.includes(v); };
    return subs.filter((s) => {
      if (a.type === 'district') return ok(s.districts, a.value);
      if (a.type === 'category') return ok(s.categories, a.value);
      return ok(s.districts, a.district) && ok(s.categories, a.category);
    }).map((s) => s.id);
  }

  create({ title, body = '', image = '', url, audience, articleId = null, userId = null }) {
    if (!this.enabled) throw new HttpError(503, 'पुश नोटिफिकेशन सर्वर पर चालू नहीं है (VAPID कुंजियाँ नहीं हैं)।');
    const id = this.db.transaction(() => {
      const nid = this.db.prepare(`INSERT INTO notifications (title, body, image, url, audience, article_id, created_by, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(title, body, image, url, JSON.stringify(audience), articleId, userId, Date.now()).lastInsertRowid;
      const ins = this.db.prepare('INSERT INTO deliveries (notification_id, subscription_id) VALUES (?, ?)');
      for (const sid of this.recipients(audience)) ins.run(nid, sid);
      return Number(nid);
    })();
    this.drain();
    return id;
  }

  /** Sends everything queued. The queue is in the database, so a restart resumes it. */
  drain() {
    if (this.running || !this.enabled) return this.running || Promise.resolve();
    this.running = this.#work().catch((e) => console.error('push worker:', e)).finally(() => { this.running = null; });
    return this.running;
  }
  async #work() {
    const next = this.db.prepare(`SELECT d.notification_id AS nid, d.subscription_id AS sid, s.endpoint, s.p256dh, s.auth, s.ref, s.active,
        n.title, n.body, n.image, n.url, n.created_at
      FROM deliveries d JOIN subscriptions s ON s.id = d.subscription_id JOIN notifications n ON n.id = d.notification_id
      WHERE d.status = 'queued' LIMIT 100`);
    const done = this.db.prepare('UPDATE deliveries SET status = ? WHERE notification_id = ? AND subscription_id = ?');
    const drop = this.db.prepare('UPDATE subscriptions SET active = 0 WHERE id = ?');
    const vapidDetails = { subject: this.cfg.vapid.subject, publicKey: this.cfg.vapid.publicKey, privateKey: this.cfg.vapid.privateKey };
    for (let batch = next.all(); batch.length; batch = next.all()) {
      await Promise.all(batch.map(async (d) => {
        let status = 'failed';
        // News goes stale: skip readers who unsubscribed and anything stuck for over a day.
        if (d.active && Date.now() - d.created_at < 86400_000) {
          const payload = JSON.stringify({ n: d.nid, s: d.ref, title: d.title, body: d.body, image: d.image, url: d.url });
          for (let attempt = 0; attempt < 3; attempt++) {
            try {
              await this.send({ endpoint: d.endpoint, keys: { p256dh: d.p256dh, auth: d.auth } }, payload,
                { TTL: 86400, urgency: 'high', timeout: 15_000, vapidDetails });
              status = 'sent';
              break;
            } catch (e) {
              if (e.statusCode === 404 || e.statusCode === 410) { drop.run(d.sid); break; }
              if (e.statusCode && e.statusCode !== 429 && e.statusCode < 500) break;
              await new Promise((r) => { setTimeout(r, 500 * 4 ** attempt); });
            }
          }
        }
        done.run(status, d.nid, d.sid);
      }));
    }
  }

  /** Reported by the service worker. A click implies delivery. */
  event({ n, s, type }) {
    const sub = this.db.prepare('SELECT id FROM subscriptions WHERE ref = ?').get(String(s));
    if (!sub || !['delivered', 'clicked'].includes(type)) return;
    const now = Date.now();
    this.db.prepare(`UPDATE deliveries SET delivered_at = COALESCE(delivered_at, ?), clicked_at = CASE WHEN ? THEN COALESCE(clicked_at, ?) ELSE clicked_at END
      WHERE notification_id = ? AND subscription_id = ?`).run(now, type === 'clicked' ? 1 : 0, now, Number(n) || 0, sub.id);
  }

  dashboard() {
    return {
      enabled: this.enabled,
      subscribers: this.db.prepare('SELECT COUNT(*) AS c FROM subscriptions WHERE active = 1').get().c,
      history: this.db.prepare(`SELECT n.*, u.name AS by_name, COUNT(d.subscription_id) AS recipients,
          COALESCE(SUM(d.status = 'sent'), 0) AS sent, COALESCE(SUM(d.status = 'failed'), 0) AS failed,
          COUNT(d.delivered_at) AS delivered, COUNT(d.clicked_at) AS clicked
        FROM notifications n LEFT JOIN deliveries d ON d.notification_id = n.id LEFT JOIN users u ON u.id = n.created_by
        GROUP BY n.id ORDER BY n.id DESC LIMIT 100`).all().map((r) => ({ ...r, audience: JSON.parse(r.audience) })),
    };
  }
}
module.exports = { Push, checkEndpoint };
