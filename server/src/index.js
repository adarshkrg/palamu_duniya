'use strict';
const { loadConfig } = require('./config');
const { createApp } = require('./app');

(async () => {
  const cfg = loadConfig();
  const { app, db, tick, push, blogger } = await createApp(cfg);

  let running = false;
  const timer = setInterval(async () => {
    if (running) return;
    running = true;
    try { await tick(); } catch (e) { console.error('tick failed:', e.message); } finally { running = false; }
  }, 15_000);
  tick().catch((e) => console.error('tick failed:', e.message));

  const server = app.listen(cfg.port, (err) => {
    if (err) { console.error(err.code === 'EADDRINUSE' ? `Port ${cfg.port} is busy. Set another PORT (and PUBLIC_URL) in .env.` : err.message); process.exit(1); }
    console.log(`Newsroom listening on :${cfg.port} (${cfg.publicUrl})`);
    if (!blogger.configured) console.warn('Blogger is not connected: publishing is disabled.');
    if (!push.enabled) console.warn('VAPID keys are missing: push notifications are disabled.');
  });
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, () => { clearInterval(timer); server.close(() => { db.close(); process.exit(0); }); setTimeout(() => process.exit(0), 5000).unref(); });
  }
})().catch((e) => { console.error(e); process.exit(1); });
