'use strict';
(async () => {
  const $ = (id) => document.getElementById(id);
  const say = (t) => { $('status').textContent = t; };
  const api = async (url, body) => {
    const r = await fetch(url, body && { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || 'सर्वर से संपर्क नहीं हुआ।');
    return r.json();
  };
  const cfg = await api('/api/config').catch(() => null);
  if (!cfg) { say('सर्वर से संपर्क नहीं हुआ। थोड़ी देर बाद कोशिश करें।'); return; }
  $('home').href = cfg.siteUrl;

  api('/api/latest').then(({ items }) => {
    for (const p of items) {
      const li = document.createElement('li');
      const a = document.createElement('a');
      a.href = p.url; a.textContent = p.title;
      li.append(a); $('latest').append(li);
    }
  }).catch(() => {});

  // Tells the news site that opened this window, so it stops prompting. The state carries no secret.
  const tellOpener = (state) => { if (window.opener) for (const o of cfg.siteOrigins) window.opener.postMessage({ type: 'pd-push', state }, o); };

  if (!cfg.vapidKey) { say('सूचना सेवा अभी चालू नहीं है।'); return; }
  const ios = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
    if (ios) { say('iPhone पर सूचना पाने के लिए पहले ऐप को होम स्क्रीन पर जोड़ें।'); $('ios').hidden = false; } else say('इस ब्राउज़र में सूचना सेवा उपलब्ध नहीं है। Chrome, Edge या Firefox में खोलें।');
    return;
  }

  const reg = await navigator.serviceWorker.register('/sw.js');
  let sub = await reg.pushManager.getSubscription();
  const prefs = sub ? await api('/api/push/prefs', { endpoint: sub.endpoint }) : { subscribed: false };
  const asked = new URLSearchParams(location.search).get('label');
  const boxes = (id, list, on) => {
    for (const v of list) {
      const l = document.createElement('label');
      const i = document.createElement('input');
      i.type = 'checkbox'; i.value = v; i.checked = on.includes(v) || (!prefs.subscribed && v === asked);
      l.append(i, ` ${v}`); $(id).append(l);
    }
  };
  boxes('districts', cfg.districts, prefs.districts || []);
  boxes('categories', cfg.categories, prefs.categories || []);
  $('filters').open = Boolean(document.querySelector('.checks input:checked'));
  const picked = (id) => [...$(id).querySelectorAll('input:checked')].map((i) => i.value);

  const show = (on) => {
    $('form').hidden = false;
    $('off').hidden = !on;
    $('on').textContent = on ? 'पसंद सेव करें' : 'सूचना चालू करें';
    if (on) say('सूचना चालू है। हर बड़ी खबर आपको तुरंत मिलेगी।');
    else if (Notification.permission === 'denied') say('ब्राउज़र ने सूचना रोक रखी है। पते के पास बने ताले पर दबाकर Notifications को Allow करें।');
    else say('पलामू, गढ़वा, लातेहार और पूरे झारखंड की बड़ी खबरें सीधे अपने फोन पर।');
  };
  show(prefs.subscribed);
  if (prefs.subscribed) tellOpener('on');

  $('form').addEventListener('submit', async (e) => {
    e.preventDefault();
    $('on').disabled = true;
    try {
      if ((await Notification.requestPermission()) !== 'granted') { show(false); tellOpener('blocked'); return; }
      const pad = cfg.vapidKey.replace(/-/g, '+').replace(/_/g, '/');
      const key = Uint8Array.from(atob(pad + '='.repeat((4 - (pad.length % 4)) % 4)), (c) => c.charCodeAt(0));
      sub = (await reg.pushManager.getSubscription()) || (await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key }));
      await api('/api/push/subscribe', { subscription: sub.toJSON(), districts: picked('districts'), categories: picked('categories') });
      show(true); tellOpener('on');
    } catch (err) { say(`सूचना चालू नहीं हो सकी। ${err.message}`); } finally { $('on').disabled = false; }
  });
  $('off').addEventListener('click', async () => {
    try {
      if (sub) { await api('/api/push/unsubscribe', { endpoint: sub.endpoint }); await sub.unsubscribe(); sub = null; }
      show(false); tellOpener('off');
    } catch (err) { say(err.message); }
  });
})();
