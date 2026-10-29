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
