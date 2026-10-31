# GitHub Actions Secrets, Variables & Ultra-Low Cost Deployment Guide

This guide details all configuration variables, secrets, and deployment strategies for **Flipkart Scraper Web Dashboard & Desktop Worker**.

---

## 1. Configured GitHub Actions Secrets & Variables

Repository: [`pawanshukla500/scraper-youthnic`](https://github.com/pawanshukla500/scraper-youthnic)

### A. Repository Secrets (Encrypted Environment Variables)

| Secret Name | Status | Description |
| :--- | :---: | :--- |
| `DATABASE_URL` | **Configured** | Production PostgreSQL URI on Hostinger VPS (`200.141.1.119:5433/scapingtoo`). |
| `SESSION_SECRET` | **Configured** | 64-character cryptographic token for signing user web session cookies. |
| `SCRAPER_API_KEY` | **Configured** | Secure token for external scheduler/cron authentication. |
| `ADMIN_PASSWORD` | **Configured** | Initial password for the web dashboard superadmin. |
| `GOOGLE_SERVICE_ACCOUNT_JSON` | **Configured** | Minified Google Cloud Service Account JSON for automatic Google Sheets sync. |
| `AMAZON_DATABASE_URL` | **Configured** | Secondary Neon PostgreSQL URI for Amazon ASIN & competitor analytics. |
| `RESEND_API_KEY` | **Configured** | Resend email API key for automated daily reports and alerts. |
| `GEMINI_API_KEY` | **Configured** | Google Gemini Vision API key for intelligent image/drawer analysis. |
| `FIREBASE_ADMIN_PRIVATE_KEY` | **Configured** | Private key for Firebase authentication services. |
| `NEXT_PUBLIC_FIREBASE_API_KEY` | **Configured** | Public Firebase Client SDK key. |

> [!NOTE]
> **No Flipkart Password Stored**: Following security best practices, `FLIPKART_PASSWORD` is **not stored** in GitHub Secrets or cloud servers. The Desktop Worker handles authentication manually or via persistent cookies saved on the local machine.

---

### B. Repository Variables (Non-Sensitive Config)

| Variable Name | Value | Purpose |
| :--- | :--- | :--- |
| `ADMIN_EMAIL` | `returnorders@vbexports.co.in` | Superadmin login account. |
| `ADMIN_NAME` | `Pawan Shukla` | Superadmin display name. |
| `APP_PUBLIC_URL` | `https://scraper.youthnic.shop` | Custom domain URL. |
| `PORT` | `8080` | Express HTTP server port. |
| `NODE_ENV` | `production` | Production environment flag. |
| `DAILY_CRON_EXPR` | `0 17 * * *` | Daily Offer Scrape schedule. |
| `PRICE_CRON_EXPR` | `0 11 * * *` | Daily Price Scrape schedule. |
| `RECALL_CRON_EXPR` | `0 23 * * *` | Daily Recall Scrape schedule. |
| `MYNTRA_CRON_EXPR` | `30 7 * * *` | Daily Myntra Scrape schedule. |
| `ENABLE_RECALL_CRON` | `true` | Enables FBF Recall scheduler. |
| `ENABLE_MYNTRA_CRON` | `true` | Enables Myntra category scheduler. |
| `EMAIL_PROVIDER` | `resend` | Active transactional email provider. |
| `RESEND_FROM` | `Flipkart Scraper <scraper@youthnic.shop>` | From sender email header. |
| `PRICE_WORKERS` | `2` | Concurrent background browser workers. |
| `PRICE_BATCH_SIZE` | `100` | ASIN batch query chunks. |
| `VPS_HOST` | `200.141.1.119` | Hostinger VPS IP address. |
| `VPS_USER` | `root` | VPS SSH username. |
| `VPS_PORT` | `22` | VPS SSH port. |

---

## 2. Flipkart Seller Session & Persistent Cookie Architecture

### How the Desktop Worker Replaces Repeated Manual Logins:
1. **Zero Credential Exposure**:
   - Neither the cloud web dashboard nor GitHub stores your Flipkart password.
2. **One-Time Manual Login**:
   - In the Desktop Worker UI (or System Tray), click **"Launch Flipkart Login"**.
   - A visible Google Chrome / Edge window opens at `https://seller.flipkart.com`.
   - Log in manually once with your credentials and complete any OTP challenge.
3. **Automatic Session Extraction & Multi-Location Storage**:
   - The worker detects successful authentication instantly and exports:
     - All session cookies (including authentication tokens, session identifiers, and CSRF tokens).
     - Full `localStorage` state (required by Flipkart's React Single-Page Application).
   - Saves them to:
     - `%LOCALAPPDATA%\FlipkartScraperWorker\flipkart-session.json`
     - `%LOCALAPPDATA%\FlipkartScraperWorker\flipkart-session-cookies.json`
     - `./data/flipkart-session.json`
     - PostgreSQL database table `seller_sessions` (`desktop-manual-session`).
4. **Long-Term Automated Reuse**:
   - Every subsequent scrape (Offers, Prices, FBF Recalls, Active Listings) restores these cookies and pre-injects `localStorage` before navigating.
   - The seller session stays active for weeks/months without needing repetitive logins.

---

## 3. Ultra-Low Cost Deployment Strategy ($0 to $1–2 / month)

Since the **heavy scraping work (Puppeteer, Chrome automation, downloading files, OCR) is performed locally by the Desktop Worker on your PC**, the cloud server only runs the **Web Dashboard (Express.js + EJS + DB queries)**. 

The web server consumes merely **~80–120MB of RAM** and **<1% CPU** when idle.

### Comparison Matrix

| Platform | Monthly Cost | Pros | Cons | Best Recommendation |
| :--- | :---: | :--- | :--- | :---: |
| **Hostinger VPS** *(where DB is)* | **$0.00** *(Already Paid)* | No extra cost, zero network latency to DB (`localhost:5433`), no sleep/spin-down. | Self-managed PM2. | ⭐️⭐️⭐️ **#1 Choice (Free)** |
| **Railway** | **~$0.80 – $1.50** | Instant GitHub sync, automated HTTPS, zero sleep, \$5 free trial credit. | Paid if free credit runs out. | ⭐️⭐️ **#2 Choice (Easiest Cloud)** |
| **Google Cloud Run (GCP)** | **$0.00** *(Within Free Tier)* | 2 million requests/month free, scale-to-zero, enterprise Google network. | Cold start delay (~3s on first request). | ⭐️⭐️ **#3 Choice (Cloud Free)** |
| **Render** | **$0.00** *(Free Tier)* | Git push to deploy, free SSL. | Spins down after 15 min idle; 50s cold boot. | Good for occasional dashboard use |
| **Cloudflare Tunnel + Local** | **$0.00** | Free custom domain & SSL directly to your local PC or VPS. | Requires tunnel daemon running. | Great for custom domains |

---

### Step-by-Step Setup Guides

#### Option A: Hostinger VPS Native PM2 ($0/mo — Recommended)
Since you already pay for the Hostinger VPS at `200.141.1.119`:
```bash
# 1. SSH into Hostinger VPS
ssh root@200.141.1.119

# 2. Clone or pull from GitHub
cd /opt || cd /var/www
git clone https://github.com/pawanshukla500/scraper-youthnic.git flipkart-dashboard
cd flipkart-dashboard

# 3. Copy production environment file
cp .env.example .env
nano .env # (Verify DATABASE_URL and SESSION_SECRET)

# 4. Install dependencies and start with PM2
npm install --omit=dev
pm2 start src/index.js --name "flipkart-web"
pm2 save
pm2 startup
```
*Total Cost: **$0.00 extra**.*

---

#### Option B: Railway ($0.80 to $1.50/mo)
1. Go to [railway.app](https://railway.app) and log in with GitHub.
2. Click **New Project** ➔ **Deploy from GitHub repo** ➔ Select `pawanshukla500/scraper-youthnic`.
3. In **Settings** ➔ **Variables**, add:
   - `DATABASE_URL`: `postgresql://pawanshukla:Xchange4SQL%24@200.141.1.119:5433/scapingtoo`
   - `SESSION_SECRET`: `(Your 64-char secret)`
   - `PORT`: `8080`
   - `ADMIN_PASSWORD`: `(Your admin password)`
   - `GOOGLE_SERVICE_ACCOUNT_JSON`: `(Minified JSON)`
4. Railway automatically detects the `Dockerfile`, builds the lightweight image, and provides a free HTTPS domain.
5. In **Settings** ➔ **Deploy**, set Resource Limits to **0.25 vCPU and 256MB RAM** to keep monthly usage around **$1.00/mo**.

---

#### Option C: Google Cloud Run (Always Free Tier — $0/mo)
Cloud Run includes **2 million requests/month and 360,000 vCPU-seconds free**:
```bash
# Deploy with one command via Google Cloud CLI:
gcloud run deploy flipkart-web \
  --source . \
  --region asia-south1 \
  --platform managed \
  --allow-unauthenticated \
  --memory 256Mi \
  --cpu 1 \
  --min-instances 0 \
  --max-instances 1 \
  --set-env-vars DATABASE_URL="postgresql://pawanshukla:Xchange4SQL%24@200.141.1.119:5433/scapingtoo",PORT=8080
```
*Total Cost: **$0.00**.*

---

#### Option D: Cloudflare Tunnel (Zero Cost, Custom Domain)
If you run the Web Dashboard on your VPS or local machine and want to connect it to `https://scraper.youthnic.shop` without opening firewall ports:
```bash
# 1. Install cloudflared on VPS or local PC
curl -L --output cloudflared.deb https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64.deb
sudo dpkg -i cloudflared.deb

# 2. Login to Cloudflare
cloudflared tunnel login

# 3. Create tunnel and point to port 8080
cloudflared tunnel create scraper-dashboard
cloudflared tunnel route dns scraper-dashboard scraper.youthnic.shop
cloudflared tunnel run --url http://localhost:8080 scraper-dashboard
```
*Total Cost: **$0.00** with free automatic SSL.*
