'use strict';
const fs = require('node:fs');
const path = require('node:path');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY,
  role TEXT NOT NULL CHECK (role IN ('reporter','editor','admin')),
  status TEXT NOT NULL CHECK (status IN ('pending','active','rejected','suspended')),
  name TEXT NOT NULL,
  email TEXT UNIQUE COLLATE NOCASE,
  mobile TEXT UNIQUE,
  password_hash TEXT NOT NULL,
  must_change INTEGER NOT NULL DEFAULT 0,
  photo TEXT NOT NULL DEFAULT '',
  designation TEXT NOT NULL DEFAULT '',
  district TEXT NOT NULL DEFAULT '',
  area TEXT NOT NULL DEFAULT '',
  bio TEXT NOT NULL DEFAULT '',
  accreditation TEXT NOT NULL DEFAULT '',
  show_public INTEGER NOT NULL DEFAULT 1,
  show_phone INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  last_login INTEGER
);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS auth_codes (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('reset','otp')),
  code_hash TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS articles (
  id INTEGER PRIMARY KEY,
  author_id INTEGER NOT NULL REFERENCES users(id),
  status TEXT NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft','pending','revisions','scheduled','published','rejected','archived')),
  title TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL DEFAULT '',
  district TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL DEFAULT '',
  image TEXT NOT NULL DEFAULT '',
  tags TEXT NOT NULL DEFAULT '',
  slug TEXT NOT NULL DEFAULT '',
  breaking INTEGER NOT NULL DEFAULT 0,
  breaking_until INTEGER,
  push_on_publish INTEGER NOT NULL DEFAULT 0,
  notification_id INTEGER,
  editor_note TEXT NOT NULL DEFAULT '',
  scheduled_at INTEGER,
  next_attempt_at INTEGER,
  attempts INTEGER NOT NULL DEFAULT 0,
  publish_error TEXT NOT NULL DEFAULT '',
  submitted_at INTEGER,
  published_at INTEGER,
  reviewed_by INTEGER REFERENCES users(id),
  blogger_id TEXT,
  url TEXT NOT NULL DEFAULT '',
  version INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS articles_author ON articles(author_id, updated_at);
CREATE INDEX IF NOT EXISTS articles_status ON articles(status, submitted_at);
CREATE TABLE IF NOT EXISTS posts (
  id INTEGER PRIMARY KEY,
  path TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL DEFAULT '',
  image TEXT NOT NULL DEFAULT '',
  district TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL DEFAULT '',
  published_at INTEGER,
  live INTEGER NOT NULL DEFAULT 1,
  article_id INTEGER REFERENCES articles(id),
  baseline_views INTEGER NOT NULL DEFAULT 0,
  views INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS posts_article ON posts(article_id);
CREATE TABLE IF NOT EXISTS view_daily (
  post_id INTEGER NOT NULL REFERENCES posts(id),
  day TEXT NOT NULL,
  views INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (post_id, day)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS view_daily_day ON view_daily(day);
CREATE TABLE IF NOT EXISTS view_seen (
  k TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS view_seen_exp ON view_seen(expires_at);
CREATE TABLE IF NOT EXISTS subscriptions (
  id INTEGER PRIMARY KEY,
  ref TEXT NOT NULL UNIQUE,
  endpoint TEXT NOT NULL UNIQUE,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  districts TEXT NOT NULL DEFAULT '[]',
  categories TEXT NOT NULL DEFAULT '[]',
  active INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS notifications (
  id INTEGER PRIMARY KEY,
  title TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  image TEXT NOT NULL DEFAULT '',
  url TEXT NOT NULL,
  audience TEXT NOT NULL,
  article_id INTEGER REFERENCES articles(id),
  created_by INTEGER REFERENCES users(id),
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS deliveries (
  notification_id INTEGER NOT NULL REFERENCES notifications(id),
  subscription_id INTEGER NOT NULL REFERENCES subscriptions(id),
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','sent','failed')),
  delivered_at INTEGER,
  clicked_at INTEGER,
  PRIMARY KEY (notification_id, subscription_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS deliveries_status ON deliveries(status);
CREATE TABLE IF NOT EXISTS audit (
  id INTEGER PRIMARY KEY,
  at INTEGER NOT NULL,
  user_id INTEGER,
  user_name TEXT NOT NULL,
  action TEXT NOT NULL,
  article_id INTEGER,
  target_user_id INTEGER,
  detail TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS audit_article ON audit(article_id);
CREATE TABLE IF NOT EXISTS limits (
  k TEXT PRIMARY KEY,
  n INTEGER NOT NULL,
  until INTEGER NOT NULL
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS uploads (url TEXT PRIMARY KEY, user_id INTEGER, created_at INTEGER NOT NULL) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS settings (k TEXT PRIMARY KEY, v TEXT NOT NULL) WITHOUT ROWID;
`;

// Columns added after the first release. Each runs once; "duplicate column" means it is already there.
const MIGRATIONS = [
  'ALTER TABLE articles ADD COLUMN locked_until INTEGER NOT NULL DEFAULT 0',
  'ALTER TABLE deliveries ADD COLUMN claimed_at INTEGER NOT NULL DEFAULT 0',
  "ALTER TABLE deliveries ADD COLUMN claim TEXT NOT NULL DEFAULT ''",
];
const VERSION = '2';

/**
 * Async wrapper over libSQL: a local SQLite file, or Turso when a URL is given.
 * Arguments are either positional (get(sql, 1, 2)) or one object of @names.
 * Several server instances may share the database, so anything that must be
 * atomic is a single statement or a batch(), never read-then-write.
 */
class Db {
  constructor(client) { this.client = client; }
  static stmt(sql, args) {
    const conv = (v) => (v === undefined ? null : typeof v === 'boolean' ? Number(v) : v);
    const one = args.length === 1 && args[0] !== null && typeof args[0] === 'object' ? args[0] : null;
    if (!one) return { sql, args: args.map(conv) };
    const used = new Set([...sql.matchAll(/@(\w+)/g)].map((m) => m[1]));
    return { sql, args: Object.fromEntries(Object.entries(one).filter(([k]) => used.has(k)).map(([k, v]) => [k, conv(v)])) };
  }
  async all(sql, ...args) { return (await this.client.execute(Db.stmt(sql, args))).rows.map((r) => ({ ...r })); }
  async get(sql, ...args) { return (await this.all(sql, ...args))[0]; }
  async run(sql, ...args) {
    const r = await this.client.execute(Db.stmt(sql, args));
    return { changes: r.rowsAffected, id: Number(r.lastInsertRowid ?? 0) };
  }
  /** Runs [sql, ...args] tuples in one transaction and returns the rows of each. */
  async batch(list) {
    if (!list.length) return [];
    return (await this.client.batch(list.map(([sql, ...args]) => Db.stmt(sql, args)), 'write')).map((r) => r.rows.map((x) => ({ ...x })));
  }
  /** Counts one use of `key`; false once more than `max` happened inside the window. */
  async take(key, max, windowMs) {
    const now = Date.now();
    const r = await this.get(`INSERT INTO limits (k, n, until) VALUES (@key, 1, @until)
      ON CONFLICT(k) DO UPDATE SET n = CASE WHEN limits.until <= @now THEN 1 ELSE limits.n + 1 END,
        until = CASE WHEN limits.until <= @now THEN excluded.until ELSE limits.until END
      RETURNING n`, { key, until: now + windowMs, now });
    return r.n <= max;
  }
  close() { this.client.close(); }
}

async function openDb({ dbUrl, dbToken, baselineViews = 0 }) {
  let client;
  if (dbUrl.startsWith('file:')) {
    fs.mkdirSync(path.dirname(dbUrl.slice(5)), { recursive: true });
    client = require('@libsql/client').createClient({ url: dbUrl });
    await client.execute('PRAGMA journal_mode = WAL');
    await client.execute('PRAGMA busy_timeout = 5000');
  } else {
    // The web build is pure JavaScript, which keeps the serverless bundle small.
    client = require('@libsql/client/web').createClient({ url: dbUrl, authToken: dbToken });
  }
  const db = new Db(client);
  const ready = await db.get("SELECT v FROM settings WHERE k = 'schema'").catch((e) => {
    if (/no such table/i.test(e.message)) return null;
    throw e;
  });
  if (ready?.v !== VERSION) {
    await client.executeMultiple(SCHEMA);
    for (const sql of MIGRATIONS) await client.execute(sql).catch((e) => { if (!/duplicate column/i.test(e.message)) throw e; });
    const seed = 'INSERT OR IGNORE INTO settings (k, v) VALUES (?, ?)';
    await db.batch([
      [seed, 'site_baseline', String(baselineViews)], [seed, 'site_views', '0'], [seed, 'auto_push', '1'],
      ["INSERT INTO settings (k, v) VALUES ('schema', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v", VERSION],
    ]);
  }
  return db;
}

const getSetting = async (db, k) => (await db.get('SELECT v FROM settings WHERE k = ?', k))?.v;
const setSetting = (db, k, v) =>
  db.run('INSERT INTO settings (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v', k, String(v));

function audit(db, user, action, { articleId = null, targetUserId = null, detail = '' } = {}) {
  return db.run(`INSERT INTO audit (at, user_id, user_name, action, article_id, target_user_id, detail)
    VALUES (?, ?, ?, ?, ?, ?, ?)`, Date.now(), user?.id ?? null, user?.name ?? 'सिस्टम', action, articleId, targetUserId, detail);
}
module.exports = { openDb, getSetting, setSetting, audit };
