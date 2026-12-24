'use strict';
const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');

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
CREATE TABLE IF NOT EXISTS settings (k TEXT PRIMARY KEY, v TEXT NOT NULL) WITHOUT ROWID;
`;

function openDb(file, { baselineViews = 0 } = {}) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new Database(file);
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');
  db.pragma('foreign_keys = ON');
  db.exec(SCHEMA);
  const seed = db.prepare('INSERT OR IGNORE INTO settings (k, v) VALUES (?, ?)');
  seed.run('site_baseline', String(baselineViews));
  seed.run('site_views', '0');
  seed.run('auto_push', '1');
  return db;
}

const getSetting = (db, k) => db.prepare('SELECT v FROM settings WHERE k = ?').get(k)?.v;
const setSetting = (db, k, v) =>
  db.prepare('INSERT INTO settings (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').run(k, String(v));

function audit(db, user, action, { articleId = null, targetUserId = null, detail = '' } = {}) {
  db.prepare(`INSERT INTO audit (at, user_id, user_name, action, article_id, target_user_id, detail)
    VALUES (?, ?, ?, ?, ?, ?, ?)`).run(Date.now(), user?.id ?? null, user?.name ?? 'सिस्टम', action, articleId, targetUserId, detail);
}
module.exports = { openDb, getSetting, setSetting, audit };
