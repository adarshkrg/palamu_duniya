'use strict';
// Run on a computer with a browser, signed in as an admin of the blog.
// Prints the BLOGGER_REFRESH_TOKEN for .env.
const http = require('node:http');
const crypto = require('node:crypto');
const { loadConfig } = require('../src/config');

const { blogger: c } = loadConfig();
if (!c.clientId || !c.clientSecret) { console.error('Set BLOGGER_CLIENT_ID and BLOGGER_CLIENT_SECRET in .env first.'); process.exit(1); }
const state = crypto.randomBytes(16).toString('hex');
const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, redirect);
  if (!u.searchParams.has('state')) { res.writeHead(404).end(); return; }
  if (u.searchParams.get('state') !== state || !u.searchParams.get('code')) { res.writeHead(400).end('Authorisation failed.'); return; }
  const r = await fetch(c.tokenUrl, {
    method: 'POST',
    body: new URLSearchParams({ code: u.searchParams.get('code'), client_id: c.clientId, client_secret: c.clientSecret, redirect_uri: redirect, grant_type: 'authorization_code' }),
  });
  const j = await r.json();
  if (!j.refresh_token) { res.end('No refresh token returned. See the terminal.'); console.error(j.error_description || j); process.exit(1); }
  res.end('Done. Return to the terminal.');
  console.log(`\nBLOGGER_REFRESH_TOKEN=${j.refresh_token}`);
  const blogs = await (await fetch(`${c.apiBase}/users/self/blogs`, { headers: { authorization: `Bearer ${j.access_token}` } })).json();
  for (const b of blogs.items || []) console.log(`BLOGGER_BLOG_ID=${b.id}   # ${b.name} ${b.url}`);
  process.exit(0);
});
let redirect;
server.listen(0, '127.0.0.1', () => {
  redirect = `http://127.0.0.1:${server.address().port}`;
  const q = new URLSearchParams({ client_id: c.clientId, redirect_uri: redirect, response_type: 'code', scope: 'https://www.googleapis.com/auth/blogger', access_type: 'offline', prompt: 'consent', state });
  console.log(`Open this address in your browser:\n\nhttps://accounts.google.com/o/oauth2/v2/auth?${q}`);
});
