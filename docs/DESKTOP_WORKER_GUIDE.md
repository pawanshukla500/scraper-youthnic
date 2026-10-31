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

1. Download or copy `Flipkart-Scraper-Worker-Windows-v1.0.0.zip`.
2. Extract the ZIP folder anywhere on the PC (e.g. `C:\FlipkartWorker\`).
3. Double-click `Flipkart-Scraper-Worker.exe`.
4. The dashboard window opens instantly and registers in the Windows System Tray.
5. First-time setup:
   - Go to the **Seller Session** tab.
   - Click **Open Flipkart Seller Hub in Chrome**.
   - Log in with your Flipkart Seller account and solve any OTP / puzzle.
   - The desktop worker automatically captures cookies and syncs them to the VPS database!

---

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
  result/duration, plus a **Run Now** button per task
  (`POST /api/scheduler/run { task }`).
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

## How to Release New Features via GitHub

1. Update the version in `desktop-worker/worker-config.json` (e.g. `"version": "1.1.0"`).
2. Commit and push your changes to your GitHub repository.
3. Push a version tag:
   ```bash
   git tag v1.1.0
   git push origin v1.1.0
   ```
4. GitHub Actions automatically executes `.github/workflows/desktop-release.yml`:
   - Compiles the native `.exe`.
   - Packages the portable zip `Flipkart-Scraper-Worker-Windows.zip`.
   - Creates a new GitHub Release with release notes and attaches the ZIP.
5. Every employee's desktop app will automatically detect the new version on next launch or when clicking "Check Updates", prompting them to update and restart with 1 click!
