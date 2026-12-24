'use strict';
const { loadConfig } = require('./config');
const { createApp } = require('./app');

const cfg = loadConfig();
const { app, db, views, push, news, auth, blogger } = createApp(cfg);

const every = (ms, name, fn) => {
  let running = false;
  const run = async () => {
    if (running) return;
    running = true;
    try { await fn(); } catch (e) { console.error(`${name} failed:`, e.message); } finally { running = false; }
  };
  run();
  return setInterval(run, ms);
};
const timers = [
  every(15_000, 'schedule', () => news.runSchedule()),
  every(15 * 60_000, 'feed sync', () => views.sync()),
  every(60_000, 'push queue', () => push.drain()),
  every(10 * 60_000, 'cleanup', () => { views.cleanup(); auth.cleanup(); }),
];
const server = app.listen(cfg.port, () => {
  console.log(`Newsroom listening on :${cfg.port} (${cfg.publicUrl})`);
  if (!blogger.configured) console.warn('Blogger is not connected: publishing is disabled.');
  if (!push.enabled) console.warn('VAPID keys are missing: push notifications are disabled.');
});
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => { timers.forEach(clearInterval); server.close(() => { db.close(); process.exit(0); }); setTimeout(() => process.exit(0), 5000).unref(); });
}
