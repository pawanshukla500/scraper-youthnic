# Flipkart Offer Scraper

Team-accessible web app hosted on a Hostinger VPS. It scrapes **Opted-In** offers from the Flipkart Seller Panel, tracks selling prices, produces Amazon reports, and stores operational data in PostgreSQL. Headless Puppeteer runs in worker threads so browser work stays isolated from the dashboard.

## Defaults (confirmed)

| Decision | Choice |
|---|---|
| UI auth | Neon Auth identity with Hostinger password fallback; HMAC-signed app session |
| Primary data | Hostinger PostgreSQL for users, settings, alerts, Flipkart jobs and reports |
| Transactional email | Resend via `EMAIL_PROVIDER=resend`; MailerSend/Mailgun remain legacy fallbacks |
| Refresh strategy | Re-scrape **all** Opted-In offers every run; upsert on `offer_id` |
| `offer-details-button-N` | Trailing `N` is a **row index**, not the offer id (see comment in `src/scraper/offers-list.js`) |

## Stack

- Node.js 20 · Express · EJS · `pg` · Puppeteer (headless `'new'`)
- PostgreSQL 15 · Pino logging · csv-parse / csv-stringify
- Docker · Google Cloud Run (`asia-south1`) + Cloud SQL

## Project layout

```
├── Dockerfile
├── docker-compose.yml      # local Postgres 15
├── deploy.sh               # one-command Cloud Run deploy
├── migrations/001_init.sql
├── scripts/run-migration.js
└── src/
    ├── index.js
    ├── config.js
    ├── db.js
    ├── routes/             # /api/* + UI pages
    ├── views/              # EJS pages + partials
    ├── scraper/            # browser, login, offers, csv, worker
    ├── jobs/jobManager.js
    └── utils/              # logger, otp-bus
```

## Local development

### Use the current Hostinger data safely (Windows)

The production database listens only inside the VPS. The local launcher reads the VPS `.env`
over the existing SSH connection, opens a PostgreSQL tunnel, and keeps all secrets in the
launcher process rather than copying them into the repository. It also enables
`LOCAL_DEV_SAFE_MODE`, which disables boot migrations, seeds, scheduled jobs, incomplete-job
resume, and startup database sync.

```powershell
npm run local:vps
```

Open http://127.0.0.1:8080. Press Ctrl+C in the terminal to stop the app and its SSH tunnel.
Use `npm run local:vps -- -Headful` when a visible Chrome window is useful for scraper debugging.
For read-only UI layout checks, add `-PreviewAuth`; it only works with safe mode, development mode,
and loopback requests. `-Background` starts the local app hidden and returns after `/healthz` passes.

Requirements: Node.js 20+, Google Chrome, Windows OpenSSH, and
`%USERPROFILE%\.ssh\flipkart_do`. The defaults target the current Hostinger VPS; override
`-VpsHost`, `-SshKey`, `-DatabasePort`, or `-AppPort` when needed.

### Admin operations

- `/health` shows server capacity, database reachability, today’s automation, warnings, and email totals.
- `/admin/users` manages roles, marketplaces, panels, and scrape/download capabilities.
- `/admin/email-activity` stores safe delivery metadata for Resend and legacy providers; MailerSend refresh remains for older MailerSend messages.
- `/recalls/live` downloads Flipkart recall files, stores recall details in Postgres, and appends new recall rows to Google Sheets.
- `/myntra/scrape` collects the first 10 Myntra listing pages (default `kurta-sets`), opens each product page with a 1-second polite delay, and stores product code, brand, description, images, price, ratings, seller and specifications in Hostinger Postgres.
- Myntra Partner Portal packing is intentionally not hosted on the VPS. The VPS dashboard, API, scheduler, credentials, and packing history have been removed; packing runs only from the local Windows EXE in `dist/MyntraPartnerManual-package.zip`.

For local-network packing, run the EXE or `python scripts/myntra_partner_manual.py --app`. It reads eligible packed-pending-invoice consignments from `CONSIGMENT_APP_DATABASE_URL`, signs in visibly to Myntra Partner Portal, validates each carton/barcode quantity, and stores its completion/active state beside the EXE with Windows DPAPI-protected credentials.

A portable Windows build is available from `dist/MyntraPartnerManual-package.zip`. Copy the executable and `myntra_manual_config.example.json` to a local folder, rename the example to `myntra_manual_config.json`, and save the Consignment database URL and portal credentials once in the Settings page. Secrets remain outside the executable. The app then discovers eligible consignments automatically; no consignment ID needs to be typed.

Email message bodies, API credentials, and database connection strings are not exposed in these pages.
Set a unique 32-byte-or-longer `SESSION_SECRET` in production; changing it signs out existing sessions.

### Flipkart recall file automation

The recall job opens Seller Hub at `newRecall?state=COMPLETED`, downloads **Bulk Recall File**,
keeps only `PL_DISPATCHED`, `READY_FOR_PICK_UP`, and `COMPLETED`, then searches each recall by
the numeric ID without the `SP_` prefix. For each new recall ID, it downloads the detail file and
appends rows to the `Flipkart` Google Sheet as:

`Warehouse ID`, `Recall ID`, `Last Action Taken On`, then the 19 detail-file columns from `Product Name` through `SPF`.

Before appending, the job reads column B in the Google Sheet and skips recall IDs already present.
The same run also de-duplicates recall IDs from the bulk file, so each recall ID is appended only once
even though it creates many detail rows in the Sheet. After each run, recall downloads (`.csv`, `.xlsx`,
`.zip`, incomplete download parts) and stale Chrome temp profiles are cleaned to keep VPS disk usage low.
The default schedule is **11 PM IST** (`RECALL_CRON_EXPR=0 23 * * *`).

For Google Sheets access, the recommended env setup is one pasted service-account JSON value:

```dotenv
GOOGLE_SERVICE_ACCOUNT_JSON='{"type":"service_account","project_id":"...","private_key":"-----BEGIN PRIVATE KEY-----\n...\n-----END PRIVATE KEY-----\n","client_email":"service-account@project.iam.gserviceaccount.com",...}'
```

Keep it on one line in `.env`, then share the target Sheet with the JSON `client_email` as **Editor**.
If quoting gets messy, use `GOOGLE_SERVICE_ACCOUNT_JSON_B64` with base64-encoded JSON instead.

### 1. Start Postgres

```bash
docker compose up -d postgres
```

### 2. Configure env

```bash
cp .env.example .env
# edit TEAM_ACCESS_TOKEN, FLIPKART_EMAIL, FLIPKART_PASSWORD
# DATABASE_URL=postgresql://postgres:postgres@localhost:5432/flipkart
```

On Windows/macOS local runs, **do not** set `PUPPETEER_SKIP_DOWNLOAD=true` unless you point `PUPPETEER_EXECUTABLE_PATH` at a real Chromium. Puppeteer will download its bundled browser.

### 3. Install & migrate

```bash
npm install
npm run migrate
```

### 4. Run the app

```bash
# Windows PowerShell
$env:NODE_ENV="development"; node --watch src/index.js

# macOS / Linux
NODE_ENV=development npm run dev
```

Open http://localhost:8080 → log in with `TEAM_ACCESS_TOKEN` → **Start scrape**. When Flipkart sends an OTP, the UI modal appears; submit it within 5 minutes.

## Environment variables

| Variable | Required | Notes |
|---|---|---|
| `PORT` | no | Default `8080` |
| `NODE_ENV` | no | `production` → JSON logs; else pino-pretty |
| `TEAM_ACCESS_TOKEN` | yes | Shared secret for UI cookie |
| `DATABASE_URL` | yes | Postgres connection string |
| `FLIPKART_EMAIL` | yes | Seller login |
| `FLIPKART_PASSWORD` | yes | Seller password |
| `PUPPETEER_EXECUTABLE_PATH` | Cloud Run | `/usr/bin/chromium` in the image |
| `PUPPETEER_SKIP_DOWNLOAD` | Cloud Run | `true` in Docker |
| `LOG_LEVEL` | no | Default `info` |
| `OTP_TIMEOUT_MS` | no | Default `300000` (5 min) |
| `DOWNLOAD_DIR` | no | Defaults to OS temp `flipkart-downloads` |
| `FLIPKART_MAX_OFFERS` | no | If set to N>0, only scrape first N offers (smoke tests) |
| `RECALL_CRON_EXPR` | no | Default `0 23 * * *` (11 PM IST) |
| `RECALL_STATUS_FILTER` | no | Default `PL_DISPATCHED,READY_FOR_PICK_UP,COMPLETED` |
| `RECALL_STALE_PROFILE_MAX_AGE_MS` | no | Default `21600000` (6 hours); old Chrome recall/cache folders are cleaned after runs |
| `FLIPKART_RECALL_SHEET_ID` | no | Defaults to the current recall Google Sheet ID |
| `FLIPKART_RECALL_SHEET_NAME` | no | Default `Flipkart` |
| `GOOGLE_SERVICE_ACCOUNT_JSON` | yes for recall Sheets append | Recommended. Full service-account JSON as one single-quoted `.env` line |
| `GOOGLE_SERVICE_ACCOUNT_JSON_B64` | optional | Alternative to JSON quoting: base64-encoded service-account JSON |
| `GOOGLE_SERVICE_ACCOUNT_EMAIL` | legacy fallback | Share the Google Sheet with this email as Editor |
| `GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY` | legacy fallback | PEM key, with `\n` newlines in `.env` |

### Cloud SQL `DATABASE_URL` example

```
postgresql://USER:PASS@localhost/flipkart?host=/cloudsql/PROJECT:REGION:INSTANCE
```

## API

All `/api/*` routes require the team auth cookie.

| Method | Path | Description |
|---|---|---|
| `POST` | `/api/scrape` | Start job → `{ jobId }`. Use `?force=1` to override an active job (else **409**) |
| `POST` | `/api/otp` | `{ jobId, code }` while status is `awaiting_otp` |
| `GET` | `/api/jobs/:id` | Status + recent logs |
| `POST` | `/api/recall-scrape` | Start recall job. Use `?force=1` to cancel/replace an active recall job |
| `POST` | `/api/recall-otp` | `{ jobId, code }` while recall status is `awaiting_otp` |
| `GET` | `/api/recall-jobs/:id` | Recall job status + recent logs |
| `GET` | `/api/offers` | Paginated offers (`?page=&limit=&q=`) |
| `GET` | `/api/offers/:id` | Offer + listings |

## Cloud Run deployment

Memory **2Gi** and **concurrency 1** are mandatory (Chromium is heavy; one scrape at a time).

```bash
export PROJECT=your-gcp-project
export REGION=asia-south1
export SQL_INSTANCE=PROJECT:REGION:INSTANCE
export DATABASE_URL='postgresql://USER:PASS@localhost/flipkart?host=/cloudsql/...'
export TEAM_ACCESS_TOKEN='long-random-string'
export FLIPKART_EMAIL='...'
export FLIPKART_PASSWORD='...'

chmod +x deploy.sh
./deploy.sh
```

Or manually:

```bash
gcloud builds submit --tag gcr.io/$PROJECT/flipkart-scraper

gcloud run deploy flipkart-scraper \
  --image gcr.io/$PROJECT/flipkart-scraper \
  --region asia-south1 \
  --add-cloudsql-instances $SQL_INSTANCE \
  --set-env-vars "DATABASE_URL=...,TEAM_ACCESS_TOKEN=...,FLIPKART_EMAIL=...,FLIPKART_PASSWORD=..." \
  --memory 2Gi --cpu 2 --timeout 900 --concurrency 1 \
  --no-allow-unauthenticated
```

Run migrations once via Cloud Run Jobs (also handled by `deploy.sh`):

```bash
gcloud run jobs create flipkart-migrate \
  --image gcr.io/$PROJECT/flipkart-scraper \
  --command node --args scripts/run-migration.js \
  --set-cloudsql-instances $SQL_INSTANCE \
  --set-env-vars "DATABASE_URL=..." \
  --region asia-south1

gcloud run jobs execute flipkart-migrate --region asia-south1 --wait
```

Restrict access with Cloud Run IAM (`--no-allow-unauthenticated`) and optionally IAP / Cloud Armor later.

## Team access — same LAN only

**Not public.** Teammates on the **same Wi‑Fi / office network** open your PC’s LAN URL.

```bat
scripts\start-team.bat
```

Or:

```powershell
powershell -ExecutionPolicy Bypass -File scripts/start-team.ps1
```

Example on your network: `http://192.168.1.215:8080` (use the IP the script prints).

1. Run the script on the machine hosting the app  
2. Share the printed `http://YOUR-LAN-IP:8080` link  
3. Teammates register/login  
4. Keep that PC on  

Firewall: the script tries to allow TCP **8080**. If others cannot connect, allow inbound 8080 in Windows Defender Firewall.

App binds to `0.0.0.0` so LAN clients can reach it (`BIND_HOST` override optional).

## Portable Windows package (no Node.js install)

Build once on your PC:

```bat
npm run package
```

Output:
- `dist\FlipkartOfferScraper-portable\` — folder to copy
- `dist\FlipkartOfferScraper-portable.zip` — share this

On any Windows PC (no Node install):
1. Unzip
2. `Configure.bat` → set `DATABASE_URL` + Flipkart login
3. `Start.bat`
4. Team opens `http://HOST-LAN-IP:8080`

Needs: **Google Chrome** + LAN access to Postgres. Cloud Run not required.

## Oracle Cloud Always Free

See [docs/ORACLE-FREE-DEPLOY.md](docs/ORACLE-FREE-DEPLOY.md) — Ampere A1 VM + `scripts/oracle-setup.sh`.

## First run / session persistence

In-process cron uses Asia/Kolkata by default (`node-cron`): offers at 9 AM, prices at 11 AM, and recall files at 11 PM.

| Env | Default | Meaning |
|---|---|---|
| `ENABLE_DAILY_CRON` | `true` | Set `false` to disable |
| `DAILY_CRON_EXPR` | `0 9 * * *` | Offer scrape cron expression |
| `PRICE_CRON_EXPR` | `0 11 * * *` | Selling-price scrape cron expression |
| `RECALL_CRON_EXPR` | `0 23 * * *` | Recall file scrape cron expression |
| `DAILY_CRON_TZ` | `Asia/Kolkata` | Timezone |

On **Cloud Run** (scale-to-zero), also add Cloud Scheduler so jobs fire even when cold:

```bash
gcloud scheduler jobs create http flipkart-daily-scrape \
  --location=asia-south1 \
  --schedule="0 17 * * *" \
  --time-zone="Asia/Kolkata" \
  --uri="https://YOUR-SERVICE-URL/api/scrape" \
  --http-method=POST \
  --headers="Content-Type=application/json,X-Team-Token=YOUR_TEAM_ACCESS_TOKEN" \
  --message-body='{"triggeredBy":"cloud-scheduler"}'
```

## In-app scrape preview

Flipkart blocks iframe embedding, so the dashboard shows a **live screenshot stream** from the Puppeteer session (works headless on Cloud Run too). Set `SCRAPER_HEADLESS=true` on Cloud Run.

## XLSX export

- `/api/export/listings.xlsx` — filtered listings (CSV columns + Offer ID + Downloaded date)
- `/api/export/listings.xlsx?new=1` — only **new** Listing ID/FSN/SKU first seen that day
- Also available from **Listings** and **Analysis** pages with current filters

1. Open the Cloud Run URL, log in with `TEAM_ACCESS_TOKEN`.
2. Click **Start scrape**.
3. Enter OTP when the modal appears.
4. Cookies + `localStorage` are saved to `seller_sessions`. Later scrapes usually skip OTP unless Flipkart forces re-auth.

## Troubleshooting

| Symptom | What to do |
|---|---|
| Stuck on `awaiting_otp` | Submit OTP in the modal within 5 minutes; check email/SMS for Flipkart code |
| Job fails with CAPTCHA | Manual intervention required — do not blind-retry; log into seller panel once from a normal browser if needed |
| Session expired mid-run | Worker re-logins **once** and retries the current offer; if that fails the job fails |
| `409` on start scrape | Another job is `queued`/`running`/`awaiting_otp` — wait, or use **Force start** / `?force=1` |
| Chromium crash / OOM | Ensure Cloud Run memory ≥ 2Gi; concurrency must be 1 |
| CSV columns look wrong | Raw CSV row is always stored in `offer_listings.raw_row`; check logs for missing-column warnings |
| Local Puppeteer can't find Chrome | Unset `PUPPETEER_SKIP_DOWNLOAD` or set `PUPPETEER_EXECUTABLE_PATH` to your Chrome binary |

## Edge cases handled

- OTP mid-scrape → pause, UI modal, resume
- Captcha → fail with clear message
- Per-offer failures → recorded in `scrape_jobs.failed_offers`, continue
- Unexpected CSV columns → keep `raw_row`
- Concurrent starts → HTTP 409 unless forced
- Progress checkpointed to DB every 5s (Cloud Run timeout 900s in deploy example)
