# Worklog

A self-hosted time tracker for work across clients. Groups (like **WS** and **Freelance**) hold sub-clients, tasks sit on a kanban board, and one-tap timers log the time. Hours roll up from sub-clients into their group.

- **Board:** To do → Doing → Done, with drag and drop, a client filter and live timers on cards
- **Today (phone first):** big running timer, overdue tasks first, one-tap start
- **Timers:** one runs at a time; starting a task stops the last one and moves the task to Doing
- **Timesheet:** week-by-week entries with manual add, edit and delete
- **Reminders:** due or follow-up dates per task, overdue in red, badge in the sidebar
- **Reports:** week, month or year totals, hours per day (or per month for a year) by group, hours by client and sub-client, and earnings from hourly rates (sub-clients inherit their parent's rate)
- **Export:** CSV of the selected week, month or year for invoices
- **Backup:** one zip with your data and win proof files, and a restore from that zip (on the Account page)
- **Wins:** a career log with date, what you did, result, stakeholders, company goal and word-for-word feedback. Proof is a link, an uploaded screenshot or PDF (10 MB max), or both. On Fridays a banner nudges you until you log a win for that week
- **Light and dark mode**, password login, and installable to your phone's home screen

No dependencies: Node 22's built-in SQLite, plain HTML/CSS/JS, no build step.

## Run with Docker (Raspberry Pi or any server)

```bash
git clone https://github.com/tlowndes/Worklog.git
cd Worklog
cp .env.example .env        # then set APP_PASSWORD in .env
docker compose up -d --build
```

Open `http://<pi-ip>:3000`. Your data lives in `./data/worklog.db`, and win proof files in `./data/uploads`. Download a backup zip from the Account page regularly; it holds both.

Update to a new version:

```bash
git pull && docker compose up -d --build
```

## Run without Docker

Needs Node 22.13 or newer.

```bash
APP_PASSWORD=your-password npm start
```

## Users

Log in with a username and password. The first admin is created from `APP_PASSWORD` the first time the app starts (username `admin`, or set `ADMIN_USERNAME`). After that you can remove `APP_PASSWORD`.

- **Account** (in the menu): change your password, turn on 2FA with an authenticator app (TOTP), generate recovery codes, and create or revoke personal API tokens. With 2FA on, every login also asks for a 6-digit code.
- **Forgot password:** on the login screen, choose **Forgot password?** and enter your username, one unused recovery code, and a new password (8+ characters). Each code works once. Generate codes on the Account page while you are signed in; they are shown only once, so store them somewhere safe. The Account page shows how many unused codes you have left. Replacing codes makes the old unused ones stop working.
- **2FA and recovery:** a recovery code resets the password only. If two-step login is on, you still need your authenticator app after the reset. Recovery does not turn 2FA off and does not skip the 6-digit code.
- **API tokens** (on the Account page): create a token for another app such as Flight Deck. Copy it when it appears; it is shown only once. Send it as `Authorization: Bearer <token>`. Revoke a token to stop that app. Tokens can only be managed while signed in with a browser.
- **Users** (admins only, on the Account page): add users, reset their passwords and delete them. Each user only sees their own clients, tasks and time. Admins can't see other users' data either. Wins and their uploaded proof files are private the same way.

## Forgot the admin password

If you still have a recovery code, use **Forgot password?** on the login screen.

If you have no recovery codes, reset the password on the machine that runs Worklog. This always works, including for the first admin:

```bash
docker exec worklog node scripts/reset-password.js admin 'new-password-here'
```

Without Docker:

```bash
DATA_DIR=./data node scripts/reset-password.js admin 'new-password-here'
```

The new password must be at least 8 characters. The reset signs that user out everywhere. If they also lost their authenticator, add `--disable-2fa` to turn two-step login off:

```bash
docker exec worklog node scripts/reset-password.js admin 'new-password-here' --disable-2fa
```

## Settings

| Variable | Default | What it does |
| --- | --- | --- |
| `APP_PASSWORD` | none | Password for the first admin. Needed on the first start only. |
| `ADMIN_USERNAME` | `admin` | Username for the first admin |
| `PORT` | `3000` | Port to listen on |
| `DATA_DIR` | `./data` (`/data` in Docker) | Where the database lives |
| `SESSION_SECRET` | generated | Signs login cookies. Generated once and saved in the data folder if not set. |
| `TZ` | `Europe/London` (compose) | Server time zone |
| `REDDIT_CLIENT_ID` | none | Optional. Client id of a Reddit script or web app. When both keys are set, Worklog tries the official API first. |
| `REDDIT_CLIENT_SECRET` | none | Optional. Client secret of that Reddit app. Keep it private. |
| `REDDIT_USER_AGENT` | `linux:worklog:v1.0.0 (by /u/worklog)` | User-Agent sent to Reddit, in the form `<platform>:<app ID>:<version> (by /u/<reddit username>)`. |

## Reddit feeds

Subreddit sources work without API keys. Worklog reads the hot listing from `https://old.reddit.com/r/<name>/.rss`, caches each subreddit, and waits between Reddit requests. If Reddit answers 429, the source shows **Reddit is rate-limiting requests. Try again later.** and Worklog backs off.

Reddit no longer offers self-serve API apps to everyone (`prefs/apps` can fail with “Max clients have been reached”). If you already have a client id and secret, put them in `.env` and Worklog will use the official API, then fall back to RSS if that call fails:

```bash
REDDIT_CLIENT_ID=your-client-id
REDDIT_CLIENT_SECRET=your-client-secret
```

Adult communities are refused when you add them, including well-known names such as r/gonewild. RSS has no over-18 flag, so Worklog also drops posts with NSFW markers in the feed and obvious adult titles, and refuses a subreddit whose feed redirects to an over-18 or quarantine page. The message is **Adult subreddits are not allowed**.

## Reaching it from outside your home

Keep it on your home network, or put it behind something like Tailscale or a Cloudflare Tunnel rather than opening a port. If you use a reverse proxy with HTTPS, it should pass `X-Forwarded-Proto` so the login cookie is marked secure.

## Using it

1. Go to **Clients**. WS and Freelance are already there. Add sub-clients under each, and set hourly rates where you bill.
2. Add tasks with **New task**, pick the client, and add a due or follow-up date if needed.
3. Press play on a task to start the timer. Press Stop when you're done, or start another task to switch.
4. Forgot to start the timer? Use **Timesheet → Add time**.
5. At the end of the week or month, open **Reports** and use **Export CSV** for invoicing.

On a phone, open the site in Safari or Chrome and choose **Add to Home Screen**.

## Development

```bash
npm test     # API tests against a temporary database
```

Code layout: `server.js` (API and static files), `lib/` (feeds, Reddit OAuth, zip), `public/` (front end), `scripts/` (server-side tools such as password reset), `test/` (Node test runner).
