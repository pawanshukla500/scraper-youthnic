# Flipkart Scraper Desktop Worker — Architecture & Operations Guide

## Overview

The **Flipkart Scraper Desktop Worker** is a dedicated Windows desktop client engineered to offload all heavy web browser scraping (Chromium tabs, DOM navigation, CAPTCHA/OTP handling, promotion CSV exports) from your Hostinger VPS onto local employee or office Windows computers.

By moving the browser execution to local PCs:
- **VPS CPU usage drops by 95%+** (from 100% saturation spikes to < 5%).
- **VPS RAM usage is conserved** (Chromium memory leaks and OOM crashes on small KVM instances are completely eliminated).
- **The VPS only functions as the central data store** (PostgreSQL) and renders the web app ([scraper.youthnic.shop](https://scraper.youthnic.shop/)).
- **All data scraped on any PC is pushed directly into the Hostinger VPS PostgreSQL database in real time.**

---

## Key Features

1. **Dual Scraper Engine**:
   - **Flipkart Offer Scraper**: Collects Opted-In ongoing promotions, downloads listing CSVs, parses listings, and upserts to `offers`, `offer_listings`, and `sku_eligibility_daily`.
   - **Flipkart Price Scraper**: Automatically syncs catalog into `unique_listings`, scrapes live customer selling prices from Flipkart product pages, and updates `listing_selling_prices`.
   - **Full Daily Pipeline**: Runs Offers Scrape &rarr; Catalog Synchronization &rarr; Price Extraction in a single one-click sequence.

2. **Trigger Options**:
   - **Manual Triggers**: Instant On-Demand Start / Stop controls with animated progress bars, batch counters, and live listings-per-minute speed.
   - **Automated Scheduler**: Built-in daily execution schedule (e.g., Offers at 09:00 AM, Prices at 11:00 AM IST) with auto-resume on network interruption.

3. **Lightweight Native Browser Integration**:
   - Utilizes the PC's pre-installed **Google Chrome** or **Microsoft Edge** engine (no heavy 200MB Chromium download required).
   - Price scraping features **aggressive resource blocking** (aborts images, media, fonts, stylesheets), cutting memory consumption to ~30MB per tab and accelerating page evaluations by 4x.
   - Dedicated "Seller Session" window allows real human login, OTP entry, and CAPTCHA puzzle completion, automatically syncing session cookies to `seller_sessions` in the VPS database.

4. **GitHub Releases & Auto-Updater**:
   - Desktop app includes a built-in Auto-Updater client that checks GitHub Releases API (`https://api.github.com/repos/{owner}/{repo}/releases/latest`).
   - When a new version is published on GitHub, the app displays an update notification with release notes.
   - Click "Update & Restart" to automatically download and apply the new release without losing settings or login session profiles.
   - Automated GitHub Actions workflow (`.github/workflows/desktop-release.yml`) builds and publishes releases automatically when a git tag (e.g. `v1.0.1`) is pushed.

---

## File Structure

```
Flipkart-Scraper-Worker-Tool/
├── Flipkart-Scraper-Worker.exe     # Native Windows Application Launcher (with System Tray)
├── Run-Desktop-Worker.bat          # Alternative Console Launcher
├── worker-config.json              # App configuration (DB URL, Scheduler, Scraper settings)
├── README.txt                      # End-user quickstart manual
├── engine/
│   ├── runtime/
│   │   └── node.exe                # Bundled portable Node.js runtime (zero install required)
│   ├── src/
│   │   ├── server.js               # Local desktop worker server & API
│   │   ├── db/
│   │   │   └── db-client.js        # PostgreSQL pool, schema validation, live metrics
│   │   ├── scraper/
│   │   │   ├── browser-service.js  # Chrome/Edge launcher, profile manager, cookie sync
│   │   │   ├── offer-worker.js     # Flipkart offer scraper engine
│   │   │   └── price-worker.js     # Lightweight customer price scraper engine
│   │   ├── scheduler/
│   │   │   └── cron-manager.js     # Daily automated trigger engine
│   │   ├── updater/
│   │   │   └── github-updater.js   # GitHub Releases auto-update client
│   │   └── ui/
│   │       ├── index.html          # Modern Windows desktop dashboard
│   │       ├── style.css           # Glassmorphic dark theme
│   │       └── app.js              # Real-time SSE event client
│   └── node_modules/               # Pre-bundled runtime dependencies
└── data/
    └── chrome-seller-profile/      # Persistent Flipkart Seller login session
```

---

## How to Distribute to Any PC

1. Download `Flipkart-Scraper-Worker-Setup.exe` (installer) or `Flipkart-Scraper-Worker-Windows.zip` (portable) from the latest GitHub Release. The release also lists a SHA-256 for each file in `checksums.txt`.
2. Install, or extract the ZIP anywhere (for example `C:\FlipkartWorker\`), then double-click `Flipkart-Scraper-Worker.exe`.
3. The dashboard opens and registers in the Windows system tray.
4. **Sign in** with your web console **admin** email and password. Nothing else needs to be configured: the server hands the app its database, schedule, keys and marketplace logins. The first sign-in restarts the app once by itself so it uses the granted database.
5. **Marketplace Logins** tab: the worker signs in like a person would (types at human speed, reuses saved cookies). If a site asks for a code, enter it in the prompt that appears; if it shows a captcha or the automatic attempt fails, choose **Manual sign-in** and finish it in the Chrome window. The cookies are kept, so you rarely repeat it.

Not an admin yet? Use **Request access** on the sign-in screen (opens the web console's registration). An admin approves the account, and it must be an admin account to use the desktop.

## Per-Task Scheduler, Manual Runs & Recall OTP (Oct 2026 update)

- The background scheduler now covers all 7 tasks (offers, prices, recall,
  active listings, amazon, myntra, reviews). Each task has its own enable
  flag, daily time (`HH:MM`) and active weekdays in `worker-config.json`
  under `scheduler.tasks`. Times are interpreted in `scheduler.timezone`
  (default `Asia/Kolkata`); the UI shows the resolved offset label.
- Schedules persist across restarts, survive a closed dashboard, and missed
  runs are caught up once at startup. Only one worker runs at a time; a
  second due task is deferred to the next tick.
- Scheduler tab: per-task enable/time rows with next-run countdown and last
  result/duration, a **Run Now** button per task
  (`POST /api/scheduler/run { task }`), and an optional **cron** field per task
  (5 fields, numeric: `0 9,15 * * *` runs twice a day). A cron replaces the
  task's time. The schedule is owned by the web console: edits there reach the
  PC within a minute, edits made here are sent back (a banner shows the version).
  Each scheduled occurrence runs once across all desktops.
- FBF Recall OTP: when a recall run waits for Seller Hub OTP, enter the code
  in Scheduler tab → **FBF Recall OTP**
  (`POST /api/recalls/otp { jobId, code }`). It resolves the same in-process
  otp-bus the runner blocks on. Regression test:
  `node scripts/test-recall-otp-handoff.js` (also in `npm test`).
- Restart-restore test: `node scripts/test-scheduler-persist.js`
  (legacy compat, due computation, persist → reload roundtrip with
  byte-restore of `worker-config.json`).
- Cross-process OTP relay: the web dashboard `POST /api/recall-otp` both
  submits to the local otp-bus and inserts a `recall_otp_relay` row
  (`migrations/021_recall_otp_relay.sql`). A desktop-claimed run picks the
  code up via `recallWorker.claimRelayedOtp()` (10s poll started with the
  server) and marks it consumed exactly once. Regression test:
  `node scripts/test-otp-relay.js`.
- Calm human-paced login (`src/scraper/login.js`): the flow is a strict
  step machine (open-homepage → check-session → open-login → enter-email
  → go-to-password → enter-password → submit → settle-auth) with a
  single-flight guard, a no-interaction beat between actions, per-step
  verification (field accepted? transition happened?) and step-named
  errors. Credentials always come from Settings (`app_settings`), never
  typed anywhere else. Regression test: `node scripts/test-login-sequencing.js`.
- Stable recall browser identity: runs use persistent profile
  `data/chrome-recall-profile` instead of a fresh temp profile, and
  `SCRAPER_NO_PROXY=1` is available for trusted direct connections.
- Safe verification boot: `DESKTOP_NO_AUTOSTART=1 node desktop-worker/src/server.js`
  disables scheduler, staging flush and queue polling so probes never launch
  real scrapes.

## FBF Recall live-verification findings (Oct 30, job #15–#19)

- Fixed: detached-frame crashes (retry-after-settle helpers), empty-shell
  logins (content-hydration wait + single reload in `login.js`), flaky
  email→password transition (alternating Next-click/Enter retry loop).
- Verified live: fresh login reaches the dashboard; the session is persisted
  to `seller_sessions`; the next run restores it (`Seller Hub session valid`,
  no re-login).
- Remaining: the recall app route (`#dashboard/fa/newRecall?state=COMPLETED`)
  renders an empty shell and bounces to the marketing homepage when the
  session is not fully privileged for the FA module. `navigateToRecallPage`
  now throws an explicit re-login/selector-drift error instead of the
  misleading `Bulk Recall File button not found`.
- Repeated automated logins triggered a reCAPTCHA Enterprise challenge and
  the CapSolver key is invalid/insufficient, so do not hammer login.
  Intended path: one legitimate login via the desktop app Session tab
  (visible browser, solves any challenge as a human), then scheduled runs
  reuse the persisted session. A full recall download still needs that
  privileged session plus confirmation of the current FA module route.

## Flipkart rate-card persistence (Oct 30)

- New `flipkart_rate_cards` table (`migrations/020_flipkart_rate_cards.sql`,
  also in `offerDb.ensureSchema`): `PRIMARY KEY (fsn, fulfillment, section)`,
  `rows_json JSONB`, `scraped_at/updated_at`.
- `ratecard-worker.js` now validates each scraped fee table
  (`normalizeSectionTable`) and upserts via `upsertRateCard`, which compares
  the canonical JSON first: unchanged tables report `unchanged` and are
  never rewritten; changed tables report `updated`; new ones `inserted`.
- Regression test: `node scripts/test-ratecard-upsert.js` (also in
  `npm test`) covers validation plus live insert → unchanged → updated →
  invalid → cleanup with `TEST-` rows only.

## Database Connection & Troubleshooting

The worker writes scraped data to the same PostgreSQL database the web dashboard reads. It chooses the database URL in this order:

1. `databaseUrl` in `desktop-worker/worker-config.json` (per-PC file, gitignored; start from `worker-config.example.json`)
2. the `DATABASE_URL` environment variable
3. the built-in default `postgresql://postgres:postgres@localhost:5432/flipkart`, which matches `docker-compose.yml`

The chosen URL is also exported as `DATABASE_URL`, so the root-app scraper modules use the same database. A `worker-config.json` without `databaseUrl` (the scheduler writes one) falls back to options 2 and 3.

**Local database without Docker:** run `PG_USER=postgres PG_PASS=postgres PG_DB=flipkart node scripts/pg-embedded-start.js`. It keeps PostgreSQL running on `127.0.0.1:5432` until stopped. The data directory is `data/pg-embedded` on Linux or `%TEMP%\scaper-pg-data` on Windows; set `PG_DATA_DIR` to override it.

**Schema:** run `npm run migrate` with `DATABASE_URL` pointing at the target database. Migrations are tracked in `schema_migrations` and can be re-run safely. The worker creates its own tables on first use.

| Message (dashboard "DB Offline" tooltip, log or scheduler result) | Fix |
|---|---|
| `Nothing is accepting PostgreSQL connections at host:port` | Start the database, or correct the port in `databaseUrl` |
| `Password authentication failed` | Correct the user or password in `databaseUrl` |
| `Database "x" does not exist` | Create the database, then run `npm run migrate` |
| `Job queue check failed: relation "..." does not exist` | Migrations are missing; run `npm run migrate` |
| Scheduler last result `failed: ...` | The run stopped with that error; fix it and use **Run Now** |

**Scraping requirements**

- Price scraper: needs Chrome or Edge. On Linux the worker finds Chrome in `/usr/bin` or in the Puppeteer cache (`~/.cache/puppeteer`). It prices the listings already in `offer_listings`, so run the offers scrape first.
- Offer scraper: opens a visible Seller Hub window. Sign in there (complete any OTP or CAPTCHA). The session is stored locally and in the database, so later runs reuse it until Flipkart expires it.

## Desktop Agent (server-provisioned sign-in)

Instead of hand-editing `databaseUrl` and credentials on every PC, an admin signs in on the desktop with their web-dashboard credentials. The server (`/api/desktop/*`, see `docs/DESKTOP_AGENT_PROTOCOL.md`) grants the app its database URL, marketplace credentials, schedules, and keys; the token and cached grant are stored encrypted locally, so the app keeps working offline (`degraded`) and re-syncs when the server is reachable again.

- **Server URL:** `worker-config.json` → `"serverUrl"` (HTTPS required except loopback), else the `APP_PUBLIC_URL` env, else `https://scraper.youthnic.shop`. Loopback testing: `"allowInsecureServer": true` with an `http://127.0.0.1` URL.
- **Admin only:** only web accounts with role `admin` can sign in. The web **Desktop Agent** page (`/desktop`, admin nav) lists devices, edits the shared schedule, sends commands (`run-task`, `login-marketplace`, …), manages marketplace credentials, and shows session/run history.
- **Offline fallback:** with no server reachable, sign-in falls back to the direct `databaseUrl` in `worker-config.json` (admin only) when one is configured; otherwise fix the server URL/network.
- **Schedule:** the web schedule is the source of truth and each task runs once per day across all desktops. Local scheduler edits in the desktop UI are pushed back to the server. Set **execution mode** on the Desktop Agent page (`desktop` default stops VPS browser crons; `vps` restores them, and the `EXECUTION_MODE` env always wins).
- **Marketplace logins:** saved cookies are restored first, then a bounded human-like auto login (with a persisted cool-down after failures/CAPTCHA that grows 1 h → 4 h → 12 h), then a visible manual sign-in window. Sessions persist locally and in `marketplace_sessions` (Flipkart also keeps the legacy `seller_sessions` rows). The passwords come from the server's grant and are never shown in the app or written to logs.
- **Marketplace login addresses:** Flipkart reuses the seller-hub flow; Amazon signs in at `https://www.amazon.in/gp/sign-in.html` (it redirects to the full form); **Myntra has no verified default address** (the placeholder `partner.myntra.com` does not resolve), so set the portal your team signs in to in `worker-config.json`: `"marketplaceLogin": { "myntra": { "loginUrl": "https://<portal>/login", "homeUrl": "https://<portal>/" } }` (or the `MYNTRA_LOGIN_URL` / `MYNTRA_HOME_URL` environment variables). If a login address cannot be opened at all, the app reports `Cannot open <host> (net::ERR_...)` with the setting to fix, and does **not** count it as a failed login (no cool-down, no empty manual window).
- **Restarts:** when the server grants a different database the app restarts itself as soon as no scrape is running (a banner says so). A `databaseUrl` you set in `worker-config.json` always wins over the server's.
- **Settings → Web Console Connection** shows the server, who is signed in, the device id, the last contact, grant/schedule versions and when the sign-in token expires (it renews itself), with a **Sync now** button.
- **Header pill:** green = connected, amber = server unreachable (the app keeps running from its cached settings and retries), grey = signed out.
- **Cloudflare / firewall (server prerequisite):** the desktop talks to `/api/desktop/*` from a plain HTTP client, not a browser. If the domain is behind Cloudflare with a bot/managed-challenge rule, Cloudflare answers those calls with an HTML "Just a moment..." page (HTTP 429, header `cf-mitigated: challenge`) and the app can neither sign in nor sync. Add a WAF custom rule that **Skips** the challenge for the URI path starting with `/api/desktop/` (and `/download/desktop-worker/` for the download links). The app recognises this reply and says so on the sign-in screen ("The server's firewall (Cloudflare) is blocking this app...") instead of reporting a rate limit. Check it from any PC: `curl -sI https://<your-domain>/api/desktop/grant` should answer `401` from the app, not `429` with `cf-mitigated: challenge`.

## How to Release New Features via GitHub

1. Merge your changes to `master` (CI runs the full test suite: unit, browser and end-to-end tests).
2. Optional dry run: Actions → *Build & Publish Desktop Worker Release* → *Run workflow* with a version and **dry run** ticked. It tests, builds the app and installer on Windows and uploads them as artifacts without publishing.
3. Push a version tag (the version in the tag is stamped into the build; nothing to edit by hand):
   ```bash
   git tag v1.1.0
   git push origin v1.1.0
   ```
4. GitHub Actions automatically executes `.github/workflows/desktop-release.yml`:
   - Runs the full test suite on Linux (Postgres + Chrome).
   - Builds the native `.exe`, the portable zip `Flipkart-Scraper-Worker-Windows.zip` (and a versioned copy) and `Flipkart-Scraper-Worker-Setup.exe` on Windows.
   - Stamps the tag version into the packaged `version.json` and `worker-config.json` (the installed version is read from `version.json`, so an update is not offered again after it installs).
   - Creates a GitHub Release with release notes and attaches the ZIP, installer and `checksums.txt` (SHA-256).
5. Every employee's desktop app **updates itself**: on boot and every 2 hours it checks GitHub Releases, downloads the new zip in the background, verifies its SHA256, and — as soon as no scrape is running — installs it and restarts. The apply script backs up the current app (never `data/` or the operator's `worker-config.json`), health-checks the relaunched app, and rolls back to the previous version automatically if the new build doesn't come up.
   - Opt out per machine: `"autoUpdate": false` in `worker-config.json`, or env `DESKTOP_AUTO_UPDATE=0`. The check interval is `updateCheckIntervalHours` (default 2).
   - Manual "Check Updates" / "Download & Restart" in the UI still works, and the Settings page shows the automatic updater's state (checking / downloading % / downloaded, install pending / applying / failed with retry backoff).

> **Private repository:** the updater and the web console's download links read releases without a token, so they answer 404 while the repository is private. Publish releases from a public (or releases-only) repository, or add a token path, before relying on automatic updates. Until then employees can download the installer from the release page while signed in to GitHub.
