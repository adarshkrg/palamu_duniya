'use strict';
const path = require('node:path');

const int = (v, d) => (v === undefined || v === '' || Number.isNaN(Number(v)) ? d : Number(v));
const origin = (u) => new URL(u).origin;

function loadConfig(raw = process.env) {
  // Values pasted into a dashboard often carry a stray space or newline.
  const env = Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, String(v).trim()]));
  const serverless = Boolean(env.VERCEL);
  const https = (h) => (h ? `https://${h}` : '');
  const dataDir = path.resolve(env.DATA_DIR || path.join(__dirname, '..', 'data'));
  const publicUrl = origin(env.PUBLIC_URL || env.RENDER_EXTERNAL_URL || https(env.VERCEL_PROJECT_PRODUCTION_URL) || 'http://localhost:3000');
  const siteUrl = origin(env.SITE_URL || 'https://www.palamuduniya.com');
  return {
    port: int(env.PORT, 3000),
    dataDir,
    serverless,
    // Turso in the cloud, or a SQLite file on this machine.
    dbUrl: env.TURSO_DATABASE_URL || (serverless ? '' : `file:${path.join(dataDir, 'newsroom.db').replace(/\\/g, '/')}`),
    dbToken: env.TURSO_AUTH_TOKEN || '',
    blobStorage: Boolean(env.BLOB_READ_WRITE_TOKEN || env.BLOB_STORE_ID),
    adminEmail: env.ADMIN_EMAIL || '',
    adminPassword: env.ADMIN_PASSWORD || '',
    uploadDir: path.join(dataDir, 'uploads'),
    publicUrl,
    // Vercel also serves the app at per-deployment addresses; logging in must work there too.
    selfOrigins: [publicUrl, https(env.VERCEL_URL), https(env.VERCEL_BRANCH_URL)].filter(Boolean).map(origin),
    siteUrl,
    // Origins whose pages may call the public API (views, ticker, reporters).
    siteOrigins: (env.SITE_ORIGINS || siteUrl).split(',').map((s) => s.trim()).filter(Boolean).map(origin),
    // Number of reverse proxies in front of the app. Wrong values make every reader share one IP.
    trustProxy: int(env.TRUST_PROXY, serverless ? 1 : 0),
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
