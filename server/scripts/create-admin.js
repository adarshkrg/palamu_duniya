'use strict';
// Usage: npm run create-admin -- "Full Name" email@example.com
const crypto = require('node:crypto');
const { loadConfig } = require('../src/config');
const { openDb, audit } = require('../src/db');
const { hashPassword, normalizeEmail } = require('../src/util');

(async () => {
  const [name, mail] = process.argv.slice(2);
  if (!name || !mail) throw new Error('Usage: npm run create-admin -- "Full Name" email@example.com');
  const cfg = loadConfig();
  const db = openDb(cfg.dbFile, { baselineViews: cfg.baselineViews });
  const password = crypto.randomBytes(9).toString('base64url');
  const id = db.prepare("INSERT INTO users (role, status, name, email, password_hash, must_change, created_at) VALUES ('admin', 'active', ?, ?, ?, 1, ?)")
    .run(name, normalizeEmail(mail), await hashPassword(password), Date.now()).lastInsertRowid;
  audit(db, null, 'account_created', { targetUserId: id, detail: `${name} (admin)` });
  console.log(`Admin created. Temporary password: ${password}\nLog in at ${cfg.publicUrl} and choose a new one.`);
})().catch((e) => { console.error(e.message); process.exit(1); });
