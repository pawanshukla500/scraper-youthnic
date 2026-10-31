# GitHub Actions Secrets, Variables & Deployment Guide

This guide details all configuration variables, secrets, and deployment workflows required for **Flipkart Scraper Web Dashboard & Desktop Worker**.

---

## 1. GitHub Actions Secrets & Variables

In your GitHub repository, navigate to:
**Settings** ➔ **Secrets and variables** ➔ **Actions**

### A. Repository Secrets (`Secrets` tab ➔ `New repository secret`)

| Secret Name | Required? | Example Value | Description |
| :--- | :---: | :--- | :--- |
| `DATABASE_URL` | **Yes** | `postgresql://pawanshukla:Xchange4SQL%24@200.141.1.119:5433/scapingtoo` | Main PostgreSQL connection URI (VPS / Managed Postgres). |
| `SESSION_SECRET` | **Yes** | `4f8a9b2c...64_hex_chars...` | Random 32+ byte string used to sign user web session cookies. |
| `SCRAPER_API_KEY` | **Yes** | `c7d1e8f2...random_token...` | Token for programmatic API access and Cloud Scheduler triggers. |
| `ADMIN_PASSWORD` | **Yes** | `YourStrongAdminPassword!` | Default admin account password for web dashboard login. |
| `FLIPKART_PASSWORD` | **Yes** | `YourFlipkartSellerPassword` | Password used by Desktop Worker for automated seller login. |
| `RESEND_API_KEY` | Optional | `re_123456789...` | API key from Resend.com for daily price/recall email reports. |
| `GOOGLE_SERVICE_ACCOUNT_JSON` | Optional | `{"type":"service_account",...}` | Service account credentials for automatic Google Sheets recall export. |
| `VPS_SSH_KEY` | Optional | `-----BEGIN OPENSSH PRIVATE KEY-----...` | Private SSH key for automated CI/CD deployments to Hostinger VPS. |

---

### B. Repository Variables (`Variables` tab ➔ `New repository variable`)

| Variable Name | Default / Example Value | Description |
| :--- | :--- | :--- |
| `ADMIN_EMAIL` | `returnorders@vbexports.co.in` | Superadmin login email for Web Dashboard. |
| `ADMIN_NAME` | `Pawan Shukla` | Display name for superadmin user. |
| `FLIPKART_EMAIL` | `Vbexports@outlook.com` | Flipkart Seller Hub account email. |
| `APP_PUBLIC_URL` | `https://scraper.youthnic.shop` | Public HTTPS domain of the web dashboard. |
| `PORT` | `8080` | Port on which the Express web server listens. |
| `NODE_ENV` | `production` | Node environment mode. |
| `PRICE_WORKERS` | `4` | Number of concurrent price scraper workers. |
| `PRICE_BATCH_SIZE` | `100` | Batch size per scrape run. |
| `DAILY_CRON_EXPR` | `0 9 * * *` | 9:00 AM IST daily offer scraper cron. |
| `PRICE_CRON_EXPR` | `0 11 * * *` | 11:00 AM IST daily price scraper cron. |
| `VPS_HOST` | `200.141.1.119` | IP address of Hostinger VPS server. |
| `VPS_USER` | `root` | SSH user for VPS deployment. |
| `VPS_PORT` | `22` | SSH port on VPS. |

---

## 2. Flipkart Seller Persistent Cookie Storage Architecture

### How Persistent Session & Auto-Login Works:
1. **Single Login Requirement**:
   - The user or worker signs into Flipkart Seller Hub once (either automatically via natural human typing cadence or manually in the visible browser if 2FA OTP is challenged).
2. **Multi-Location Local & Remote Storage**:
   - Once authenticated, `syncSessionCookies(page)` extracts all cookies and `localStorage` keys and saves them immediately to:
     - `%LOCALAPPDATA%\FlipkartScraperWorker\flipkart-session.json`
     - `%LOCALAPPDATA%\FlipkartScraperWorker\flipkart-session-cookies.json`
     - Local application directory `./data/flipkart-session.json`
     - Chrome Profile directory `./data/chrome-seller-profile/flipkart-session.json`
     - PostgreSQL database table `seller_sessions` (under `desktop-manual-session` and the seller email)
3. **Automatic Cookie Restoration**:
   - Before launching any Flipkart browser task (Offers, Prices, FBF Recall, Active Listings, or Login Window), the engine calls `restoreSessionCookies(page)`.
   - Cookies are sanitized (`expires` verified, `sameSite` normalized) and injected with `page.setCookie(...)`.
   - `localStorage` is injected via `page.evaluateOnNewDocument(...)`.
   - When Flipkart Seller Hub opens, the user is already authenticated! **Zero manual intervention or repeated OTP prompts required!**

---

## 3. Deployment Options

### Option 1: Hostinger VPS (Native PM2) — Recommended
- **Best for**: Performance, low memory overhead, direct access to Chrome/Chromium.
- **Commands**:
  ```bash
  # On Hostinger VPS
  cd /var/www/scraper-youthnic || cd ~/scraper-youthnic
  git pull origin master
  npm install --omit=dev
  pm2 restart flipkart-scraper || pm2 start src/index.js --name "flipkart-scraper"
  pm2 save
  ```

### Option 2: Docker / Docker Compose
- **Best for**: Isolated containerized deployment.
- **Commands**:
  ```bash
  docker compose build
  docker compose up -d
  ```

### Option 3: Railway / Render / Cloud Run
- Connect GitHub repo: `pawanshukla500/scraper-youthnic`
- Set `DATABASE_URL`, `SESSION_SECRET`, `ADMIN_PASSWORD` in Cloud Environment Variables.
- Railway/Render auto-detects `Dockerfile` and deploys seamlessly.

### Option 4: Desktop Worker (Local PC Compute Node)
- Runs on local Windows PC on port `48291`.
- Communicates directly with Hostinger VPS PostgreSQL database.
- Listens for instant scrape triggers from Web Dashboard via PostgreSQL `LISTEN/NOTIFY`.
- Saves persistent Flipkart session to `%LOCALAPPDATA%\FlipkartScraperWorker`.
