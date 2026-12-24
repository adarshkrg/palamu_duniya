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
  constructor(db, cfg, send, defer) {
    this.db = db; this.cfg = cfg;
    this.enabled = Boolean(cfg.vapid.publicKey && cfg.vapid.privateKey);
    this.send = send || ((sub, payload, opts) => webpush.sendNotification(sub, payload, opts));
    this.defer = defer;
    this.running = null;
  }

  async subscribe({ subscription, districts, categories }) {
    const endpoint = checkEndpoint(subscription?.endpoint);
    const { p256dh, auth } = subscription.keys || {};
    // 65-byte uncompressed point and 16-byte secret, base64url
    if (!/^[\w-]{86,88}=*$/.test(p256dh || '') || !/^[\w-]{22}=*$/.test(auth || '')) throw new HttpError(400, 'invalid keys');
    const pick = (list, f) => JSON.stringify([...new Set((Array.isArray(list) ? list : []).slice(0, 40).map(f).filter(Boolean))]);
    await this.db.run(`INSERT INTO subscriptions (ref, endpoint, p256dh, auth, districts, categories, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(endpoint) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth,
        districts = excluded.districts, categories = excluded.categories, active = 1`, token(16), endpoint, p256dh, auth, pick(districts, asDistrict), pick(categories, asCategory), Date.now());
  }
  async prefs(endpoint) {
    const s = await this.db.get('SELECT districts, categories FROM subscriptions WHERE endpoint = ? AND active = 1', String(endpoint));
    return s ? { subscribed: true, districts: JSON.parse(s.districts), categories: JSON.parse(s.categories) } : { subscribed: false };
  }
  /** The browser rotated its subscription: carry preferences to the new endpoint. */
  async rotate(oldEndpoint, subscription) {
    const old = await this.prefs(oldEndpoint);
    await this.subscribe({ subscription, districts: old.districts, categories: old.categories });
    if (oldEndpoint !== subscription.endpoint) await this.unsubscribe(oldEndpoint);
  }
  async unsubscribe(endpoint) { await this.db.run('UPDATE subscriptions SET active = 0 WHERE endpoint = ?', String(endpoint)); }

  /**
   * audience: {type:'all'} everyone
   *           {type:'district', value} / {type:'category', value} readers who follow it, plus readers with no filter
   *           {type:'match', district, category} readers whose own filters accept the story
   */
  async recipients(a) {
    const subs = await this.db.all('SELECT id, districts, categories FROM subscriptions WHERE active = 1');
    if (a.type === 'all') return subs.map((s) => s.id);
    const ok = (json, v) => { const l = JSON.parse(json); return !l.length || l.includes(v); };
    return subs.filter((s) => {
      if (a.type === 'district') return ok(s.districts, a.value);
      if (a.type === 'category') return ok(s.categories, a.value);
      return ok(s.districts, a.district) && ok(s.categories, a.category);
    }).map((s) => s.id);
  }

  async create({ title, body = '', image = '', url, audience, articleId = null, userId = null }) {
    if (!this.enabled) throw new HttpError(503, 'पुश नोटिफिकेशन सर्वर पर चालू नहीं है (VAPID कुंजियाँ नहीं हैं)।');
    const ids = await this.recipients(audience);
    const newest = '(SELECT MAX(id) FROM notifications)'; // safe: same transaction
    const [[{ id }]] = await this.db.batch([
      [`INSERT INTO notifications (title, body, image, url, audience, article_id, created_by, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`, title, body, image, url, JSON.stringify(audience), articleId, userId, Date.now()],
      [`INSERT INTO deliveries (notification_id, subscription_id) SELECT ${newest}, value FROM json_each(?)`, JSON.stringify(ids)],
      [`UPDATE articles SET notification_id = ${newest} WHERE id = ?`, articleId],
    ]);
    this.defer(this.drain());
    return id;
  }

  /**
   * Sends what is queued. The queue is in the database, so whatever does not fit in one
   * serverless call, or is cut off by a restart, continues on the next tick.
   */
  drain() {
    if (this.running || !this.enabled) return this.running || Promise.resolve();
    this.running = this.#work().catch((e) => console.error('push worker:', e)).finally(() => { this.running = null; });
    return this.running;
  }
  async #work() {
    const vapidDetails = { subject: this.cfg.vapid.subject, publicKey: this.cfg.vapid.publicKey, privateKey: this.cfg.vapid.privateKey };
    const stopAt = Date.now() + (this.cfg.serverless ? 35_000 : Infinity);
    while (Date.now() < stopAt) {
      const batch = await this.#claim();
      if (!batch.length) return;
      const drop = [];
      const done = await Promise.all(batch.map(async (d) => {
        let status = 'failed';
        // News goes stale: skip readers who unsubscribed and anything stuck for over a day.
        if (d.active && Date.now() - d.created_at < 86400_000) {
          const payload = JSON.stringify({ n: d.nid, s: d.ref, title: d.title, body: d.body, image: d.image, url: d.url });
          for (let attempt = 0; attempt < 3; attempt++) {
            try {
              await this.send({ endpoint: d.endpoint, keys: { p256dh: d.p256dh, auth: d.auth } }, payload,
                { TTL: 86400, urgency: 'high', timeout: 5_000, vapidDetails });
              status = 'sent';
              break;
            } catch (e) {
              if (e.statusCode === 404 || e.statusCode === 410) { drop.push(d.sid); break; }
              if (e.statusCode && e.statusCode !== 429 && e.statusCode < 500) break;
              await new Promise((r) => { setTimeout(r, 500 * 2 ** attempt); });
            }
          }
        }
        return ['UPDATE deliveries SET status = ? WHERE notification_id = ? AND subscription_id = ?', status, d.nid, d.sid];
      }));
      await this.db.batch([...done, ...drop.map((id) => ['UPDATE subscriptions SET active = 0 WHERE id = ?', id])]);
    }
  }
  /** Reserves up to 100 deliveries for this worker, so parallel instances never send the same one. */
  async #claim() {
    const claim = token(12);
    const now = Date.now();
    await this.db.run(`UPDATE deliveries SET claimed_at = @now, claim = @claim
      WHERE (notification_id, subscription_id) IN (SELECT notification_id, subscription_id FROM deliveries WHERE status = 'queued' AND claimed_at < @stale LIMIT 100)
        AND status = 'queued' AND claimed_at < @stale`, { now, claim, stale: now - 120_000 });
    return this.db.all(`SELECT d.notification_id AS nid, d.subscription_id AS sid, s.endpoint, s.p256dh, s.auth, s.ref, s.active,
        n.title, n.body, n.image, n.url, n.created_at
      FROM deliveries d JOIN subscriptions s ON s.id = d.subscription_id JOIN notifications n ON n.id = d.notification_id
      WHERE d.status = 'queued' AND d.claim = ?`, claim);
  }

  /** Reported by the service worker. A click implies delivery. */
  async event({ n, s, type }) {
    const sub = await this.db.get('SELECT id FROM subscriptions WHERE ref = ?', String(s));
    if (!sub || !['delivered', 'clicked'].includes(type)) return;
    const now = Date.now();
    await this.db.run(`UPDATE deliveries SET delivered_at = COALESCE(delivered_at, ?), clicked_at = CASE WHEN ? THEN COALESCE(clicked_at, ?) ELSE clicked_at END
      WHERE notification_id = ? AND subscription_id = ?`, now, type === 'clicked' ? 1 : 0, now, Number(n) || 0, sub.id);
  }

  async dashboard() {
    return {
      enabled: this.enabled,
      subscribers: (await this.db.get('SELECT COUNT(*) AS c FROM subscriptions WHERE active = 1')).c,
      history: (await this.db.all(`SELECT n.*, u.name AS by_name, COUNT(d.subscription_id) AS recipients,
          COALESCE(SUM(d.status = 'sent'), 0) AS sent, COALESCE(SUM(d.status = 'failed'), 0) AS failed,
          COUNT(d.delivered_at) AS delivered, COUNT(d.clicked_at) AS clicked
        FROM notifications n LEFT JOIN deliveries d ON d.notification_id = n.id LEFT JOIN users u ON u.id = n.created_by
        GROUP BY n.id ORDER BY n.id DESC LIMIT 100`)).map((r) => ({ ...r, audience: JSON.parse(r.audience) })),
    };
  }
}
module.exports = { Push, checkEndpoint };
