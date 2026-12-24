'use strict';
/* Newsroom single-page app. All markup goes through html``, which escapes every value unless wrapped in raw(). */
const $ = (s, el = document) => el.querySelector(s);
const view = $('#view');
class Raw { constructor(s) { this.s = s; } toString() { return this.s; } }
const raw = (s) => new Raw(s);
const esc = (v) => (v instanceof Raw ? v.s : Array.isArray(v) ? v.map(esc).join('') : v === null || v === undefined || v === false ? ''
  : String(v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])));
const html = (s, ...v) => new Raw(s.reduce((o, part, i) => o + part + (i < v.length ? esc(v[i]) : ''), ''));
const render = (h, el = view) => { el.innerHTML = String(h); };

let me = null;
let cfg = null;
const isEditor = () => me && me.role !== 'reporter';

const STATUS = { draft: 'ड्राफ्ट', pending: 'स्वीकृति लंबित', revisions: 'सुधार चाहिए', scheduled: 'शेड्यूल', published: 'प्रकाशित', rejected: 'अस्वीकृत', archived: 'संग्रहित' };
const PEOPLE = { pending: 'लंबित', active: 'सक्रिय', rejected: 'अस्वीकृत', suspended: 'निलंबित' };
const ACTIONS = {
  created: 'खबर बनाई', edited: 'संपादित की', submitted: 'जमा की', resubmitted: 'दोबारा जमा की', revisions_requested: 'सुधार माँगा', rejected: 'अस्वीकृत की', archived: 'संग्रहित की',
  scheduled: 'स्वीकृत कर शेड्यूल की', schedule_failed: 'शेड्यूल प्रकाशन विफल', published: 'स्वीकृत कर प्रकाशित की', push_sent: 'पुश भेजा', push_broadcast: 'ब्रेकिंग पुश भेजा', deleted_draft: 'ड्राफ्ट हटाया',
  registered: 'पंजीकरण किया', account_created: 'खाता बनाया', account_active: 'खाता सक्रिय किया', account_rejected: 'आवेदन अस्वीकृत किया', account_suspended: 'खाता निलंबित किया',
  credentials_reset: 'पासवर्ड रीसेट किया', password_reset: 'पासवर्ड बदला', profile_updated: 'प्रोफ़ाइल बदली', settings_changed: 'सेटिंग बदली', exported_reporters: 'संवाददाता सूची डाउनलोड की',
};
const num = (n) => Number(n || 0).toLocaleString('en-IN');
const when = (t) => (t ? new Date(t).toLocaleString('hi-IN', { day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: 'Asia/Kolkata' }) : '—');
const date = (t) => (t ? new Date(t).toLocaleDateString('hi-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' }) : '—');
const badge = (s, map = STATUS) => html`<span class="st ${s}">${map[s]}</span>`;
const options = (list, cur, first) => html`${first !== undefined ? html`<option value="">${first}</option>` : ''}${list.map((x) => { const [v, t] = Array.isArray(x) ? x : [x, x]; return html`<option value="${v}" ${raw(v === cur ? 'selected' : '')}>${t}</option>`; })}`;
const checked = (b) => raw(b ? 'checked' : '');
const stat = (label, value, href) => (href ? html`<a class="stat" href="${href}"><b>${value}</b><span>${label}</span></a>` : html`<div class="stat"><b>${value}</b><span>${label}</span></div>`);

let toastTimer;
function toast(msg, bad = false) {
  const t = $('#toast'); t.textContent = msg; t.className = bad ? 'on bad' : 'on';
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.className = ''; }, bad ? 6000 : 3000);
}
async function api(method, url, body) {
  const file = body instanceof Blob;
  let r;
  try {
    r = await fetch(`/api${url}`, { method, headers: body ? { 'content-type': file ? 'application/octet-stream' : 'application/json' } : {}, body: file ? body : body && JSON.stringify(body) });
  } catch { throw new Error('इंटरनेट कनेक्शन नहीं है। दोबारा कोशिश करें।'); }
  const j = await r.json().catch(() => ({}));
  if (r.status === 401 && me) { me = null; nav(); location.hash = '#/login'; }
  if (!r.ok) throw new Error(j.error || 'कुछ गड़बड़ हुई।');
  return j;
}
/** Runs a handler with the button disabled and errors shown to the user. */
async function run(btn, fn) {
  if (btn) btn.disabled = true;
  try { await fn(); } catch (e) { toast(e.message, true); } finally { if (btn) btn.disabled = false; }
}
const onSubmit = (form, fn) => form.addEventListener('submit', (e) => { e.preventDefault(); run(e.submitter, () => fn(values(form), e.submitter)); });
const values = (form) => Object.fromEntries([...form.elements].filter((i) => i.name).map((i) => [i.name, i.type === 'checkbox' ? i.checked : i.value]));
const go = (h) => { if (location.hash === h) route(); else location.hash = h; };

function dialog(content, onOpen) {
  const d = document.createElement('dialog');
  render(content, d);
  document.body.append(d);
  d.addEventListener('close', () => d.remove());
  d.addEventListener('click', (e) => { if (e.target.closest('[data-close]')) d.close(); });
  d.showModal();
  onOpen?.(d);
  return d;
}
const showPassword = (name, password) => dialog(html`<h2>अस्थायी पासवर्ड</h2><p>${name} को यह पासवर्ड दें। यह दोबारा नहीं दिखेगा। पहली बार लॉगिन करने पर नया पासवर्ड बनाना होगा।</p><p><code class="pw">${password}</code></p><button class="btn primary" data-close>ठीक है</button>`);

function nav() {
  const cur = location.hash.split('/')[1]?.split('?')[0] || '';
  const items = !me || me.must_change ? [] : [
    ...(isEditor() ? [['', 'डैशबोर्ड'], ['queue', 'स्वीकृति कतार'], ['people', 'संवाददाता'], ['push', 'पुश'], ['analytics', 'आँकड़े'], ['audit', 'गतिविधि']] : [['', 'मेरा काम']]),
    ['new', 'नई खबर'], ...(isEditor() ? [['mine', 'मेरी खबरें']] : []), ['profile', 'प्रोफ़ाइल'], ...(me.role === 'admin' ? [['settings', 'सेटिंग']] : []),
  ];
  render(html`${items.map(([k, t]) => html`<a href="#/${k}" ${raw(k === cur ? 'aria-current="page"' : '')}>${t}</a>`)}${me ? html`<button id="logout">लॉगआउट</button>` : ''}`, $('#nav'));
  $('#logout')?.addEventListener('click', () => run(null, async () => {
    await api('POST', '/auth/logout');
    for (const k of Object.keys(localStorage)) if (k.startsWith('pd_backup_')) localStorage.removeItem(k);
    me = null; go('#/login');
  }));
}

/* ---------- Authentication ---------- */
const pages = {};
pages.login = () => {
  render(html`<div class="narrow"><section class="card"><h1>लॉगिन</h1>
    <form id="f"><label class="f">ईमेल या मोबाइल नंबर<input name="identifier" autocomplete="username" required></label>
    <label class="f">पासवर्ड<input name="password" type="password" autocomplete="current-password" required></label>
    <button class="btn primary">लॉगिन करें</button></form>
    <p class="row"><a href="#/forgot">पासवर्ड भूल गए?</a>${cfg.emailEnabled ? html`<a href="#/otp">OTP से लॉगिन</a>` : ''}</p></section>
    <section class="card"><h2>नए संवाददाता?</h2><p>आवेदन करें। संपादक की मंज़ूरी के बाद आप लॉगिन कर सकेंगे।</p><a class="btn" href="#/register">पंजीकरण करें</a></section></div>`);
  onSubmit($('#f'), async (v) => { me = (await api('POST', '/auth/login', v)).user; go('#/'); });
};
pages.register = () => {
  render(html`<div class="narrow"><section class="card"><h1>संवाददाता पंजीकरण</h1><form id="f">
    <label class="f">पूरा नाम<input name="name" autocomplete="name" maxlength="100" required></label>
    <label class="f">ईमेल<input name="email" type="email" autocomplete="email" required></label>
    <label class="f">मोबाइल नंबर<input name="mobile" type="tel" autocomplete="tel" required></label>
    <label class="f">जिला<select name="district" required>${options(cfg.districts, '', 'चुनें')}</select></label>
    <label class="f">प्रखंड / क्षेत्र<input name="area" maxlength="100"></label>
    <label class="f">पद<select name="designation">${options(cfg.designations)}</select></label>
    <label class="f">मान्यता / ID विवरण <small>(वैकल्पिक)</small><input name="accreditation" maxlength="200"></label>
    <label class="f">पासवर्ड <small>(कम से कम 8 अक्षर)</small><input name="password" type="password" minlength="8" autocomplete="new-password" required></label>
    <label class="c"><input type="checkbox" name="show_public" checked> मेरा नाम, फोटो और जिला वेबसाइट के "हमारे संवाददाता" में दिखाएं</label>
    <button class="btn primary">आवेदन भेजें</button> <a class="btn" href="#/login">वापस</a></form></section></div>`);
  onSubmit($('#f'), async (v) => {
    await api('POST', '/auth/register', v);
    render(html`<div class="narrow"><section class="card"><h1>आवेदन मिल गया</h1><p>संपादक की मंज़ूरी के बाद आप लॉगिन कर सकेंगे।</p><a class="btn" href="#/login">लॉगिन पेज</a></section></div>`);
  });
};
pages.forgot = () => {
  render(html`<div class="narrow"><section class="card"><h1>पासवर्ड रीसेट</h1>${cfg.emailEnabled
    ? html`<form id="f"><label class="f">ईमेल या मोबाइल नंबर<input name="identifier" required></label><button class="btn primary">रीसेट लिंक भेजें</button></form>`
    : html`<p>संपादक से संपर्क करें। वे आपको नया अस्थायी पासवर्ड देंगे।</p>`}<p><a href="#/login">वापस</a></p></section></div>`);
  if ($('#f')) onSubmit($('#f'), async (v) => { await api('POST', '/auth/forgot', v); toast('यदि खाता मौजूद है, तो उसके ईमेल पर लिंक भेजा गया है।'); });
};
pages.reset = (tok) => {
  render(html`<div class="narrow"><section class="card"><h1>नया पासवर्ड बनाएं</h1><form id="f"><label class="f">नया पासवर्ड<input name="password" type="password" minlength="8" autocomplete="new-password" required></label><button class="btn primary">सेव करें</button></form></section></div>`);
  onSubmit($('#f'), async (v) => { await api('POST', '/auth/reset', { ...v, token: tok }); toast('पासवर्ड बदल गया। अब लॉगिन करें।'); go('#/login'); });
};
pages.otp = () => {
  let identifier = '';
  render(html`<div class="narrow"><section class="card"><h1>OTP से लॉगिन</h1><form id="f"><label class="f">ईमेल या मोबाइल नंबर <small>(OTP आपके ईमेल पर आएगा)</small><input name="identifier" required></label><button class="btn primary">OTP भेजें</button></form>
    <form id="g" hidden><label class="f">6 अंकों का OTP<input name="code" inputmode="numeric" autocomplete="one-time-code" maxlength="6" required></label><button class="btn primary">लॉगिन करें</button></form><p><a href="#/login">वापस</a></p></section></div>`);
  onSubmit($('#f'), async (v) => { identifier = v.identifier; await api('POST', '/auth/otp/request', v); $('#g').hidden = false; $('#g input').focus(); toast('यदि खाता मौजूद है, तो OTP भेजा गया है।'); });
  onSubmit($('#g'), async (v) => { me = (await api('POST', '/auth/otp/verify', { ...v, identifier })).user; go('#/'); });
};
const passwordForm = () => html`<form id="pw"><label class="f">वर्तमान पासवर्ड<input name="current" type="password" autocomplete="current-password" required></label>
  <label class="f">नया पासवर्ड <small>(कम से कम 8 अक्षर)</small><input name="password" type="password" minlength="8" autocomplete="new-password" required></label><button class="btn primary">पासवर्ड बदलें</button></form>`;
const bindPassword = () => onSubmit($('#pw'), async (v) => { await api('POST', '/auth/password', v); me.must_change = 0; toast('पासवर्ड बदल गया।'); go('#/'); });

/* ---------- Article lists ---------- */
const articleItem = (a, showAuthor) => html`<div class="item">${a.image ? html`<img src="${a.image}" alt="" loading="lazy">` : ''}<div>
  <div class="row between"><a class="t" href="#/article/${a.id}">${a.breaking ? '⚡ ' : ''}${a.title || '(बिना शीर्षक)'}</a>${badge(a.status)}</div>
  <div class="muted">${showAuthor ? `${a.author_name} · ` : ''}${[a.district, a.category].filter(Boolean).join(' · ')}${a.district || a.category ? ' · ' : ''}${a.status === 'scheduled' ? `प्रकाशन: ${when(a.scheduled_at)}` : when(a.published_at || a.submitted_at || a.created_at)}</div>
  ${a.status === 'revisions' || a.status === 'rejected' ? (a.editor_note ? html`<div class="note">${a.editor_note}</div>` : '') : ''}
  ${a.publish_error ? html`<div class="err">${a.publish_error}</div>` : ''}
  ${a.url && a.status === 'published' ? html`<div class="muted"><strong>${num(a.views)}</strong> व्यूज · <a href="${a.url}" target="_blank" rel="noopener">वेबसाइट पर देखें</a></div>` : ''}</div></div>`;

let reporterNames = null;
async function listPage({ title, scope, preset = {} }) {
  const editor = scope !== 'mine';
  if (editor) reporterNames = (await api('GET', '/people?staff=1')).items.map((u) => [String(u.id), u.name]);
  render(html`<div class="row between"><h1>${title}</h1><a class="btn primary" href="#/new">नई खबर</a></div><div id="st"></div>
    <form class="card filters" id="f"><label>स्थिति<select name="status">${options(Object.entries(STATUS).filter(([k]) => !editor || k !== 'draft'), preset.status, 'सभी')}</select></label>
    <label>जिला<select name="district">${options([...cfg.districts, ...cfg.wideLocations], '', 'सभी')}</select></label><label>श्रेणी<select name="category">${options(cfg.categories, '', 'सभी')}</select></label>
    ${editor ? html`<label>संवाददाता<select name="reporter">${options(reporterNames, '', 'सभी')}</select></label>` : ''}
    <label>कब से<input type="date" name="from"></label><label>कब तक<input type="date" name="to"></label><label>खोजें<input type="search" name="q" placeholder="शीर्षक"></label></form>
    <section class="card"><div id="items"></div><div id="more"></div></section>`);
  let page = 1;
  let seq = 0;
  const load = async (append) => {
    const mine = ++seq;
    const q = new URLSearchParams({ ...values($('#f')), page, scope: scope || '' });
    const r = await api('GET', `/articles?${q}`);
    if (mine !== seq || !$('#items')) return;
    if (!append) $('#items').innerHTML = '';
    $('#items').insertAdjacentHTML('beforeend', String(html`${r.items.map((a) => articleItem(a, editor))}`) || (append ? '' : '<p class="muted">कोई खबर नहीं मिली।</p>'));
    render(r.total > page * 30 ? html`<button class="btn" id="mb">और दिखाएं</button>` : '', $('#more'));
    $('#mb')?.addEventListener('click', (e) => run(e.target, async () => { page += 1; await load(true); }));
  };
  const reload = () => run(null, async () => { page = 1; await load(false); });
  $('#f').addEventListener('change', reload);
  $('#f').addEventListener('submit', (e) => { e.preventDefault(); reload(); });
  await load(false);
}
async function myWork(title) {
  await listPage({ title, scope: 'mine' });
  const s = await api('GET', '/my/stats');
  if ($('#st')) render(html`<div class="stats">${stat('कुल जमा', num(s.submitted))}${stat('प्रकाशित', num(s.published))}${stat('स्वीकृति लंबित', num(s.pending))}${stat('कुल व्यूज', num(s.views))}</div>`, $('#st'));
}
pages.mine = () => myWork('मेरी खबरें');
pages.queue = (_a, q) => listPage({ title: 'खबरों की कतार', preset: { status: q.get('status') ?? 'pending' } });
pages[''] = async () => {
  if (!isEditor()) return myWork('मेरा काम');
  const [d, q] = await Promise.all([api('GET', '/dashboard'), api('GET', '/articles?status=pending')]);
  render(html`<h1>नमस्ते, ${me.name}</h1><div class="stats">${stat('स्वीकृति लंबित खबरें', num(d.pendingArticles), '#/queue')}${stat('शेड्यूल', num(d.scheduled), '#/queue?status=scheduled')}
    ${stat('नए आवेदन', num(d.pendingReporters), '#/people?status=pending')}${stat('सक्रिय संवाददाता', num(d.activeReporters), '#/people')}${stat('पुश सब्सक्राइबर', num(d.subscribers), '#/push')}${stat('कुल वेबसाइट व्यूज', num(d.totalViews), '#/analytics')}</div>
    ${cfg.bloggerConnected ? '' : html`<p class="card err">Blogger कनेक्ट नहीं है, इसलिए प्रकाशन बंद है।</p>`}
    <section class="card"><h2>स्वीकृति के लिए</h2>${q.items.length ? q.items.slice(0, 10).map((a) => articleItem(a, true)) : html`<p class="muted">सब देख लिया गया है।</p>`}</section>`);
};

/* ---------- Article editor ---------- */
/** Shrinks photos on the phone first: quicker on mobile data, and hosts such as Vercel refuse uploads over 4.5 MB. */
async function shrink(file) {
  try {
    const bmp = await createImageBitmap(file);
    const k = Math.min(1, 1600 / Math.max(bmp.width, bmp.height));
    const c = document.createElement('canvas');
    c.width = Math.round(bmp.width * k); c.height = Math.round(bmp.height * k);
    const g = c.getContext('2d');
    g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height);
    g.drawImage(bmp, 0, 0, c.width, c.height);
    const out = await new Promise((r) => { c.toBlob(r, 'image/jpeg', 0.85); });
    return out && out.size < file.size ? out : file;
  } catch { return file; } // a format this browser cannot open; the server may still manage
}
async function uploadImage(file) {
  toast('फोटो अपलोड हो रही है…');
  const small = await shrink(file);
  if (small.size > 4 * 1024 * 1024) throw new Error('यह फोटो बहुत बड़ी है। JPG फोटो चुनें।');
  const { url } = await api('POST', '/upload', small);
  toast('फोटो अपलोड हो गई।');
  return url;
}
const previewHtml = (v) => html`<div class="preview"><p class="muted">${v.district} · ${v.category}</p><h1>${v.title}</h1>${v.image ? html`<img src="${v.image}" alt="">` : ''}${v.summary ? html`<p><strong>${v.summary}</strong></p>` : ''}${raw(v.body)}</div>`;

pages.new = () => articlePage(null);
pages.article = async (id) => articlePage(await api('GET', `/articles/${Number(id)}`));

async function articlePage(data) {
  let a = data?.article || { status: 'draft', title: '', summary: '', body: '', district: me.district, category: '', image: '', tags: '', slug: '', author_id: me.id, version: 0 };
  const canEdit = data ? data.canEdit : true;
  const own = a.author_id === me.id;
  const ed = isEditor();
  const timeline = data?.trail.length ? html`<section class="card"><h2>गतिविधि</h2><ul class="plain">${data.trail.map((t) => html`<li><strong>${t.user_name}</strong> ने ${ACTIONS[t.action] || t.action}<br><span class="muted">${when(t.at)}${t.detail && !['published', 'scheduled'].includes(t.action) ? ` · ${t.detail}` : ''}</span></li>`)}</ul></section>` : '';
  const status = html`<section class="card"><div class="row between"><h2>स्थिति</h2>${badge(a.status)}</div>
    ${a.author_name ? html`<p>संवाददाता: ${a.author_name}</p>` : ''}${a.status === 'scheduled' ? html`<p>प्रकाशन: ${when(a.scheduled_at)}</p>` : ''}
    ${a.url && a.status === 'published' ? html`<p><strong>${num(a.views)}</strong> व्यूज<br><a href="${a.url}" target="_blank" rel="noopener">वेबसाइट पर देखें</a></p>` : ''}
    ${a.editor_note ? html`<div class="note">${a.editor_note}</div>` : ''}${a.publish_error ? html`<p class="err">${a.publish_error}</p>` : ''}</section>`;
  if (!canEdit) {
    render(html`<div class="cols"><section class="card">${previewHtml(a)}</section><div>${status}${timeline}</div></div>`);
    return;
  }

  const S = a.status;
  const can = (...l) => ed && data && l.includes(S);
  render(html`<div class="cols"><form class="card" id="f">
    <label class="f">शीर्षक<input name="title" maxlength="300" value="${a.title}"></label>
    <label class="f">उप-शीर्षक / सारांश<textarea name="summary" rows="2" maxlength="600">${a.summary}</textarea></label>
    <div class="grid"><label class="f">जिला<select name="district">${options([...cfg.districts, ...cfg.wideLocations], a.district, 'चुनें')}</select></label>
    <label class="f">श्रेणी<select name="category">${options(cfg.categories, a.category, 'चुनें')}</select></label></div>
    <label class="f">मुख्य फोटो<input type="file" id="img" accept="image/*"></label><div id="lead"></div><input type="hidden" name="image" value="${a.image}">
    <div class="tools" role="toolbar" aria-label="लेखन उपकरण">
      <button type="button" class="btn" data-c="bold" title="बोल्ड"><b>B</b></button><button type="button" class="btn" data-c="italic" title="इटैलिक"><i>I</i></button>
      <button type="button" class="btn" data-c="formatBlock" data-v="h2">उपशीर्षक</button><button type="button" class="btn" data-c="formatBlock" data-v="p">पैरा</button>
      <button type="button" class="btn" data-c="insertUnorderedList">सूची</button><button type="button" class="btn" data-c="formatBlock" data-v="blockquote">उद्धरण</button>
      <button type="button" class="btn" id="link">लिंक</button><button type="button" class="btn" id="pic">फोटो</button><button type="button" class="btn" id="yt">YouTube</button></div>
    <div class="rich" id="body" contenteditable="true" role="textbox" aria-multiline="true" aria-label="पूरी खबर" lang="hi" data-placeholder="पूरी खबर यहाँ लिखें…">${raw(a.body)}</div>
    <input type="file" id="picf" accept="image/*" hidden>
    ${ed ? html`<label class="f">SEO टैग <small>(कॉमा से अलग करें, वेबसाइट पर लेबल बनेंगे)</small><input name="tags" maxlength="300" value="${a.tags}"></label>
      <label class="f">अंग्रेज़ी URL <small>${a.blogger_id ? '(प्रकाशन के बाद नहीं बदलता)' : '(जैसे palamu-road-accident)'}</small><input name="slug" maxlength="60" value="${a.slug}" ${raw(a.blogger_id ? 'disabled' : '')}></label>
      <label class="c"><input type="checkbox" name="breaking" ${checked(a.breaking)}> ⚡ ब्रेकिंग न्यूज़ टिकर में दिखाएं (24 घंटे)</label>
      ${a.notification_id ? html`<p class="muted">इस खबर का पुश नोटिफिकेशन भेजा जा चुका है।</p>` : S === 'published' ? '' : html`<label class="c"><input type="checkbox" name="push_on_publish" ${checked(data ? a.push_on_publish : cfg.autoPush ?? true)}> 🔔 प्रकाशित होते ही पुश नोटिफिकेशन भेजें</label>`}` : ''}
    <div class="row"><button class="btn" value="save">${S === 'draft' ? 'ड्राफ्ट सेव करें' : 'बदलाव सेव करें'}</button>
      ${own && ['draft', 'revisions'].includes(S) ? html`<button class="btn primary" value="submit">स्वीकृति के लिए भेजें</button>` : ''}
      <button type="button" class="btn" id="preview">पूर्वावलोकन</button>${own && data && S === 'draft' ? html`<button type="button" class="btn" id="del">हटाएं</button>` : ''}</div></form>
    <div>${status}${data && ed && S !== 'draft' ? html`<section class="card"><h2>संपादकीय निर्णय</h2>
      ${can('pending', 'scheduled', 'revisions', 'rejected', 'archived') ? html`<p><button class="btn primary" data-act="publish">स्वीकृत कर अभी प्रकाशित करें</button></p>
        <label class="f">या समय चुनें<input type="datetime-local" id="at"></label><p><button class="btn" data-act="schedule">शेड्यूल करें</button></p>` : ''}
      <label class="f">टिप्पणी <small>(संवाददाता को दिखेगी)</small><textarea id="note" rows="3"></textarea></label>
      <div class="row">${can('pending', 'scheduled') ? html`<button class="btn" data-act="revisions">सुधार माँगें</button>` : ''}${can('pending', 'scheduled', 'revisions') ? html`<button class="btn" data-act="reject">अस्वीकार करें</button>` : ''}
      ${S !== 'archived' ? html`<button class="btn" data-act="archive">${S === 'published' ? 'वेबसाइट से हटाएं' : 'संग्रहित करें'}</button>` : ''}</div></section>` : ''}${timeline}</div></div>`);

  const form = $('#f');
  const body = $('#body');
  const backupKey = `pd_backup_${me.id}_${data ? a.id : 'new'}`;
  const read = () => ({ ...values(form), body: body.innerHTML, version: a.version });
  const showLead = () => render(form.image.value ? html`<img class="lead" src="${form.image.value}" alt="मुख्य फोटो"><button type="button" class="btn" id="rm">फोटो हटाएं</button>` : '', $('#lead'));

  // Field connections drop: keep unsaved text on this device until the server has it.
  let dirty = false;
  const touch = () => { dirty = true; try { localStorage.setItem(backupKey, JSON.stringify(read())); } catch { /* storage full */ } };
  const clearBackup = () => { dirty = false; localStorage.removeItem(backupKey); };
  try {
    const b = JSON.parse(localStorage.getItem(backupKey));
    if (b && b.version === a.version) {
      for (const i of form.elements) if (i.name in b) { if (i.type === 'checkbox') i.checked = b[i.name]; else i.value = b[i.name]; }
      body.innerHTML = b.body; dirty = true;
      toast('पिछली बार का बिना सेव किया लेख वापस लाया गया।');
    }
  } catch { /* ignore a damaged backup */ }
  showLead();
  form.addEventListener('input', touch);
  leaveGuard = () => !dirty || confirm('बदलाव सेव नहीं हुए हैं। फिर भी पेज छोड़ें? (लेख इस फोन पर सुरक्षित रहेगा)');

  document.execCommand('defaultParagraphSeparator', false, 'p');
  let range = null;
  const keep = () => { const s = getSelection(); if (s.rangeCount && body.contains(s.anchorNode)) range = s.getRangeAt(0).cloneRange(); };
  document.addEventListener('selectionchange', keep, { signal: pageSignal() });
  const restore = () => { body.focus(); if (range) { const s = getSelection(); s.removeAllRanges(); s.addRange(range); } };
  const insert = (h) => { restore(); document.execCommand('insertHTML', false, String(h)); touch(); };
  body.addEventListener('paste', (e) => {
    e.preventDefault();
    const lines = e.clipboardData.getData('text/plain').split(/\n+/).map((l) => l.trim()).filter(Boolean);
    document.execCommand('insertHTML', false, lines.length > 1 ? String(html`${lines.map((l) => html`<p>${l}</p>`)}`) : esc(lines[0] || ''));
  });
  $('.tools').addEventListener('mousedown', (e) => { if (e.target.closest('button')) e.preventDefault(); });
  $('.tools').addEventListener('click', (e) => {
    const b = e.target.closest('[data-c]');
    if (b) { restore(); document.execCommand(b.dataset.c, false, b.dataset.v || null); touch(); }
  });
  $('#link').addEventListener('click', () => {
    const u = prompt('लिंक का पता (https://…)');
    if (!u) return;
    if (!/^https?:\/\//.test(u)) { toast('लिंक https:// से शुरू होना चाहिए।', true); return; }
    restore();
    if (getSelection().isCollapsed) insert(html`<a href="${u}">${u}</a>`); else { document.execCommand('createLink', false, u); touch(); }
  });
  $('#yt').addEventListener('click', () => {
    const u = prompt('YouTube वीडियो का लिंक');
    if (!u) return;
    const m = /(?:youtu\.be\/|v=|shorts\/|embed\/|live\/)([\w-]{11})/.exec(u);
    if (!m) { toast('यह YouTube लिंक नहीं लगता।', true); return; }
    insert(html`<p><iframe src="https://www.youtube.com/embed/${m[1]}" width="560" height="315" allowfullscreen></iframe></p><p><br></p>`);
  });
  $('#pic').addEventListener('click', () => $('#picf').click());
  $('#picf').addEventListener('change', (e) => run($('#pic'), async () => { const f = e.target.files[0]; e.target.value = ''; if (f) insert(html`<p><img src="${await uploadImage(f)}" alt=""></p><p><br></p>`); }));
  $('#img').addEventListener('change', (e) => run(null, async () => { const f = e.target.files[0]; if (!f) return; form.image.value = await uploadImage(f); showLead(); touch(); }));
  $('#lead').addEventListener('click', (e) => { if (e.target.id === 'rm') { form.image.value = ''; $('#img').value = ''; showLead(); touch(); } });
  $('#preview').addEventListener('click', () => dialog(html`${previewHtml(read())}<button class="btn" data-close>बंद करें</button>`));
  $('#del')?.addEventListener('click', (e) => { if (confirm('यह ड्राफ्ट हमेशा के लिए हट जाएगा। हटाएं?')) run(e.target, async () => { await api('DELETE', `/articles/${a.id}`); clearBackup(); go('#/'); }); });

  const save = async () => {
    const r = data ? await api('PUT', `/articles/${a.id}`, read()) : await api('POST', '/articles', read());
    clearBackup();
    a = r.article;
    data = r;
    return a;
  };
  onSubmit(form, async (_v, btn) => {
    const isNew = !data;
    await save();
    if (btn?.value === 'submit') {
      // The draft is saved even if submission is refused, so move to its own page either way.
      try { await api('POST', `/articles/${a.id}/submit`); } catch (e) { if (isNew) history.replaceState(null, '', `#/article/${a.id}`); throw e; }
      toast('खबर स्वीकृति के लिए भेज दी गई।'); go(isEditor() ? '#/mine' : '#/');
    } else { toast('सेव हो गया।'); go(`#/article/${a.id}`); }
  });
  view.querySelectorAll('[data-act]').forEach((b) => b.addEventListener('click', () => {
    const action = b.dataset.act;
    const extra = { note: $('#note').value };
    if (action === 'schedule') { extra.scheduled_at = Date.parse($('#at').value); if (!extra.scheduled_at) { toast('तारीख और समय चुनें।', true); return; } }
    const push = form.push_on_publish?.checked;
    if (action === 'publish' && !confirm(push ? 'खबर अभी वेबसाइट पर प्रकाशित होगी और पुश नोटिफिकेशन जाएगा। आगे बढ़ें?' : 'खबर अभी वेबसाइट पर प्रकाशित होगी। आगे बढ़ें?')) return;
    if (action === 'archive' && S === 'published' && !confirm('खबर वेबसाइट से हट जाएगी। आगे बढ़ें?')) return;
    run(b, async () => {
      // Taking a story off the site must not first push edits to it.
      if (dirty && !(action === 'archive' && S === 'published')) await save();
      await api('POST', `/articles/${a.id}/action`, { action, version: a.version, ...extra });
      clearBackup();
      toast({ publish: 'खबर प्रकाशित हो गई।', schedule: 'खबर शेड्यूल हो गई।', revisions: 'सुधार के लिए भेज दी गई।', reject: 'खबर अस्वीकार की गई।', archive: 'खबर संग्रहित की गई।' }[action]);
      go(`#/article/${a.id}`);
    });
  }));
}

/* ---------- Profile ---------- */
const profileFields = (u) => html`<label class="f">पूरा नाम<input name="name" maxlength="100" value="${u.name}" required></label>
  <div class="grid"><label class="f">ईमेल<input name="email" type="email" value="${u.email}"></label><label class="f">मोबाइल<input name="mobile" type="tel" value="${u.mobile}"></label>
  <label class="f">पद<input name="designation" list="desig" maxlength="100" value="${u.designation}"><datalist id="desig">${options(cfg.designations)}</datalist></label>
  <label class="f">जिला<select name="district">${options(cfg.districts, u.district, '—')}</select></label><label class="f">प्रखंड / क्षेत्र<input name="area" maxlength="100" value="${u.area}"></label>
  <label class="f">मान्यता / ID विवरण<input name="accreditation" maxlength="200" value="${u.accreditation}"></label></div>
  <label class="f">परिचय<textarea name="bio" rows="3" maxlength="1500">${u.bio}</textarea></label>
  <label class="f">फोटो<input type="file" id="ph" accept="image/*"></label><input type="hidden" name="photo" value="${u.photo}"><div id="phv">${u.photo ? html`<img class="avatar big" src="${u.photo}" alt="">` : ''}</div>
  <label class="c"><input type="checkbox" name="show_public" ${checked(u.show_public)}> वेबसाइट के "हमारे संवाददाता" और बायलाइन में प्रोफ़ाइल दिखाएं</label>
  <label class="c"><input type="checkbox" name="show_phone" ${checked(u.show_phone)}> सार्वजनिक प्रोफ़ाइल पर मोबाइल नंबर दिखाएं</label>`;
const bindPhoto = (form) => $('#ph').addEventListener('change', (e) => run(null, async () => {
  if (!e.target.files[0]) return;
  form.photo.value = await uploadImage(e.target.files[0]);
  render(html`<img class="avatar big" src="${form.photo.value}" alt="">`, $('#phv'));
}));
pages.profile = () => {
  render(html`<div class="cols"><form class="card" id="f"><h1>मेरी प्रोफ़ाइल</h1>${profileFields(me)}
    <label class="f" id="cur" hidden>वर्तमान पासवर्ड <small>(ईमेल/मोबाइल बदलने के लिए)</small><input name="current" type="password" autocomplete="current-password"></label>
    <button class="btn primary">सेव करें</button></form><section class="card"><h2>पासवर्ड बदलें</h2>${passwordForm()}</section></div>`);
  const f = $('#f');
  bindPhoto(f); bindPassword();
  f.addEventListener('input', () => { $('#cur').hidden = f.email.value === (me.email || '') && f.mobile.value === (me.mobile || ''); });
  onSubmit(f, async (v) => { me = (await api('PUT', '/profile', v)).user; toast('प्रोफ़ाइल सेव हो गई।'); route(); });
};

/* ---------- Reporters database ---------- */
pages.people = async (id, q) => {
  if (id === 'add') return personAdd();
  if (id) return personPage(Number(id));
  render(html`<div class="row between"><h1>संवाददाता डेटाबेस</h1><div class="row"><a class="btn" id="csv" download>CSV डाउनलोड</a><a class="btn primary" href="#/people/add">नया जोड़ें</a></div></div>
    <form class="card filters" id="f"><label>खोजें<input type="search" name="q" placeholder="नाम, मोबाइल, ईमेल"></label><label>जिला<select name="district">${options(cfg.districts, '', 'सभी')}</select></label>
    <label>स्थिति<select name="status">${options(Object.entries(PEOPLE), q.get('status') || '', 'सभी')}</select></label><label>जुड़े (कब से)<input type="date" name="joined_from"></label><label>जुड़े (कब तक)<input type="date" name="joined_to"></label>
    <label>क्रम<select name="sort">${options([['', 'नए पहले'], ['views', 'सबसे अधिक व्यूज'], ['published', 'सबसे अधिक प्रकाशित'], ['approval', 'स्वीकृति दर']], '')}</select></label>
    ${me.role === 'admin' ? html`<label class="c"><input type="checkbox" name="staff"> संपादक भी</label>` : ''}</form><section class="card scroll" id="items"></section>`);
  const load = async () => {
    const v = values($('#f'));
    if (!v.staff) delete v.staff;
    const qs = new URLSearchParams(v);
    $('#csv').href = `/api/people.csv?${qs}`;
    const { items } = await api('GET', `/people?${qs}`);
    if (!$('#items')) return;
    render(items.length ? html`<table><thead><tr><th>नाम</th><th>जिला</th><th>स्थिति</th><th>जुड़े</th><th class="n">जमा</th><th class="n">प्रकाशित</th><th class="n">स्वीकृति</th><th class="n">व्यूज</th></tr></thead><tbody>
      ${items.map((u) => html`<tr><td><a href="#/people/${u.id}"><strong>${u.name}</strong></a><br><span class="muted">${u.designation || { editor: 'संपादक', admin: 'एडमिन' }[u.role]}</span></td><td>${u.district || '—'}</td><td>${badge(u.status, PEOPLE)}</td><td>${date(u.created_at)}</td>
      <td class="n">${num(u.stats.submitted)}</td><td class="n">${num(u.stats.published)}</td><td class="n">${u.stats.approval === null ? '—' : `${u.stats.approval}%`}</td><td class="n">${num(u.stats.views)}</td></tr>`)}</tbody></table>` : html`<p class="muted">कोई संवाददाता नहीं मिला।</p>`, $('#items'));
  };
  $('#f').addEventListener('change', () => run(null, load));
  $('#f').addEventListener('submit', (e) => { e.preventDefault(); run(null, load); });
  await load();
};
function personAdd() {
  render(html`<div class="narrow"><form class="card" id="f"><h1>नया खाता जोड़ें</h1><label class="f">पूरा नाम<input name="name" required></label><label class="f">ईमेल<input name="email" type="email"></label><label class="f">मोबाइल<input name="mobile" type="tel"></label>
    <label class="f">पद<select name="designation">${options(cfg.designations, '', '—')}</select></label><label class="f">जिला<select name="district">${options(cfg.districts, '', '—')}</select></label><label class="f">प्रखंड / क्षेत्र<input name="area"></label>
    ${me.role === 'admin' ? html`<label class="f">भूमिका<select name="role">${options([['reporter', 'संवाददाता'], ['editor', 'संपादक'], ['admin', 'एडमिन']], 'reporter')}</select></label>` : ''}<button class="btn primary">खाता बनाएं</button></form></div>`);
  onSubmit($('#f'), async (v) => { const r = await api('POST', '/people', v); go(`#/people/${r.id}`); showPassword(v.name, r.password); });
}
async function personPage(id) {
  const { user: u, stats: s, monthly, trail } = await api('GET', `/people/${id}`);
  const setStatus = (to, t, cls = '') => html`<button type="button" class="btn ${cls}" data-to="${to}">${t}</button>`;
  render(html`<div class="row between"><h1>${u.name} ${badge(u.status, PEOPLE)}</h1><div class="row">
    ${u.status === 'pending' ? html`${setStatus('active', 'स्वीकृत करें', 'primary')}${setStatus('rejected', 'अस्वीकार करें')}` : u.id === me.id ? '' : u.status === 'active' ? setStatus('suspended', 'निलंबित करें') : setStatus('active', 'सक्रिय करें', 'primary')}
    <button type="button" class="btn" id="rp">पासवर्ड रीसेट</button></div></div>
    <div class="stats">${stat('कुल जमा', num(s.submitted))}${stat('प्रकाशित', num(s.published))}${stat('स्वीकृति दर', s.approval === null ? '—' : `${s.approval}%`)}${stat('30 दिन में प्रकाशित', num(s.published30))}${stat('कुल व्यूज', num(s.views))}</div>
    <div class="cols"><form class="card" id="f">${profileFields(u)}<button class="btn primary">सेव करें</button></form><div>
    <section class="card"><h2>महीनेवार प्रकाशन</h2>${monthly.length ? html`<ul class="plain">${monthly.map((m) => html`<li class="row between"><span>${new Date(`${m.month}-15`).toLocaleDateString('hi-IN', { month: 'long', year: 'numeric' })}</span><strong>${m.n}</strong></li>`)}</ul>` : html`<p class="muted">अभी कोई खबर प्रकाशित नहीं।</p>`}</section>
    <section class="card"><h2>खाता गतिविधि</h2><p class="muted">जुड़े: ${date(u.created_at)} · अंतिम लॉगिन: ${when(u.last_login)}</p><ul class="plain">${trail.map((t) => html`<li><strong>${t.user_name}</strong> ने ${ACTIONS[t.action] || t.action}<br><span class="muted">${when(t.at)}</span></li>`)}</ul></section></div></div>`);
  const f = $('#f');
  bindPhoto(f);
  onSubmit(f, async (v) => { await api('PUT', `/people/${id}`, v); toast('सेव हो गया।'); route(); });
  view.querySelectorAll('[data-to]').forEach((b) => b.addEventListener('click', () => {
    if (b.dataset.to === 'suspended' && !confirm(`${u.name} तुरंत लॉगआउट हो जाएंगे। निलंबित करें?`)) return;
    run(b, async () => { await api('POST', `/people/${id}/status`, { status: b.dataset.to }); route(); });
  }));
  $('#rp').addEventListener('click', (e) => { if (confirm('पुराना पासवर्ड काम नहीं करेगा। नया अस्थायी पासवर्ड बनाएं?')) run(e.target, async () => { showPassword(u.name, (await api('POST', `/people/${id}/reset-password`)).password); }); });
}

/* ---------- Push, analytics, audit, settings ---------- */
const audienceText = (a) => (a.type === 'all' ? 'सभी' : a.type === 'match' ? [a.district, a.category].join(' + ') : a.value);
pages.push = async () => {
  const d = await api('GET', '/notifications');
  render(html`<h1>पुश नोटिफिकेशन</h1><div class="stats">${stat('सक्रिय सब्सक्राइबर', num(d.subscribers))}${stat('नई खबर पर अपने-आप पुश', d.autoPush ? 'चालू' : 'बंद')}</div>
    ${d.enabled ? '' : html`<p class="card err">पुश सेवा चालू नहीं है। सर्वर पर VAPID कुंजियाँ भरें।</p>`}
    <form class="card" id="f"><h2>ब्रेकिंग अलर्ट भेजें</h2><label class="f">शीर्षक<input name="title" maxlength="120" required></label><label class="f">छोटा संदेश<textarea name="body" rows="2" maxlength="240"></textarea></label>
    <label class="f">लिंक<input name="url" type="url" placeholder="${cfg.siteUrl}"></label><label class="f">फोटो<input type="file" id="img" accept="image/*"></label><input type="hidden" name="image"><div id="lead"></div>
    <div class="grid"><label class="f">किसे भेजें<select name="type">${options([['all', 'सभी सब्सक्राइबर'], ['district', 'जिला अनुसार'], ['category', 'श्रेणी अनुसार']], 'all')}</select></label><label class="f" id="vw" hidden>चुनें<select name="value"></select></label></div>
    <p class="muted" id="hint" hidden>जिन पाठकों ने कोई पसंद नहीं चुनी है, उन्हें भी यह सूचना जाएगी।</p><button class="btn primary">भेजें</button></form>
    <section class="card scroll"><h2>इतिहास</h2>${d.history.length ? html`<table><thead><tr><th>सूचना</th><th>किसे</th><th class="n">भेजे</th><th class="n">पहुँचे</th><th class="n">विफल</th><th class="n">क्लिक</th><th class="n">CTR</th></tr></thead><tbody>
    ${d.history.map((n) => html`<tr><td><a href="${n.url}" target="_blank" rel="noopener">${n.title}</a><br><span class="muted">${when(n.created_at)} · ${n.article_id ? 'खबर के साथ' : n.by_name}</span></td><td>${audienceText(n.audience)}</td><td class="n">${num(n.sent)} / ${num(n.recipients)}</td><td class="n">${num(n.delivered)}</td><td class="n">${num(n.failed)}</td><td class="n">${num(n.clicked)}</td><td class="n">${n.sent ? `${((n.clicked / n.sent) * 100).toFixed(1)}%` : '—'}</td></tr>`)}</tbody></table>` : html`<p class="muted">अभी कोई सूचना नहीं भेजी गई।</p>`}</section>`);
  const f = $('#f');
  f.type.addEventListener('change', () => {
    const t = f.type.value;
    $('#vw').hidden = $('#hint').hidden = t === 'all';
    render(options(t === 'district' ? cfg.districts : cfg.categories), f.value);
  });
  $('#img').addEventListener('change', (e) => run(null, async () => { if (e.target.files[0]) { f.image.value = await uploadImage(e.target.files[0]); render(html`<img class="lead" src="${f.image.value}" alt="">`, $('#lead')); } }));
  onSubmit(f, async (v) => {
    if (!confirm('यह सूचना तुरंत पाठकों को जाएगी और वापस नहीं ली जा सकती। भेजें?')) return;
    await api('POST', '/notifications', { ...v, audience: { type: v.type, value: v.value } });
    toast('सूचना भेजी जा रही है।'); route();
  });
};
pages.analytics = async (range = 'today') => {
  const R = { today: 'आज', week: '7 दिन', month: '30 दिन', all: 'अब तक' };
  if (!R[range]) range = 'today';
  const d = await api('GET', `/analytics?range=${range}`);
  const table = (title, rows) => html`<section class="card scroll"><h2>${title}</h2>${rows.length ? html`<table><thead><tr><th>नाम</th><th class="n">खबरें</th><th class="n">व्यूज</th></tr></thead><tbody>${rows.map((r) => html`<tr><td>${r.id ? html`<a href="#/people/${r.id}">${r.name}</a>` : r.name}</td><td class="n">${num(r.posts)}</td><td class="n">${num(r.views)}</td></tr>`)}</tbody></table>` : html`<p class="muted">इस अवधि में कोई व्यू नहीं।</p>`}</section>`;
  render(html`<div class="row between"><h1>आँकड़े</h1><div class="row">${Object.entries(R).map(([k, t]) => html`<a class="btn ${k === range ? 'primary' : ''}" href="#/analytics/${k}">${t}</a>`)}</div></div>
    <div class="stats">${stat('कुल वेबसाइट व्यूज (पुराने आँकड़े सहित)', num(d.total))}</div>
    <section class="card scroll"><h2>सबसे अधिक पढ़ी गई खबरें: ${R[range]}</h2>${d.top.length ? html`<table><thead><tr><th>खबर</th><th>जिला</th><th>श्रेणी</th><th class="n">व्यूज</th></tr></thead><tbody>${d.top.map((p) => html`<tr><td><a href="${cfg.siteUrl + p.path}" target="_blank" rel="noopener">${p.title}</a><br><span class="muted">${date(p.published_at)}</span></td><td>${p.district || '—'}</td><td>${p.category || '—'}</td><td class="n">${num(p.views)}</td></tr>`)}</tbody></table>` : html`<p class="muted">इस अवधि में कोई व्यू नहीं।</p>`}</section>
    <div class="cols half">${table('जिला अनुसार', d.byDistrict)}${table('श्रेणी अनुसार', d.byCategory)}</div>${table('संवाददाता अनुसार', d.byReporter)}`);
};
pages.audit = async () => {
  render(html`<h1>गतिविधि लॉग</h1><section class="card scroll"><table><thead><tr><th>समय</th><th>किसने</th><th>क्या किया</th><th>विवरण</th></tr></thead><tbody id="items"></tbody></table><p id="more"></p></section>`);
  const load = async (before) => {
    const { items } = await api('GET', `/audit${before ? `?before=${before}` : ''}`);
    $('#items')?.insertAdjacentHTML('beforeend', String(html`${items.map((t) => html`<tr><td>${when(t.at)}</td><td>${t.user_name}</td><td>${ACTIONS[t.action] || t.action}</td><td>${t.article_id ? html`<a href="#/article/${t.article_id}">${t.article_title || `#${t.article_id}`}</a> ` : ''}<span class="muted">${t.detail}</span></td></tr>`)}`));
    render(items.length === 100 ? html`<button class="btn" id="mb">और दिखाएं</button>` : '', $('#more'));
    $('#mb')?.addEventListener('click', (e) => run(e.target, () => load(items.at(-1).id)));
  };
  await load();
};
pages.settings = async () => {
  const s = await api('GET', '/settings');
  const on = (b) => (b ? 'जुड़ा हुआ' : 'नहीं जुड़ा');
  render(html`<div class="narrow"><h1>सेटिंग</h1><form class="card" id="f"><label class="c"><input type="checkbox" name="autoPush" ${checked(s.autoPush)}> नई खबरों पर पुश नोटिफिकेशन पहले से चुना रहे</label>
    <label class="f">पुराने कुल व्यूज (बेसलाइन) <small>वेबसाइट की संख्या = यह + ${num(s.counted)} नए गिने गए व्यूज</small><input name="baseline" type="number" min="0" value="${s.baseline}" required></label><button class="btn primary">सेव करें</button></form>
    <section class="card"><h2>सेवाएँ</h2><ul class="plain"><li>Blogger: ${on(s.bloggerConnected)}</li><li>पुश नोटिफिकेशन: ${on(s.pushEnabled)}</li><li>ईमेल (पासवर्ड रीसेट, OTP): ${on(s.emailEnabled)}</li></ul></section></div>`);
  onSubmit($('#f'), async (v) => { await api('PUT', '/settings', v); toast('सेव हो गया।'); });
};

/* ---------- Router ---------- */
let leaveGuard = null;
let pageAbort = null;
const pageSignal = () => pageAbort.signal;
let current = null;
const OPEN = ['login', 'register', 'forgot', 'reset', 'otp'];
async function route() {
  if (leaveGuard && current !== null && location.hash !== current && !leaveGuard()) { history.replaceState(null, '', current); return; }
  leaveGuard = null;
  current = location.hash;
  pageAbort?.abort(); pageAbort = new AbortController();
  document.querySelectorAll('dialog:not(:has(code.pw))').forEach((d) => d.close());
  const [pathPart, qs] = location.hash.replace(/^#\/?/, '').split('?');
  const [name, arg] = pathPart.split('/');
  nav();
  if (!me && !OPEN.includes(name)) { go('#/login'); return; }
  if (me?.must_change) {
    render(html`<div class="narrow"><section class="card"><h1>नया पासवर्ड बनाएं</h1><p>आगे बढ़ने से पहले अस्थायी पासवर्ड बदलें।</p>${passwordForm()}</section></div>`);
    bindPassword(); return;
  }
  if (me && OPEN.includes(name) && name !== 'reset') { go('#/'); return; }
  try {
    await (Object.hasOwn(pages, name) ? pages[name] : pages[''])(arg, new URLSearchParams(qs));
    window.scrollTo(0, 0);
  } catch (e) { render(html`<section class="card"><p class="err">${e.message}</p><button class="btn" id="again">दोबारा कोशिश करें</button></section>`); $('#again').addEventListener('click', route); }
}
window.addEventListener('hashchange', route);
(async () => {
  try {
    [cfg, { user: me }] = await Promise.all([api('GET', '/config'), api('GET', '/auth/me')]);
    route();
  } catch (e) { render(html`<section class="card"><p class="err">${e.message}</p></section>`); }
})();
