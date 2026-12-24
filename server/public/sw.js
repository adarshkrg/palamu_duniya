'use strict';
const post = (url, body) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), keepalive: true }).catch(() => {});

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

self.addEventListener('push', (e) => {
  let d = {};
  try { d = e.data.json(); } catch { /* still show something: browsers require it */ }
  e.waitUntil(Promise.all([
    self.registration.showNotification(d.title || 'पलामू दुनिया', {
      body: d.body || '', icon: '/icon-192.png', badge: '/icon-192.png', image: d.image || undefined,
      tag: d.n ? `n${d.n}` : undefined, lang: 'hi', data: { url: d.url, n: d.n, s: d.s },
    }),
    d.n ? post('/api/push/event', { n: d.n, s: d.s, type: 'delivered' }) : null,
  ]));
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const { url, n, s } = e.notification.data || {};
  e.waitUntil(Promise.all([
    self.clients.openWindow(url || '/subscribe.html'),
    n ? post('/api/push/event', { n, s, type: 'clicked' }) : null,
  ]));
});

self.addEventListener('pushsubscriptionchange', (e) => {
  e.waitUntil((async () => {
    const old = e.oldSubscription;
    let sub = e.newSubscription;
    if (!sub && old) sub = await self.registration.pushManager.subscribe(old.options);
    if (sub) await post('/api/push/rotate', { old: old?.endpoint || '', subscription: sub.toJSON() });
  })());
});
