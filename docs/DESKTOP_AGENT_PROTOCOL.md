# Desktop Agent Protocol (v1)

Design contract for turning the Windows desktop worker into a **server-provisioned
agent**: an admin signs in once with their web-dashboard credentials, the server
grants the app everything it needs (database access, marketplace credentials,
schedules, Google/e-mail keys), the web interface drives it (jobs, commands,
cron schedule), and marketplace logins are automated like a human with a manual
fallback whose cookies are persisted.

All work packages MUST follow this document. If something here is wrong or
impossible, make the smallest deviation, and record it in the "Deviations"
section at the bottom of this file in the same commit.

## 0. Principles

1. **Control plane = HTTPS to the web app** (`/api/desktop/*`). **Data plane = PostgreSQL**
   (unchanged: workers write scraped rows straight to the DB; web enqueues job rows,
   desktop claims them with `FOR UPDATE SKIP LOCKED` + LISTEN/NOTIFY).
2. **The desktop never needs hand-typed secrets.** After admin sign-in it receives a
   *grant* (§3). Hand-edited `worker-config.json` keeps working as an offline/legacy
   fallback and is never overwritten with secrets.
3. **Admin only.** Only `users.role = 'admin'` can obtain a device token or grant.
4. **No secret ever lands in logs, SSE events, error messages, or git.**
5. **Backwards compatible local API.** The C# shell and the HTML UI call
   `/api/auth/login|me|logout`, `/api/status`, `/api/scheduler*`, `/api/login/*`,
   etc. on the local node server. Existing request/response shapes must keep
   working (fields may be added, never removed/renamed).
6. **Fail safe, not silent.** A failed marketplace login never loops: bounded
   attempts, cool-down, then hand over to manual login.

## 1. Data model (new migrations)

`migrations/023_desktop_agent.sql` (server-side agent tables) and
`migrations/024_marketplace_sessions_and_job_claims.sql`. Both idempotent
(`IF NOT EXISTS`, `to_regclass` guards for tables created lazily by `ensureSchema`)
and must apply on a fresh database (`scripts/lib/test-db.js` proves it).
Mirror any DDL needed at runtime in the matching `ensureSchema()` where the
existing code does so (see `src/db.js`, `src/db/offerDb.js`).

```sql
desktop_devices(
  id BIGSERIAL PK, device_id TEXT UNIQUE NOT NULL,          -- client UUID, stable per install
  user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  device_name TEXT NOT NULL DEFAULT '', platform TEXT, app_version TEXT,
  token_hash TEXT NOT NULL,                                  -- sha256 hex of the bearer token
  token_expires_at TIMESTAMPTZ NOT NULL, revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ DEFAULT now(), last_seen_at TIMESTAMPTZ, last_ip TEXT,
  status JSONB NOT NULL DEFAULT '{}'::jsonb                  -- last heartbeat payload (no secrets)
)
desktop_commands(
  id BIGSERIAL PK, device_id TEXT NULL,                      -- NULL = any online device (first to fetch wins)
  command TEXT NOT NULL, payload JSONB NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'pending',                    -- pending|delivered|done|failed|expired
  created_by INT REFERENCES users(id), created_at TIMESTAMPTZ DEFAULT now(),
  delivered_at TIMESTAMPTZ, delivered_to TEXT, finished_at TIMESTAMPTZ, result JSONB
)
desktop_schedule_runs(                                       -- distributed run-once lock + history
  task TEXT NOT NULL, run_date DATE NOT NULL, device_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'running',                    -- running|success|failed|skipped
  started_at TIMESTAMPTZ DEFAULT now(), finished_at TIMESTAMPTZ, error TEXT,
  PRIMARY KEY (task, run_date)
)
marketplace_sessions(
  id BIGSERIAL PK, marketplace TEXT NOT NULL, account_key TEXT NOT NULL,
  cookies_json JSONB NOT NULL DEFAULT '[]', local_storage JSONB NOT NULL DEFAULT '{}',
  user_agent TEXT, state TEXT NOT NULL DEFAULT 'missing',    -- valid|expired|missing|needs_manual|login_failed
  login_method TEXT,                                         -- cookies|auto|manual|imported
  fail_count INT NOT NULL DEFAULT 0, next_attempt_at TIMESTAMPTZ, last_error TEXT,
  last_login_at TIMESTAMPTZ, last_validated_at TIMESTAMPTZ, updated_by_device TEXT,
  created_at TIMESTAMPTZ DEFAULT now(), updated_at TIMESTAMPTZ DEFAULT now(),
  UNIQUE (marketplace, account_key)
)
-- job tables: recall_scrape_jobs, active_listing_jobs, amazon_asin_scrape_jobs,
-- review_scrape_jobs, myntra_scrape_jobs, scrape_jobs, price_scrape_jobs
ALTER TABLE <each, guarded by to_regclass> ADD COLUMN IF NOT EXISTS claimed_by_device TEXT,
                                           ADD COLUMN IF NOT EXISTS claimed_at TIMESTAMPTZ;
```

Settings (existing `app_settings` key/value): `desktop_schedule` (JSON string, §5),
`desktop_schedule_version` (integer string), `desktop_database_url`,
`execution_mode` (`desktop`|`vps`, default `desktop`),
`amazon_email`, `amazon_password`, `myntra_email`, `myntra_password`
(new secret values are stored through `src/utils/secretBox.js` as `v1.` strings;
readers transparently decrypt `v1.` values and pass plaintext legacy values through;
existing `flipkart_email`/`flipkart_password`/`flipkart_price_phone` keep working).

## 2. Device authentication

`POST /api/desktop/auth/login` (public, rate limited)

```json
{ "email": "...", "password": "...", "deviceId": "uuid", "deviceName": "OFFICE-PC-1",
  "platform": "win32", "appVersion": "1.0.0" }
```
→ `200 { "ok": true, "token": "fdw_<43+ chars base64url>", "expiresAt": ISO, "user": {id,name,email,role},
"device": {"deviceId": "..."}, "serverTime": ISO }`
Errors (always `{ok:false, code, error}`): `400 bad_request`, `401 invalid_credentials`,
`403 not_admin`, `429 rate_limited` (+`Retry-After`; 5 failures / 15 min per
IP+email, in-memory + test-resettable), `503 server_error`.

* Credential check is shared with the web login via `src/utils/loginService.js`
  (`authenticate(email, password) -> { user, via }`; Neon Auth first when
  configured, then the local bcrypt hash — same order as the web `POST /login`).
  Constant-time-ish: always run a hash compare even for unknown users.
* Token = `fdw_` + 32 random bytes base64url. Only `sha256(token)` is stored.
  TTL 90 days, sliding: a successful authenticated call when <30 days remain
  returns `"tokenRefresh": {"token", "expiresAt"}` in the JSON body (once) and the
  old hash is replaced.
* Same `deviceId` logging in again replaces the previous token (re-login).
* `requireDevice` middleware: `Authorization: Bearer fdw_…` → device row not
  revoked, not expired, owner still `role='admin'` → `req.device`, `req.user`.
  Updates `last_seen_at`/`last_ip` (throttled to once per 30 s).
  Failures: `401 invalid_token` / `401 token_expired` / `403 not_admin`.
* `POST /api/desktop/auth/logout` (device auth) → revokes the device token.
* Production requires HTTPS for `/api/desktop/*` except from loopback
  (`x-forwarded-proto`/`req.secure`), overridable with
  `ALLOW_INSECURE_DESKTOP_API=true` (tests set it). Otherwise `403 https_required`.

## 3. Grant — "all access like the server"

`GET /api/desktop/grant` (device auth, `Cache-Control: no-store`)

```jsonc
{ "ok": true, "grantVersion": "<sha1 of canonical JSON of everything below>",
  "issuedAt": ISO,
  "database": { "url": "postgresql://…" | null, "source": "setting|env|request-local",
                "warning": null | "server database is loopback-only; set desktop_database_url" },
  "env": { /* allowlisted keys only, see below */ },
  "marketplaces": {
    "flipkart": { "email": "", "password": "", "pricePhone": "" },
    "amazon":   { "email": "", "password": "" },
    "myntra":   { "email": "", "password": "" } },
  "google": { "serviceAccountJson": "<json string>" | null, "recallSheetId": "", "recallSheetName": "" },
  "schedule": { "version": 7, "enabled": true, "timezone": "Asia/Kolkata", "tasks": { … §5 } },
  "executionMode": "desktop",
  "features": { "agentProtocol": 1 } }
```
* `database.url` resolution: `desktop_database_url` setting → `DESKTOP_DATABASE_URL` env
  → `DATABASE_URL` env **only if** its host is not loopback or the requester itself
  is on loopback. Otherwise `url:null` + `warning` (desktop keeps its configured URL).
* `env` allowlist (exact set, nothing else is ever sent):
  `PRICE_DATABASE_URL, OFFER_DATABASE_URL, AMAZON_DATABASE_URL, FLIPKART_RECALL_SHEET_ID,
  FLIPKART_RECALL_SHEET_NAME, RESEND_API_KEY, RESEND_FROM, EMAIL_PROVIDER, ALERT_EMAIL_TO,
  CAPSOLVER_API_KEY, GEMINI_API_KEY, AMAZON_OWN_BRANDS, SCRAPER_NO_PROXY, TZ_DISPLAY`
  (skip keys that are unset). Loopback DB URLs are filtered out like `database.url`.
* Every grant fetch is audit-logged (`logger.info`, device id + user id, never values).
* Non-admin → `403 not_admin`.

## 4. Heartbeat and commands

`POST /api/desktop/heartbeat` (device auth) — desktop sends every ~30 s (±5 s jitter):

```jsonc
{ "status": { "appVersion": "1.0.0", "grantVersion": "…", "scheduleVersion": 7,
    "workers": { "offers": {"running": false, "jobId": null}, "prices": {…}, "recall": {…},
                 "activeListings": {…}, "amazon": {…}, "myntra": {…}, "reviews": {…} },
    "sessions": { "flipkart": {"state":"valid","method":"manual","lastValidatedAt":ISO,"cookieCount":42},
                  "amazon": {…}, "myntra": {…} },
    "db": {"ok": true, "latencyMs": 12}, "queueListener": true, "osUptimeSec": 123 } }
```
→ `{ ok, serverTime, grantVersion, scheduleVersion, commands: [ {id, command, payload} ], tokenRefresh? }`
* Stores `status` JSONB (secrets stripped), returns pending commands for this device or
  `device_id IS NULL` (atomically `delivered`, `FOR UPDATE SKIP LOCKED`), expires commands
  pending > 15 min.
* If `grantVersion`/`scheduleVersion` differ from the server's, the desktop re-fetches the grant.
* `POST /api/desktop/commands/:id/result` `{status:'done'|'failed', result}` (device auth).

Commands (web → desktop): `run-task {task}`, `login-marketplace {marketplace, mode:'auto'|'manual'}`,
`validate-session {marketplace}`, `sync-grant`, `flush-staging`, `check-update`.

## 5. Schedule (cron setup from the web interface)

Stored server-side (`desktop_schedule` + `desktop_schedule_version`); web is the source of
truth, desktop pulls it (grant / heartbeat) and may also push edits (admin device) with
optimistic locking.

```jsonc
{ "enabled": true, "timezone": "Asia/Kolkata",
  "tasks": { "<offers|prices|recall|activeListings|amazon|myntra|reviews>":
      { "enabled": true, "time": "09:00", "days": [0,1,2,3,4,5,6], "cron": null | "0 9 * * 1-5" } } }
```
* `cron` (5-field, lists/ranges/steps, evaluated in `timezone`) wins over `time`+`days` when set; invalid cron
  → `400` on save, ignored with a warning on desktop. `time`/`days` stay for the simple UI.
* Defaults when never saved are seeded from the existing envs (`ENABLE_*_CRON`, `*_CRON_EXPR`):
  offers 09:00 on, prices 11:00 on, recall 23:00 on, activeListings 06:00 on, myntra 01:00 on,
  amazon off, reviews off — unless the env flags say otherwise.
* `GET /api/desktop/schedule` (device) `→ {ok, version, schedule}`;
  `PUT /api/desktop/schedule` (device) `{ baseVersion, schedule }` → `200 {version}` or `409 {version, schedule}`.
* Web (cookie auth, admin): `GET|PUT /api/desktop-admin/schedule` same semantics, `PUT` bumps the version.
* **Run-once-per-day across many desktops:** before launching a due task the desktop
  claims `INSERT INTO desktop_schedule_runs(task, run_date, device_id) … ON CONFLICT DO NOTHING`;
  only the inserter runs it, then updates `status/finished_at/error`. Manual `run-task` commands bypass the claim.
* `execution_mode = desktop` (default): VPS cron jobs that would launch Chromium
  (`src/utils/scheduler.js`: offer, price, recall, active listings, myntra, amazon, amazon DOTD,
  reviews, BBD sheet) are **not registered**; non-browser jobs (DB sync, retention) stay.
  `EXECUTION_MODE=vps` (env, wins over the setting) restores today's behaviour exactly.

## 6. Web admin API (cookie session, admin only) — `/api/desktop-admin/*`

`GET devices` (id, name, user, platform, version, lastSeenAt, online = seen < 90 s, status),
`POST devices/:deviceId/revoke`, `GET|PUT schedule`, `POST commands {deviceId?, command, payload}` (validated against the command list),
`GET commands?limit=` (recent + results), `GET|PUT marketplace-credentials` (GET returns masked values;
PUT writes through `secretBox`, empty string = keep existing, `null` = clear),
`GET sessions` (marketplace session metadata, **never** cookie values),
`POST sessions/:marketplace/cookies` (import pasted cookies → store → `state:'valid'` only after validation),
`GET|PUT execution-mode`, `GET runs?limit=` (desktop_schedule_runs history).
UI page `/desktop` (nav entry "Desktop Agent", admin only) consumes these.

## 7. Signup and approval (web)

* `GET|POST /register` and `POST /api/auth/signup`: name, email, password (≥ 10 chars,
  letter+digit), honeypot field, IP rate limit (5/hour), duplicate-email check (generic
  response that does not reveal existence is NOT required for signup but must not crash).
* New accounts: `role='member'`, `access` = pending (`approved:false`, no marketplaces/panels,
  `can_scrape:false`, `can_download:false`); Neon Auth identity created best-effort when configured.
  Admins are e-mailed (best effort, via `notify`) and see a "Pending approval" badge in `/admin/users`
  with one-click Approve (sets member defaults) / Reject (delete).
* Pending users can sign in but only see `/pending` ("waiting for admin approval"); every other
  page/API is denied by `requirePageAuth`/`access` rules. Password reset already exists and must keep working.
* `/register` replaces the current redirect to `/login?neon=1`; `/login` links to it.

## 8. Desktop agent (Windows app, Node engine)

New/changed modules under `desktop-worker/src`:

* `agent/agent-client.js` — HTTPS client + state machine
  (`signed-out → signing-in → connected → degraded(offline, cached grant) → signed-out`),
  persistent `deviceId` (`data/device.json`), token + cached grant encrypted at rest
  (`agent/secure-store.js`: Windows DPAPI via PowerShell `ProtectedData` with fallback to
  AES-256-GCM using a per-install key file `0600`; Linux/macOS use the AES path),
  exponential backoff, `login/logout/fetchGrant/applyGrant/startHeartbeat/stop`, emits
  `state`, `grant`, `command`, `log`. Server URL: `worker-config.json:serverUrl` →
  `APP_PUBLIC_URL` env → `https://scraper.youthnic.shop`. HTTPS enforced except loopback or
  `allowInsecureServer:true`. 15 s request timeout, no retry on 4xx.
* `applyGrant` writes: allowlisted `process.env`, `db.updateDatabaseUrl()` (when non-null),
  marketplace credentials into `marketplace-auth` (and legacy `FLIPKART_EMAIL/PASSWORD` env),
  `GOOGLE_SERVICE_ACCOUNT_JSON`, schedule into the cron manager. Never writes secrets to `worker-config.json`.
* `auth/auth-service.js` — keeps its public API (`login`, `getSavedUser`, `logout`) and the local
  `/api/auth/*` contract; login goes through the agent client; if the server is unreachable **and**
  a direct `databaseUrl` is configured it falls back to the legacy DB bcrypt check (admin role required,
  marked `mode:"offline-db"`); a saved valid token+cached grant keeps the app usable offline (`degraded`).
* `server.js` — wires the agent (start on boot when a token exists, on login otherwise), exposes
  `GET /api/agent/status`, `POST /api/agent/sync`, `GET /api/sessions`, `POST /api/sessions/:marketplace/login|validate`,
  executes server commands (via a command executor module), reports worker/session/db status in heartbeats.
* `queue/queue-claimer.js` — the job claim logic extracted from `server.js` into a testable module
  `createQueueClaimer({ db, workers, log, deviceId })` with `checkPendingJobs()`; stamps
  `claimed_by_device/claimed_at`; on boot re-queues this device's orphaned `running` rows.
* `scheduler/cron-manager.js` — supports `cron`, remote schedule application
  (`applyRemoteSchedule`), run-once claims in `desktop_schedule_runs`, pushes UI edits to the server.
* `scheduler/cron-expr.js` — dependency-free 5-field cron parser/matcher/next-run (unit tested).

## 9. Marketplace authentication ("login like a human, fall back to manual, keep cookies")

`desktop-worker/src/auth/marketplace-auth.js`:

```
ensureSession({ marketplace, browser?, page?, notify, otpProvider, allowManual = true, headless })
  -> { ok, state, method: 'cookies'|'auto'|'manual', cookieCount, page? }
getSessionStatus(marketplace) -> { state, method, cookieCount, expiresAt, lastValidatedAt, lastError, nextAttemptAt }
persistSession(marketplace, page) / restoreSession(marketplace, page) / clearSession(marketplace)
```
1. **restore** cookies/localStorage from, in order: `data/sessions/<marketplace>.json`, DB `marketplace_sessions`,
   (flipkart only) legacy `seller_sessions` → `adapter.isLoggedIn(page)` validation. Valid ⇒ done (`method:'cookies'`).
2. **auto login** (human-like) only if credentials were granted/configured and `next_attempt_at` allows it:
   step machine with randomised typing cadence, mouse movement, think-time between steps, per-step verification,
   one login in flight per marketplace, OTP via `otpProvider` (reuses `src/utils/otp-bus.js` /
   relay table), CAPTCHA detection ⇒ immediately stop auto and go manual. Max 2 attempts per run,
   `fail_count` + exponential cool-down persisted in `marketplace_sessions` (1 h, 4 h, 12 h) so a bad
   password / CAPTCHA wall is never hammered.
3. **manual fallback**: open a *visible* browser on the persistent profile, tell the operator what to do
   (`notify`, SSE `need_login`, heartbeat `state:'needs_manual'`), poll `adapter.isLoggedIn` every 2.5 s up to
   15 min; when logged in, capture and persist. Window closed/timeout ⇒ `state:'needs_manual'`, jobs fail fast with a
   clear message rather than hanging.
4. **persist** on every successful login and at the end of jobs: file + DB (`marketplace_sessions`, and for
   flipkart also the legacy `seller_sessions` rows the web app reads) + `last_validated_at`.
5. Adapters: `flipkart` (Seller Hub; wraps the proven `src/scraper/login.js` flow for the automatic path),
   `amazon` (amazon.in `ap/signin` email → continue → password; Seller Central), `myntra` (Partner portal),
   plus a config-driven `FormLoginAdapter` base class (login URL, selector sets, success predicate, OTP/CAPTCHA
   detectors) and a `fake` adapter bound to `scripts/lib/fake-marketplace.js` for tests only
   (`MARKETPLACE_FAKE_BASE_URL` must be set).
6. Workers (offers, prices, recall, active listings, …) call `ensureSession` instead of private login
   code; `browser-service.js` keeps its exports (`launchLoginWindow`, `performHumanLogin`, `syncSessionCookies`,
   `restoreSessionCookies`, `checkSavedLoginState`) as thin wrappers so existing callers/tests keep working.

## 10. Tests

* `scripts/lib/test-db.js` — throwaway Postgres DB with all migrations (exists).
* `scripts/run-tests.js` — runs the legacy list then `scripts/unit/*.test.js` (sorted); each file is a node
  process that exits non-zero on failure and prints `<name>: OK` on success. Receives `DATABASE_URL` of a throwaway DB.
* Unit/integration tests are written by each work package under `scripts/unit/`:
  `10-*` server, `20-*` marketplace, `30-*` desktop agent, `40-*` scheduler/queue, `50-*` signup/UI,
  `90-e2e-*` full system (web app + desktop engine + fake marketplace + real Chrome).
* No test may touch the developer's real DB, real marketplaces, or the network beyond loopback.
* Tests that need Chrome use the puppeteer cache (`resolveBrowserPath()` already finds it) and run headless.

## Deviations

- **Test file grouping (§10):** work-package tests are grouped as
  `10-desktop-auth` (§§2–6 server), `30-desktop-agent` (§§8–9 incl. cron-expr,
  secure-store, queue claimer, agent client vs the real server routes, and
  marketplace `ensureSession` against `scripts/lib/fake-marketplace.js` with
  real headless Chrome), and `50-signup-ui` (§7 + `/desktop` page) instead of
  separate `20-*`/`40-*` files. `40-desktop-ui` drives the desktop UI in headless
  Chrome against a canned engine API. `90-e2e-desktop` is the full-process
  boot: the real web app and the real desktop engine (started through its
  supervisor) with an admin session on the web side: sign-in outcomes, grant,
  restart onto the granted database, schedule in both directions, a web
  command, and revocation. The C# shell and the Windows installer are not
  started in tests (no Windows runner); the release workflow builds them.
- **Secure store (§8):** the DPAPI path is implemented (win32 PowerShell
  `ProtectedData`) but only exercised on Windows; on Linux/macOS the
  AES-256-GCM fallback is used and tested. A DPAPI blob read on a
  non-Windows host is treated as missing.
- **Marketplace workers (§9.6):** only the offer worker had private desktop
  login code, so it is the one rewired to `ensureSession`. The other desktop
  workers delegate to the root-app runners, which keep their existing
  server-side session handling; `browser-service.js` exports are unchanged
  and are wrapped by the Flipkart adapter.
- **Schedule defaults (§5):** when a task's env cron expression is not a
  simple daily/weekly pattern it is stored as the task's `cron` override
  with the spec default time/days (which the cron then wins over).

## Later changes to the protocol

- **Schedule runs are per occurrence (§5).** `desktop_schedule_runs` is keyed by
  `(task, run_date, run_slot)` (migration 025). `run_slot` is `''` for a task that runs once a day and the
  `HH:MM` of the occurrence for a cron task, so a cron such as `0 9,15 * * *` runs twice a day instead of once.
  The desktop falls back to the one-row-per-day SQL when the column does not exist yet (older server). A run
  that is deferred because another worker is busy releases its claim and is retried (up to 4 h), instead of
  being marked done and lost. `nextRun` is evaluated in the schedule's timezone, not the PC's, and
  missed-run recovery is cron-aware (latest occurrence in the last 3 h).
- **Token rotation has a grace period (§2).** When a token is rotated the previous token stays valid for 24 h
  (`prev_token_hash`, `prev_token_valid_until`, migration 025). A response lost in transit or two requests in
  flight at rotation no longer lock the desktop out with a 401. A request authenticated by the previous token
  is answered with a fresh `tokenRefresh`, so the device converges on the new token on its own.
- **Marketplace cool-down escalates (§9).** Every failed automatic login is recorded, so the cool-down grows
  1 h → 4 h → … → 12 h as specified. Before, only the first failure counted after a cool-down expired.
- **Placeholder credentials are not credentials.** The desktop seeds `FLIPKART_EMAIL=seller@local` /
  `FLIPKART_PASSWORD=local` for modules that insist on a value; the auto login treats that pair as "not
  configured" and never types it into a site.
- **OTP hand-off.** A login that needs a one-time code asks the operator (`need_otp` SSE event, dialog in the
  desktop UI, `POST /api/sessions/:marketplace/otp`). The code is held in memory only and never logged. After
  3 minutes without a code the login fails and the cool-down rules apply.
- **Login modes.** `POST /api/sessions/:marketplace/login` and the `login-marketplace` command accept
  `mode: auto` (automatic, then a visible window), `manual` (skip the automatic attempt) and `never-manual`
  (unattended: fail rather than open a window). `never-manual` used to behave like `auto` in the command.
- **First run needs no local configuration (§3, §8).** A desktop with no `databaseUrl` in `worker-config.json`
  uses the database from the grant. The grant is cached encrypted; at the next start the engine applies the
  cached database *before* any connection pool is built (`FDW_DATABASE_URL_OVERRIDE`), so the first sign-in
  needs one restart. The engine runs under a small supervisor and restarts itself (exit code 75) when no scrape
  is running; started without a supervisor it shows a banner asking the operator to reopen the app. A
  `databaseUrl` set in `worker-config.json` always wins over the server's.
- **Error codes on desktop sign-in.** The engine's `POST /api/auth/login` returns a stable `code`:
  `invalid_credentials`, `not_admin`, `rate_limited`, `https_required`, `unreachable`. A rate-limited reply is
  final (it used to fall through to the direct-database check).
- **Tuning knobs for tests.** `WORKER_CONFIG_PATH`, `WORKER_DATA_DIR` and `FDW_HEARTBEAT_MS` move the config, the
  data directory and the heartbeat interval (default 30 s) without touching the real files.

### Known limits

- **Amazon and Myntra sign-in selectors** were written from the sites' public pages and are exercised only
  against the fake marketplace; they have not been run against the live sites. The manual fallback keeps them
  usable, and the cool-down stops a wrong selector from hammering a login page.
- **Only the offer worker uses `ensureSession`** (see above). Recall and active-listings still use the root-app
  runners' own login and OTP flow.
- **Private repositories.** The desktop's updater and the web console's download links read GitHub releases
  without a token. If the repository is private, both answer 404. Publish releases from a public repository (or
  a releases-only repository), or add a read-only token path, before relying on automatic updates.
- **`SESSION_SECRET` must stay stable.** Marketplace passwords in the settings table are encrypted with a key
  derived from it (`secretBox`); rotating it makes the stored passwords unreadable until they are saved again.
