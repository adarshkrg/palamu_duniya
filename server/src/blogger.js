'use strict';
/** Minimal Blogger API v3 client using an offline OAuth refresh token. */
class Blogger {
  constructor(cfg, fetchImpl = fetch) { this.c = cfg; this.fetch = fetchImpl; this.tok = null; }

  get configured() {
    const c = this.c;
    return Boolean(c.blogId && c.clientId && c.clientSecret && c.refreshToken);
  }
  async accessToken() {
    if (this.tok && this.tok.exp > Date.now() + 60_000) return this.tok.value;
    const r = await this.fetch(this.c.tokenUrl, {
      method: 'POST',
      signal: AbortSignal.timeout(20_000),
      body: new URLSearchParams({
        client_id: this.c.clientId, client_secret: this.c.clientSecret,
        refresh_token: this.c.refreshToken, grant_type: 'refresh_token',
      }),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`Google लॉगिन विफल (${j.error || r.status})। blogger-auth दोबारा चलाएं।`);
    this.tok = { value: j.access_token, exp: Date.now() + j.expires_in * 1000 };
    return this.tok.value;
  }
  async call(method, path, body) {
    if (!this.configured) throw new Error('Blogger कनेक्ट नहीं है। सर्वर पर BLOGGER_* सेटिंग्स भरें।');
    const r = await this.fetch(`${this.c.apiBase}/blogs/${this.c.blogId}/posts${path}`, {
      method,
      signal: AbortSignal.timeout(30_000),
      headers: { authorization: `Bearer ${await this.accessToken()}`, 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`Blogger त्रुटि ${r.status}: ${j.error?.message || 'अज्ञात'}`);
    return j;
  }
  createDraft(post) { return this.call('POST', '?isDraft=true', post); }
  get(id) { return this.call('GET', `/${id}?view=ADMIN`); }
  publish(id) { return this.call('POST', `/${id}/publish`); }
  patch(id, post) { return this.call('PATCH', `/${id}`, post); }
  revert(id) { return this.call('POST', `/${id}/revert`); }
}
module.exports = { Blogger };
