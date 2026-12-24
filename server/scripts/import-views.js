'use strict';
// Usage: npm run import-views -- views.csv
// Each line: post URL or path, views. Sets the historic per-post count copied from Blogger's own Stats page.
// Per-post history is already inside the site-wide baseline, so the site total does not change.
const fs = require('node:fs');
const { loadConfig } = require('../src/config');
const { openDb } = require('../src/db');
const { Views, normalizePath } = require('../src/views');

(async () => {
  const file = process.argv[2];
  if (!file) throw new Error('Usage: npm run import-views -- views.csv');
  const cfg = loadConfig();
  const db = openDb(cfg.dbFile, { baselineViews: cfg.baselineViews });
  console.log(`Synced ${await new Views(db, cfg).sync()} posts from the site.`);
  const set = db.prepare('UPDATE posts SET baseline_views = ? WHERE path = ?');
  let ok = 0;
  for (const line of fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const m = /^"?(.+?)"?\s*,\s*"?([\d,]+)"?\s*$/.exec(line);
    if (!m) { if (line.trim()) console.warn(`skipped: ${line}`); continue; }
    const p = normalizePath(m[1].replace(/^https?:\/\/[^/]+/, ''));
    if (p && set.run(Number(m[2].replace(/,/g, '')), p).changes) ok += 1; else console.warn(`no such post: ${m[1]}`);
  }
  console.log(`Updated ${ok} posts.`);
})().catch((e) => { console.error(e.message); process.exit(1); });
