# Palamu Duniya newsroom upgrade

Adds web push, real view counts, and reporter/editor logins to palamuduniya.com. Blogger stays the public website.

| Part | What it is |
|---|---|
| `theme/palamu-duniya-blogger-theme.xml` | The Blogger theme (v39). The first commit holds v38.2 as received, so `git log -p theme` shows every change. |
| `server/` | A Node 22 service (SQLite file, or Turso in the cloud) for a subdomain such as `newsroom.palamuduniya.com`: logins, approvals, views, push. |

Blogger cannot store view counts, hold logins, or host the service worker that web push needs, which is why there is a separate server. Approved stories are published to Blogger through its official API.

## Set up

You need a small Linux server with Docker, and a DNS record pointing `newsroom.palamuduniya.com` at it.

1. **Settings.** Copy `server/.env.example` to `server/.env`.
2. **Push keys.** In `server/`, run `npm ci`, then `npm run vapid-keys`, and paste the two lines into `.env`. Back these up; replacing them loses every subscriber.
3. **Connect Blogger.**
   - In Google Cloud Console, create a project, enable **Blogger API v3**, and set up the OAuth consent screen. **Publish the app to production**: in "Testing" mode Google expires the login after 7 days and publishing stops.
   - Create an OAuth client of type **Desktop app** and put its ID and secret in `.env`.
   - On a computer with a browser, run `npm run blogger-auth`, sign in with an account that is an admin of the blog, and paste the printed lines into `.env`.
4. **Email (optional).** Fill `SMTP_URL` and `MAIL_FROM` for password-reset links and OTP login. Without it, editors issue temporary passwords.
5. **Baseline.** Set `BASELINE_VIEWS` to the total Blogger shows on launch day.
6. **Start.** `docker compose up -d --build`
7. **First admin.** `docker compose exec newsroom node scripts/create-admin.js "Full Name" email@example.com`
8. **Theme, last.** If you used another address, change `PD_NEWSROOM` near the bottom of the theme file. In Blogger, back up the current theme (Theme → ▾ → Backup), then Restore with this file.

After step 8, publish a test story, subscribe on a phone, and send a broadcast.

### Historic views per article

v38.2 showed invented per-article numbers (a value computed from the URL), so there is nothing real to carry over from the theme. Articles start from zero unless you copy real counts from Blogger's Stats page into a CSV of `post URL,views`:

    docker compose cp views.csv newsroom:/tmp/views.csv
    docker compose exec newsroom node scripts/import-views.js /tmp/views.csv

This does not change the site total, which already includes them.

### Backup

Everything is in the `newsroom-data` volume: `newsroom.db` and `uploads/`. **Published photos are served from `uploads/`, so losing it breaks images on live stories.** For a consistent copy of the database while running:

    docker compose exec newsroom node -e "require('@libsql/client').createClient({url:'file:/data/newsroom.db'}).execute(\"VACUUM INTO '/data/backup.db'\")"

### Hosting without managing a server

`render.yaml` sets the server up on [Render](https://render.com) (New → Blueprint) in place of the Docker steps. Create the first admin from the service's Shell tab: `node scripts/create-admin.js "Full Name" email@example.com`.

### Hosting on Vercel

The database goes to Turso and photos go to Vercel Blob; Vercel keeps nothing on disk.

1. Import the repo and set **Root Directory** to `server`.
2. Under **Storage**, connect a **Turso** database (sets `TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN`) and a **Blob** store with **public** access.
3. Under **Settings → Environment Variables**, add `ADMIN_EMAIL` and `ADMIN_PASSWORD` (8+ characters) for the first login, the two `VAPID_...` keys, `VAPID_SUBJECT`, and the `BLOGGER_...` values. Add `PUBLIC_URL` once a custom domain is connected. Leave `TRUST_PROXY` and `DATA_DIR` unset.
4. Redeploy. The first admin is created on the first visit; the password must then be changed.

- **Schedules.** Vercel has no timers, so scheduled stories and queued push are processed whenever a reader or editor has a page open (pages call in every 30 seconds). With no visitors at all, they wait. For exact timing, have a free uptime pinger open `/api/cron` every minute, or on Vercel Pro change the schedule in `vercel.json` to `* * * * *`.
- **Usage.** Those 30-second refreshes also count as function calls. Watch usage in the Vercel dashboard after launch.
- **Plan.** Vercel's free Hobby plan is for non-commercial use only.
- **Scripts** such as `import-views` run from your computer with the Turso values in `server/.env`.
- **Backup** with `turso db shell <name> .dump`. Published photos are served from Blob, so do not delete that store.

## How it behaves

- **Roles.** Reporters write and submit. Editors review, publish, send push, and manage reporters. Admins also manage editor accounts and settings.
- **Views.** One per reader per page every 6 hours, only when the page is on screen, with known bots ignored. Counts refresh every 30 seconds. Only posts in the Blogger feed can collect views; the feed is re-read every 15 minutes.
- **Site total** = baseline + every counted page view, including the home and label pages.
- **Push.** Readers may follow districts and categories; those who choose nothing get everything. A story triggers at most one automatic push, sent to readers whose choices match it. Stories written directly in Blogger do not push; send a broadcast.
- **iPhone.** Apple allows web push only after the reader adds the page to their Home Screen. The subscribe page explains how.
- **SEO.** Tags become Blogger labels, and "अंग्रेज़ी URL" sets the permalink. Blogger's API has no field for the search description.
- **Approval rate** = published ÷ (published + rejected).
- **Breaking** stories lead the ticker for 24 hours.

## Development

    cd server && npm ci && npm test

Tests use a fake Blogger and a fake push service. To run locally: `PUBLIC_URL=http://localhost:3000 npm start`.
