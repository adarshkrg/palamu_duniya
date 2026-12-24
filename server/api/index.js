'use strict';
// Vercel entry point. Pages in public/ are served by Vercel itself; vercel.json sends the rest here.
const { waitUntil } = require('@vercel/functions');
const { loadConfig } = require('../src/config');
const { createApp } = require('../src/app');

let started = null;
function start() {
  const cfg = loadConfig();
  if (!cfg.dbUrl) return Promise.reject(Object.assign(new Error('Database is not connected. Add TURSO_DATABASE_URL and TURSO_AUTH_TOKEN in Vercel, then redeploy.'), { expose: true }));
  return createApp(cfg, { defer: (p) => waitUntil(p.catch((e) => console.error('background work failed:', e))) });
}

module.exports = async (req, res) => {
  let ctx;
  try {
    started ??= start();
    ctx = await started;
  } catch (e) {
    started = null; // try again on the next request instead of staying broken
    console.error('startup failed:', e);
    res.statusCode = 503;
    res.setHeader('content-type', 'application/json; charset=utf-8');
    res.end(JSON.stringify({ error: e.expose ? e.message : 'सर्वर शुरू नहीं हो सका। Vercel के Logs देखें।' }));
    return;
  }
  ctx.app(req, res);
};
