# Working Check — FBF Recall + Automatic Login (30 Oct 2026)

User requirement: no manual login. Login must happen automatically, human-like,
one step at a time, using Flipkart Seller Hub ID/password stored in Settings.
Desktop worker must use the same Settings credentials. Test step-by-step.

## 1. Credential source (verified)
- `src/utils/settings.js#getSellerCredentials()` reads `app_settings`
  keys `flipkart_email` / `flipkart_password` (Settings page), fallback `.env`.
- `src/scraper/recall-runner.js` calls `getSellerCredentials()` in
  `ensureLoggedIn()` / `runRecallScrape()`. No other credential store.
- `desktop-worker/src/scraper/recall-worker.js` delegates to the same
  `runRecallScrape()`, so desktop uses identical Settings credentials.
- Live probe 30-Oct: EMAIL-SET yes (21 chars, Vbe***), PASS-SET yes (14 chars).
  Recall worker log: "Using Flipkart seller account: Vbexports@outlook.com".

## 2. Human-like automatic login (verified in code)
- `src/scraper/login.js`: single-flight guard `stepRunning`,
  `runStepsSequentially()` with `lookAround()` 800–1600 ms calm beats between steps.
- Steps: open-homepage → check-existing-session → open-login → enter-email →
  go-to-password (Next, up to 3 tries) → enter-password → submit → settle-auth
  (CAPTCHA / OTP / dashboard verify).
- Typing: per-char 30–75 ms + extra for @ . ! $, Ctrl+A clear, ghost-cursor
  mouse moves with random offsets. No parallel browser ops.
- Session restore first (`seller_sessions` from DB), login only if invalid.
  Session persisted after success.

## 3. Current failure (job #22, stable-profile calm flow)
- Login/session step PASSES ("Seller Hub session valid").
- `navigateToRecallPage()` fails: recall deep-link
  `https://seller.flipkart.com/index.html#dashboard/fa/newRecall?state=COMPLETED`
  renders empty shell (textLen 0). First attempt 60 s shows no
  `button.downloadRecallFile` / `input[placeholder*=Search by Recall ID]`.
- Previous diagnosis: dist bundle fallback aborted + anti-bot script errors,
  possible proxy IP reputation or route change.

## 4. Fix applied this turn
- `navigateToRecallPage()` now:
  1. Captures `requestfailed` + console-error listeners.
  2. Saves diagnostics snapshot to `tmp/recall-diag/recall-<ts>-<tag>.json`
     (url, title, textLen, htmlLen, scripts, app-root flags, body head).
  3. On empty first attempt: human pause 2.5 s → dashboard shell →
     human pause 2.5 s → discover recall link in SPA → navigate → 60 s retry.
  4. Error message includes textLen/htmlLen/failedReq/consoleErr + snapshot path.
  5. Bounce message corrected: worker retries login automatically from
     Settings; no manual login step.
- Next: run one bounded live recall (max 1) to collect new diagnostics,
  then update selectors/route only from observed snapshot.

## 5. Breakthrough — job #23 (bounded live run, max 1)
- Automatic login from Settings WORKED end-to-end, no manual login.
- `Seller Hub login complete` → bulk recall file downloaded → 245 recalls parsed
  (PL_DISPATCHED, READY_FOR_PICK_UP, COMPLETED) → Sheet lookup 382 IDs →
  244 already in Sheet, 1 new (SP_5419716, nad_har_wh_kl_nl_01nl).
- Detail step failed only on search-input selector:
  `Waiting for selector input[placeholder*="Search by Recall ID" i] failed`.
- Fix: `findRecallSearchInput()` tries 5 variants + dumps actual inputs on
  failure (`tmp/recall-diag/search-input-missing`); search-button finder now
  uses the discovered selector. Bundle copy re-synced (hash match).

## 6. Job #24 diagnostics (same session, minutes after #23 success)
- Session restore → valid, dashboard shell loads (title "Seller Dashboard",
  nav: Home/Listings/Inventory/Orders/Payments/Growth/Ads/Reports, weekly brief).
- Recall deep-link `#dashboard/fa/newRecall?state=COMPLETED` stayed on dashboard
  home: textLen 647–722, htmlLen ~355–363k, no `#app/#root/__NEXT_DATA__`,
  only `app-container`. FA recall micro-frontend did NOT mount.
- Failed requests are trackers only (quora/facebook/clarity/setu logo) —
  proxy is not blocking core; recall chunk likely never requested or silently skipped.
- Contrast: #23 did a FRESH login ("Seller Hub login complete") and the recall
  module mounted + bulk file downloaded (245 recalls). #24 reused stored session
  and the module did not mount. Pattern: fresh-login mounts reliably,
  restored-session deep-link is flaky.
- Next fix (no live hammering now): prefer in-SPA menu navigation
  (Fulfillment/Recall menu click from dashboard) over direct deep-link goto,
  or force one fresh login when recall mount fails. Single bounded run only
  after cooldown.

## 7. Detail-search root causes found via DOM snapshots + screenshots
- Search box text never stuck: `page.type` keystrokes never land (focus stolen
  by list polling re-renders; box read back `""`). Fixed with React native
  value setter + input/change event; box now retains `5419716`/`SP_5419716`.
- A synthetic `input`/`change` dispatch AFTER real typing was removed — it made
  React reset the controlled box to empty.
- Submit: Enter-while-focused first, then magnifier click. Never Apply (Apply
  re-fetches the unfiltered list and wipes the text).
- Row UI is NOT an ellipsis menu: each recall is an `<a>` numeric-ID link +
  `SEE DETAILS` button. `openRecallRowMenu` rewritten for that UI.
- Enter/magnifier still do not filter server-side for this ID. Pager forensics:
  `SEE NEXT` is `display:none` (mobile only); desktop uses
  `PageNavigatorContainer` number inputs. Scan now drives next-arrow or types
  next page number; sort-by-Recall-ID toggle added before scan.
- Status: bulk download + 244/245 skip working every run; 1 new recall detail
  pending until row is reached via pager.

## 8. Step-by-step tests (one by one, no hammering)
1. `node scripts/test-login-sequencing.js` — overlap guard + calm pacing.
2. `node scripts/test-otp-relay.js` — OTP handoff.
3. `node scripts/test-ratecard-upsert.js` — rate-card validation.
4. `node scripts/test-scheduler-persist.js` — scheduler persist.
5. `node scripts/test-desktop-ui-wiring.js` — desktop UI contract.
6. Full `node scripts/run-tests.js` (11 tests).
7. One bounded live recall `node ./tmp/live-recall.js` (max 1, 7-min cap).
- Do NOT run repeated live logins if CAPTCHA reappears (account safety).
