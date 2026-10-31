# Worker Working-Check Matrix (Oct 30, 2026 — verified by execution)

How to re-verify: `node scripts/run-tests.js` (9 tests),
`node scripts/test-all-35-views.js` (36/36), and
`DESKTOP_NO_AUTOSTART=1 node desktop-worker/src/server.js` → http://127.0.0.1:48291.

| Worker | Module loads | Input validation | Server API | Desktop UI controls | Scheduler task | Web monitoring | Verdict |
|---|---|---|---|---|---|---|---|
| Offers | ✅ | ✅ overlap guard | ✅ start/stop/status | ✅ start/stop/pill | ✅ 09:00 daily | ✅ strip + activity | Working |
| Prices | ✅ | ✅ overlap guard | ✅ start/stop/status | ✅ start/stop/pill | ✅ 11:00 daily | ✅ strip + activity | Working |
| FBF Recall | ✅ | ✅ overlap guard | ✅ start/stop/status/otp | ✅ start/stop/pill + OTP card + relay (added) | ✅ 23:00 daily (added) | ✅ strip + activity + live page | Blocked on live run: needs one manual Seller Hub login (CAPTCHA on automated logins); recall app route bounces automated sessions to marketing homepage |
| Active Listings | ✅ | ✅ | ✅ start/stop | ✅ start/stop/pill | ✅ 06:00 daily | ✅ strip | Working (not live-run this session) |
| Amazon | ✅ | ✅ clear "No ASINs" error on empty start | ✅ start/stop | ✅ start/stop/pill (sends mode/workers; asins default []) | ✅ 06:00 daily | ✅ strip | Working; empty-ASIN manual start fails with clear error by design (queue/scheduler supplies ASINs) |
| Myntra | ✅ | ✅ defaults (startUrl/categoryIds) | ✅ start/stop | ✅ start/stop/pill | ✅ 01:00 daily | ✅ strip + activity | Working (not live-run this session) |
| Reviews | ✅ | ✅ defaults (marketplace/lookback) | ✅ start/stop | ✅ start/stop/pill | ✅ 08:00 daily | ✅ strip | Working (not live-run this session) |

Cross-cutting fixes applied (all verified):
- Frame-race safe helpers in `src/scraper/recall-runner.js` (job #16 root cause).
- Login hydration wait + Next-step retry loop in `src/scraper/login.js` (jobs #15/#17 root causes; job #18 logged in live).
- Session restore verified live (`Seller Hub session valid`, job #19).
- Bounce-aware `navigateToRecallPage` with explicit re-login/selector-drift errors.
- In-process OTP (`POST /api/recalls/otp` → otp-bus) + cross-process relay
  (`recall_otp_relay` table + 10s desktop poller) for desktop-claimed runs.
- Per-task scheduler for all 7 workers with persistence, catch-up, overlap
  guards, manual run, timezone labels; `DESKTOP_NO_AUTOSTART=1` safe mode.
- `flipkart_rate_cards` table + validated compare-and-skip upsert.
- Web dashboard worker-status strip (7 families, real states); desktop recall
  Start/Stop/pill/OTP card; UI wiring contract test (105 ids, 31 API paths).
- Recall failure reasons surfaced in UI: error sub-rows in recalls/live +
  monitor/activity jobs tables; overview strip detail includes the error and
  offer/price latest-job queries now carry error_message + finished_at.

Known non-blockers left as-is:
- Fire-and-forget worker starts return `success` before knowing the outcome;
  real status surfaces via polling/activity pages (by design for long runs).
- Desktop `updateWorkerStates` SSE + poll paths both carry `recallRunning`.
- Orphaned headless Chrome subprocesses from killed verification probes were
  left running per process rules; they exit on reboot.
- `Flipkart-Scraper-Worker-Tool/src` re-synced to root `src` (85 files
  compared, 0 differences after sync of the 8 drifted files); the shipped
  bundle now carries the recall/scheduler/OTP/rate-card fixes.
- SECURITY-AUDIT-REPORT.md findings (10 items) re-verification still open.
