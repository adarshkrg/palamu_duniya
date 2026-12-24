'use strict';
const path = require('node:path');

const int = (v, d) => (v === undefined || v === '' || Number.isNaN(Number(v)) ? d : Number(v));
const origin = (u) => new URL(u).origin;

function loadConfig(env = process.env) {
  const dataDir = path.resolve(env.DATA_DIR || path.join(__dirname, '..', 'data'));
  const publicUrl = origin(env.PUBLIC_URL || env.RENDER_EXTERNAL_URL || 'http://localhost:3000');
  const siteUrl = origin(env.SITE_URL || 'https://www.palamuduniya.com');
  return {
    port: int(env.PORT, 3000),
    dataDir,
    dbFile: env.DB_FILE || path.join(dataDir, 'newsroom.db'),
    uploadDir: path.join(dataDir, 'uploads'),
    publicUrl,
    siteUrl,
    // Origins whose pages may call the public API (views, ticker, reporters).
    siteOrigins: (env.SITE_ORIGINS || siteUrl).split(',').map((s) => s.trim()).filter(Boolean).map(origin),
    // Number of reverse proxies in front of the app. Wrong values make every reader share one IP.
    trustProxy: int(env.TRUST_PROXY, 0),
    baselineViews: int(env.BASELINE_VIEWS, 19198),
    viewWindowMs: int(env.VIEW_WINDOW_MINUTES, 360) * 60_000,
    viewIpCap: int(env.VIEW_IP_CAP, 20),
    blogger: {
      blogId: env.BLOGGER_BLOG_ID || '',
      clientId: env.BLOGGER_CLIENT_ID || '',
      clientSecret: env.BLOGGER_CLIENT_SECRET || '',
      refreshToken: env.BLOGGER_REFRESH_TOKEN || '',
      apiBase: env.BLOGGER_API_BASE || 'https://www.googleapis.com/blogger/v3',
      tokenUrl: env.GOOGLE_TOKEN_URL || 'https://oauth2.googleapis.com/token',
    },
    vapid: {
      publicKey: env.VAPID_PUBLIC_KEY || '',
      privateKey: env.VAPID_PRIVATE_KEY || '',
      subject: env.VAPID_SUBJECT || siteUrl,
    },
    smtpUrl: env.SMTP_URL || '',
    mailFrom: env.MAIL_FROM || '',
  };
}
module.exports = { loadConfig };
