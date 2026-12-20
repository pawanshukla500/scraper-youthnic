'use strict';

// State
let appState = {
  currentTab: 'tab-dashboard',
  offerRunning: false,
  priceRunning: false,
  activeListingsRunning: false,
  amazonRunning: false,
  myntraRunning: false,
  reviewsRunning: false,
  recallRunning: false,
  pipelineRunning: false,
  dbConnected: false,
  user: null,
  updateInfo: null
};

// DOM Elements - Status & Navigation
const dbBadge = document.getElementById('db-badge');
const workerStateBadge = document.getElementById('worker-state-badge');
const appVersionLabel = document.getElementById('app-version');
const sysAppRam = document.getElementById('sys-app-ram');
const sysFreeRam = document.getElementById('sys-free-ram');
const sysDbLatency = document.getElementById('sys-db-latency');
const sysStagingCount = document.getElementById('sys-staging-count');
const sysQueueListener = document.getElementById('sys-queue-listener');
const sysBrowserStatus = document.getElementById('sys-browser-status');

// Queue Monitor & Settings Inputs
const queueSummaryText = document.getElementById('queue-summary-text');
const queueFilterSelect = document.getElementById('queue-filter');
const queueTableBody = document.getElementById('queue-table-body');
const btnPollQueue = document.getElementById('btn-poll-queue');
const queueOtpBanner = document.getElementById('queue-otp-banner');
const queueOtpJobLabel = document.getElementById('queue-otp-job-label');
const inputQueueOtp = document.getElementById('input-queue-otp');
const btnSubmitQueueOtp = document.getElementById('btn-submit-queue-otp');
const cfgServerUrl = document.getElementById('cfg-server-url');
const btnSaveAllSettings = document.getElementById('btn-save-all-settings');
const saveConfigFeedback = document.getElementById('save-config-feedback');

// Auth Elements
const authModal = document.getElementById('auth-modal');
const authForm = document.getElementById('auth-form');
const inputAuthEmail = document.getElementById('input-auth-email');
const inputAuthPassword = document.getElementById('input-auth-password');
const btnSubmitAuth = document.getElementById('btn-submit-auth');
const authErrorAlert = document.getElementById('auth-error-alert');
const authErrorText = document.getElementById('auth-error-text');

const userProfilePill = document.getElementById('user-profile-pill');
const navUserName = document.getElementById('nav-user-name');
const navUserRole = document.getElementById('nav-user-role');
const btnSignOut = document.getElementById('btn-sign-out');

// Metric Elements
const statOffersCount = document.getElementById('stat-offers-count');
const statListingsCount = document.getElementById('stat-listings-count');
const statUniqueCount = document.getElementById('stat-unique-count');
const statPricesCount = document.getElementById('stat-prices-count');

// Offer Scraper Elements
const offerStatusPill = document.getElementById('offer-status-pill');
const offerProgressContainer = document.getElementById('offer-progress-container');
const offerProgressBar = document.getElementById('offer-progress-bar');
const offerProgressTitle = document.getElementById('offer-progress-title');
const offerProgressPct = document.getElementById('offer-progress-pct');
const offerProgressCounts = document.getElementById('offer-progress-counts');
const offerProgressSaved = document.getElementById('offer-progress-saved');
const btnStartOffers = document.getElementById('btn-start-offers');
const btnStopOffers = document.getElementById('btn-stop-offers');
const chkSkipTodayOffer = document.getElementById('chk-skip-today-offer');

// Price Scraper Elements
const priceStatusPill = document.getElementById('price-status-pill');
const priceProgressContainer = document.getElementById('price-progress-container');
const priceProgressBar = document.getElementById('price-progress-bar');
const priceProgressTitle = document.getElementById('price-progress-title');
const priceProgressPct = document.getElementById('price-progress-pct');
const priceProgressCounts = document.getElementById('price-progress-counts');
const priceProgressRate = document.getElementById('price-progress-rate');
const btnStartPrices = document.getElementById('btn-start-prices');
const btnStopPrices = document.getElementById('btn-stop-prices');
const chkForceAllPrices = document.getElementById('chk-force-all-prices');

// Active Listings Elements
const activeListingsStatusPill = document.getElementById('active-listings-status-pill');
const btnStartActiveListings = document.getElementById('btn-start-active-listings');
const btnStopActiveListings = document.getElementById('btn-stop-active-listings');

// Amazon Scraper Elements
const amazonStatusPill = document.getElementById('amazon-status-pill');
const btnStartAmazon = document.getElementById('btn-start-amazon');
const btnStopAmazon = document.getElementById('btn-stop-amazon');

// Myntra Scraper Elements
const myntraStatusPill = document.getElementById('myntra-status-pill');
const btnStartMyntra = document.getElementById('btn-start-myntra');
const btnStopMyntra = document.getElementById('btn-stop-myntra');

// Reviews Scraper Elements
const reviewsStatusPill = document.getElementById('reviews-status-pill');
const btnStartReviews = document.getElementById('btn-start-reviews');
const btnStopReviews = document.getElementById('btn-stop-reviews');

// FBF Recall Scraper Elements (Scheduler tab)
const recallStatusPill = document.getElementById('recall-status-pill');
const btnStartRecall = document.getElementById('btn-start-recall');
const btnStopRecall = document.getElementById('btn-stop-recall');

// Pipeline Button
const btnRunFullPipeline = document.getElementById('btn-run-full-pipeline');

// Terminal Elements
const terminalConsole = document.getElementById('terminal-console');
const logFilter = document.getElementById('log-filter');
const btnClearLogs = document.getElementById('btn-clear-logs');
const btnDownloadLogs = document.getElementById('btn-download-logs');

// Session Elements

// Scheduler Elements
const schedMasterEnable = document.getElementById('sched-master-enable');
const schedOfferTime = document.getElementById('sched-offer-time');
const schedPriceTime = document.getElementById('sched-price-time');
const schedNextOffer = document.getElementById('sched-next-offer');
const schedNextPrice = document.getElementById('sched-next-price');
const btnSaveScheduler = document.getElementById('btn-save-scheduler');
const schedTimezoneLabel = document.getElementById('sched-timezone-label');
const recallOtpJob = document.getElementById('recall-otp-job');
const recallOtpCode = document.getElementById('recall-otp-code');
const recallOtpFeedback = document.getElementById('recall-otp-feedback');
const btnSubmitRecallOtp = document.getElementById('btn-submit-recall-otp');
const SCHED_TASKS = ['offers', 'prices', 'recall', 'activeListings', 'amazon', 'myntra', 'reviews'];

function renderSchedulerTasks(scheduler) {
  if (!scheduler || !scheduler.tasks) return;
  if (schedTimezoneLabel && scheduler.timezoneLabel) {
    schedTimezoneLabel.innerText = `Timezone: ${scheduler.timezoneLabel}`;
  }
  window.FdwAgentUi?.renderSchedulerBanner(scheduler);
  for (const name of SCHED_TASKS) {
    const t = scheduler.tasks[name];
    if (!t) continue;
    const enableEl = document.getElementById(`sched-enable-${name}`);
    const timeEl = document.getElementById(`sched-time-${name}`);
    const nextEl = document.getElementById(`sched-next-${name}`);
    const lastEl = document.getElementById(`sched-last-${name}`);
    if (enableEl && document.activeElement !== enableEl) enableEl.checked = Boolean(t.enabled);
    if (timeEl && t.time && document.activeElement !== timeEl) timeEl.value = t.time;
    window.FdwAgentUi?.fillCron(name, t);
    if (nextEl) nextEl.innerText = `Next: ${t.nextIn || '--'}${t.nextRun ? ` (${t.nextRun})` : ''}`;
    if (lastEl) {
      const dur = t.lastDurationMs != null ? `, ${(t.lastDurationMs / 1000).toFixed(0)}s` : '';
      lastEl.innerText = `Last: ${t.lastRunDate || '--'}${t.lastResult ? ` - ${t.lastResult}` : ''}${dur}`;
    }
  }
}

// Staging Elements
const cfgStagingStatus = document.getElementById('cfg-staging-status');
const btnFlushStaging = document.getElementById('btn-flush-staging');
const stagingFeedback = document.getElementById('staging-feedback');

// Settings & Update Elements
const cfgDbUrl = document.getElementById('cfg-db-url');
const btnTestDb = document.getElementById('btn-test-db');
const testDbFeedback = document.getElementById('test-db-feedback');
const cfgGithubRepo = document.getElementById('cfg-github-repo');
const cfgCurrentVersion = document.getElementById('cfg-current-version');
const btnManualCheckUpdate = document.getElementById('btn-manual-check-update');
const updateCheckStatus = document.getElementById('update-check-status');
const updateBanner = document.getElementById('update-banner');
const updateVersionLabel = document.getElementById('update-version-label');
const btnViewUpdate = document.getElementById('btn-view-update');
const btnApplyUpdate = document.getElementById('btn-apply-update');
const updateDetailsCard = document.getElementById('update-details-card');
const modalReleaseName = document.getElementById('modal-release-name');
const modalReleaseTag = document.getElementById('modal-release-tag');
const modalReleaseDate = document.getElementById('modal-release-date');
const modalReleaseSize = document.getElementById('modal-release-size');
const modalReleaseNotes = document.getElementById('modal-release-notes');
const btnStartDownloadUpdate = document.getElementById('btn-start-download-update');

// 1. Tab Navigation
document.querySelectorAll('.nav-link').forEach((btn) => {
  btn.addEventListener('click', () => {
    const targetTab = btn.getAttribute('data-tab');
    document.querySelectorAll('.nav-link').forEach((b) => b.classList.remove('active'));
    document.querySelectorAll('.tab-pane').forEach((p) => p.classList.remove('active'));
    btn.classList.add('active');
    document.getElementById(targetTab)?.classList.add('active');
    const bodyEl = document.querySelector('.content-body');
    if (bodyEl) bodyEl.scrollTop = 0;
    appState.currentTab = targetTab;
  });
});

// Safe JSON fetch helper so transient engine restarts never leave unhandled promise rejections
async function apiFetchJson(url, options) {
  try {
    const res = await fetch(url, options);
    const data = await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, data };
  } catch (err) {
    return { ok: false, status: 0, data: { error: err.message || 'Worker engine restarting or unreachable' } };
  }
}

// 2. Authentication Handling
async function checkAuth() {
  try {
    const res = await fetch('/api/auth/me');
    const data = await res.json();
    if (data.authenticated && data.user) {
      setUserLoggedIn(data.user);
    } else {
      setUserLoggedOut();
    }
  } catch (_) {
    setUserLoggedOut();
  }
}

function setUserLoggedIn(user) {
  appState.user = user;
  authModal.classList.add('hidden');
  userProfilePill.classList.remove('hidden');
  navUserName.innerText = user.name || user.email;
  navUserRole.innerText = user.role || 'member';
  authErrorAlert.classList.add('hidden');
  window.FdwAgentUi?.setSignedIn(true);
}

function setUserLoggedOut() {
  appState.user = null;
  authModal.classList.remove('hidden');
  userProfilePill.classList.add('hidden');
  window.FdwAgentUi?.setSignedIn(false);
  window.FdwAgentUi?.prepareAuthOverlay();
}

authForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const email = inputAuthEmail.value.trim();
  const password = inputAuthPassword.value;

  btnSubmitAuth.disabled = true;
  btnSubmitAuth.innerText = 'Signing in...';
  authErrorAlert.classList.add('hidden');

  try {
    const res = await fetch('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password })
    });
    const data = await res.json().catch(() => ({}));
    if (data.success && data.user) {
      setUserLoggedIn(data.user);
      inputAuthPassword.value = '';
      refreshStatus();
      refreshStats();
      refreshQueue();
      loadConfig();
    } else if (window.FdwAgentUi) {
      window.FdwAgentUi.showAuthError(data, res.status);
    } else {
      authErrorAlert.classList.remove('hidden');
      authErrorText.innerText = data.error || 'Invalid email or password.';
    }
  } catch (err) {
    if (window.FdwAgentUi) {
      window.FdwAgentUi.showAuthError({ code: 'unreachable' }, 0);
    } else {
      authErrorAlert.classList.remove('hidden');
      authErrorText.innerText = `Sign in error: ${err.message}`;
    }
  } finally {
    btnSubmitAuth.disabled = false;
    btnSubmitAuth.innerText = 'Sign in';
  }
});

btnSignOut.addEventListener('click', async () => {
  if (confirm('Sign out of Desktop Worker? Scheduled work on this PC will stop until you sign in again.')) {
    await apiFetchJson('/api/auth/logout', { method: 'POST' });
    setUserLoggedOut();
  }
});

// 3. Logging in Terminal
let allLogs = [];
function renderLog(item) {
  allLogs.push(item);
  const filter = logFilter.value;
  if (filter !== 'ALL' && item.level.toUpperCase() !== filter) return;

  const row = document.createElement('div');
  row.className = 'log-entry';
  const badgeClass = item.level.toLowerCase();

  row.innerHTML = `
    <span class="log-time">[${item.time}]</span>
    <span class="log-source">${item.source || 'Worker'}</span>
    <span class="log-badge ${badgeClass}">${item.level.toUpperCase()}</span>
    <span class="log-text">${escapeHtml(item.message)}</span>
  `;
  terminalConsole.appendChild(row);
  terminalConsole.scrollTop = terminalConsole.scrollHeight;
}

function refilterLogs() {
  terminalConsole.innerHTML = '';
  const filter = logFilter.value;
  for (const item of allLogs) {
    if (filter === 'ALL' || item.level.toUpperCase() === filter) {
      const row = document.createElement('div');
      row.className = 'log-entry';
      row.innerHTML = `
        <span class="log-time">[${item.time}]</span>
        <span class="log-source">${item.source || 'Worker'}</span>
        <span class="log-badge ${item.level.toLowerCase()}">${item.level.toUpperCase()}</span>
        <span class="log-text">${escapeHtml(item.message)}</span>
      `;
      terminalConsole.appendChild(row);
    }
  }
  terminalConsole.scrollTop = terminalConsole.scrollHeight;
}

logFilter.addEventListener('change', refilterLogs);
btnClearLogs.addEventListener('click', () => {
  allLogs = [];
  terminalConsole.innerHTML = '';
});
btnDownloadLogs.addEventListener('click', () => {
  const text = allLogs.map((l) => `[${l.time}] [${l.source}] [${l.level.toUpperCase()}] ${l.message}`).join('\n');
  const blob = new Blob([text], { type: 'text/plain' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `flipkart-scraper-logs-${new Date().toISOString().slice(0, 10)}.txt`;
  a.click();
});

function escapeHtml(str) {
  return String(str || '').replace(/[&<>"']/g, (m) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m]));
}

// 4. Connect to SSE Stream
function setupEventSource() {
  const evtSource = new EventSource('/api/events');
  window.FdwAgentUi?.bind(evtSource);

  evtSource.addEventListener('initial_state', (e) => {
    const data = JSON.parse(e.data);
    if (data.logs) {
      data.logs.forEach(renderLog);
    }
    if (data.user) {
      setUserLoggedIn(data.user);
    }
    updateWorkerStates(
      data.offerRunning,
      data.priceRunning,
      data.activeListingsRunning,
      data.amazonRunning,
      data.myntraRunning,
      data.reviewsRunning,
      data.recallRunning
    );
    if (data.staging) updateStagingDisplay(data.staging);
  });

  evtSource.addEventListener('auth_change', (e) => {
    const data = JSON.parse(e.data);
    if (data.authenticated && data.user) {
      setUserLoggedIn(data.user);
    } else {
      setUserLoggedOut();
    }
  });

  evtSource.addEventListener('log', (e) => {
    renderLog(JSON.parse(e.data));
  });

  evtSource.addEventListener('offer_progress', (e) => {
    const p = JSON.parse(e.data);
    offerProgressContainer.classList.remove('hidden');
    offerProgressBar.style.width = `${p.percent}%`;
    offerProgressPct.innerText = `${p.percent}%`;
    offerProgressTitle.innerText = `Scraping: ${p.currentOffer}`;
    offerProgressCounts.innerText = `Processed ${p.processed} of ${p.total}`;
    offerProgressSaved.innerText = `${p.listingsSaved} listings saved`;
    setOfferUiState(true);
  });

  evtSource.addEventListener('offer_complete', (e) => {
    setOfferUiState(false);
    refreshStats();
    refreshStaging();
  });

  evtSource.addEventListener('offer_error', (e) => {
    setOfferUiState(false);
  });

  evtSource.addEventListener('price_progress', (e) => {
    const p = JSON.parse(e.data);
    priceProgressContainer.classList.remove('hidden');
    priceProgressBar.style.width = `${p.percent}%`;
    priceProgressPct.innerText = `${p.percent}%`;
    priceProgressTitle.innerText = `Batch ${p.currentBatch}/${p.totalBatches} (${p.okCount} OK, ${p.failCount} Err)`;
    priceProgressCounts.innerText = `Processed ${p.processed} of ${p.total}`;
    priceProgressRate.innerText = `${p.ratePerMin} items/min`;
    setPriceUiState(true);
    refreshStaging();
  });

  evtSource.addEventListener('price_complete', (e) => {
    setPriceUiState(false);
    refreshStats();
    refreshStaging();
  });

  evtSource.addEventListener('price_error', (e) => {
    setPriceUiState(false);
  });

  evtSource.addEventListener('active_listings_complete', () => setActiveListingsUiState(false));
  evtSource.addEventListener('active_listings_error', () => setActiveListingsUiState(false));

  evtSource.addEventListener('amazon_complete', () => setAmazonUiState(false));
  evtSource.addEventListener('amazon_error', () => setAmazonUiState(false));

  evtSource.addEventListener('myntra_complete', () => setMyntraUiState(false));
  evtSource.addEventListener('myntra_error', () => setMyntraUiState(false));

  evtSource.addEventListener('reviews_complete', () => setReviewsUiState(false));
  evtSource.addEventListener('reviews_error', () => setReviewsUiState(false));

  evtSource.addEventListener('db_transport', () => {
    refreshStatus();
    refreshStats();
    refreshQueue();
  });

  evtSource.addEventListener('agent_state', () => {
    refreshStatus();
    refreshQueue();
  });

  evtSource.addEventListener('update_progress', (e) => {
    const p = JSON.parse(e.data);
    updateCheckStatus.innerText = `Downloading update automatically: ${p.percent}% (${(p.downloaded / (1024 * 1024)).toFixed(1)} MB / ${(p.totalBytes / (1024 * 1024)).toFixed(1)} MB)...`;
    updateCheckStatus.style.color = '#38bdf8';
  });

  evtSource.addEventListener('updater_state', (e) => {
    try {
      const { updater } = JSON.parse(e.data);
      if (!updater) return;
      appState.autoUpdater = updater;
      if (updater.state === 'checking') {
        updateCheckStatus.innerText = 'Checking for updates automatically…';
        updateCheckStatus.style.color = '#94a3b8';
      } else if (updater.state === 'downloaded' && updater.pendingVersion) {
        updateCheckStatus.innerText = `Update v${updater.pendingVersion} downloaded — will install & restart automatically when no scrape is running.`;
        updateCheckStatus.style.color = '#22c55e';
      } else if (updater.state === 'applying') {
        updateCheckStatus.innerText = 'Installing update and restarting the app…';
        updateCheckStatus.style.color = '#f59e0b';
      } else if (updater.state === 'failed' && updater.lastError) {
        updateCheckStatus.innerText = `Auto-update failed (will retry): ${updater.lastError}`;
        updateCheckStatus.style.color = '#ef4444';
      } else if (updater.state === 'disabled') {
        updateCheckStatus.innerText = 'Automatic updates disabled.';
        updateCheckStatus.style.color = '#94a3b8';
      }
    } catch (_) {}
  });

  evtSource.onerror = () => {
    // Close first: otherwise the browser's own reconnect and ours would stack duplicate streams.
    evtSource.close();
    console.warn('SSE connection lost, reconnecting in 3s...');
    setTimeout(setupEventSource, 3000);
  };
}

// 5. UI State Helpers
function setOfferUiState(isRunning) {
  appState.offerRunning = isRunning;
  if (isRunning) {
    btnStartOffers.classList.add('hidden');
    btnStopOffers.classList.remove('hidden');
    offerStatusPill.className = 'badge badge-running';
    offerStatusPill.innerText = 'Scraping';
  } else {
    btnStartOffers.classList.remove('hidden');
    btnStopOffers.classList.add('hidden');
    offerStatusPill.className = 'badge badge-idle';
    offerStatusPill.innerText = 'Ready';
  }
  updateOverallBadge();
}

function setPriceUiState(isRunning) {
  appState.priceRunning = isRunning;
  if (isRunning) {
    btnStartPrices.classList.add('hidden');
    btnStopPrices.classList.remove('hidden');
    priceStatusPill.className = 'badge badge-running';
    priceStatusPill.innerText = 'Scraping';
  } else {
    btnStartPrices.classList.remove('hidden');
    btnStopPrices.classList.add('hidden');
    priceStatusPill.className = 'badge badge-idle';
    priceStatusPill.innerText = 'Ready';
  }
  updateOverallBadge();
}

function setActiveListingsUiState(isRunning) {
  appState.activeListingsRunning = isRunning;
  if (!activeListingsStatusPill) return;
  if (isRunning) {
    btnStartActiveListings?.classList.add('hidden');
    btnStopActiveListings?.classList.remove('hidden');
    activeListingsStatusPill.className = 'badge badge-running';
    activeListingsStatusPill.innerText = 'Scraping';
  } else {
    btnStartActiveListings?.classList.remove('hidden');
    btnStopActiveListings?.classList.add('hidden');
    activeListingsStatusPill.className = 'badge badge-idle';
    activeListingsStatusPill.innerText = 'Ready';
  }
  updateOverallBadge();
}

function setAmazonUiState(isRunning) {
  appState.amazonRunning = isRunning;
  if (!amazonStatusPill) return;
  if (isRunning) {
    btnStartAmazon?.classList.add('hidden');
    btnStopAmazon?.classList.remove('hidden');
    amazonStatusPill.className = 'badge badge-running';
    amazonStatusPill.innerText = 'Scraping';
  } else {
    btnStartAmazon?.classList.remove('hidden');
    btnStopAmazon?.classList.add('hidden');
    amazonStatusPill.className = 'badge badge-idle';
    amazonStatusPill.innerText = 'Ready';
  }
  updateOverallBadge();
}

function setMyntraUiState(isRunning) {
  appState.myntraRunning = isRunning;
  if (!myntraStatusPill) return;
  if (isRunning) {
    btnStartMyntra?.classList.add('hidden');
    btnStopMyntra?.classList.remove('hidden');
    myntraStatusPill.className = 'badge badge-running';
    myntraStatusPill.innerText = 'Scraping';
  } else {
    btnStartMyntra?.classList.remove('hidden');
    btnStopMyntra?.classList.add('hidden');
    myntraStatusPill.className = 'badge badge-idle';
    myntraStatusPill.innerText = 'Ready';
  }
  updateOverallBadge();
}

function setReviewsUiState(isRunning) {
  appState.reviewsRunning = isRunning;
  if (!reviewsStatusPill) return;
  if (isRunning) {
    btnStartReviews?.classList.add('hidden');
    btnStopReviews?.classList.remove('hidden');
    reviewsStatusPill.className = 'badge badge-running';
    reviewsStatusPill.innerText = 'Scraping';
  } else {
    btnStartReviews?.classList.remove('hidden');
    btnStopReviews?.classList.add('hidden');
    reviewsStatusPill.className = 'badge badge-idle';
    reviewsStatusPill.innerText = 'Ready';
  }
  updateOverallBadge();
}

function setRecallUiState(isRunning) {
  appState.recallRunning = isRunning;
  if (!recallStatusPill) return;
  if (isRunning) {
    btnStartRecall?.classList.add('hidden');
    btnStopRecall?.classList.remove('hidden');
    recallStatusPill.className = 'badge badge-running';
    recallStatusPill.innerText = 'Scraping';
  } else {
    btnStartRecall?.classList.remove('hidden');
    btnStopRecall?.classList.add('hidden');
    recallStatusPill.className = 'badge badge-idle';
    recallStatusPill.innerText = 'Ready';
  }
  updateOverallBadge();
}

function updateWorkerStates(offerRunning, priceRunning, activeListingsRunning, amazonRunning, myntraRunning, reviewsRunning, recallRunning) {
  setOfferUiState(Boolean(offerRunning));
  setPriceUiState(Boolean(priceRunning));
  setActiveListingsUiState(Boolean(activeListingsRunning));
  setAmazonUiState(Boolean(amazonRunning));
  setMyntraUiState(Boolean(myntraRunning));
  setReviewsUiState(Boolean(reviewsRunning));
  setRecallUiState(Boolean(recallRunning));
}

function updateOverallBadge() {
  const activeWorkers = [];
  if (appState.offerRunning) activeWorkers.push('Offers');
  if (appState.priceRunning) activeWorkers.push('Prices');
  if (appState.activeListingsRunning) activeWorkers.push('Active Listings');
  if (appState.amazonRunning) activeWorkers.push('Amazon');
  if (appState.myntraRunning) activeWorkers.push('Myntra');
  if (appState.reviewsRunning) activeWorkers.push('Reviews');
  if (appState.recallRunning) activeWorkers.push('FBF Recall');

  if (activeWorkers.length > 0) {
    workerStateBadge.className = 'status-pill status-running';
    workerStateBadge.innerHTML = `<span class="dot"></span><span class="text">Scraping: ${escapeHtml(activeWorkers.join(', '))}</span>`;
  } else {
    workerStateBadge.className = 'status-pill status-idle';
    workerStateBadge.innerHTML = '<span class="dot"></span><span class="text">Idle</span>';
  }
}

function updateStagingDisplay(s) {
  if (!s) return;
  if (sysStagingCount) {
    sysStagingCount.innerText = s.totalPending > 0 ? `${s.totalPending} pending` : '0 files';
  }
  if (cfgStagingStatus) {
    cfgStagingStatus.value = s.totalPending > 0
      ? `${s.totalPending} file(s) waiting to be pushed (${s.pendingOffers} offers, ${s.pendingPriceBatches} prices)`
      : '0 files (Queue clean - all pushed to PostgreSQL)';
  }
}

async function refreshStaging() {
  try {
    const res = await fetch('/api/staging/status');
    const s = await res.json();
    updateStagingDisplay(s);
  } catch (_) {}
}

// 6. Fetch Status & Stats
async function refreshStatus() {
  try {
    const res = await fetch('/api/status');
    const data = await res.json();

    // User auth
    if (data.user) {
      setUserLoggedIn(data.user);
    }

    // Staging stats
    if (data.staging) {
      updateStagingDisplay(data.staging);
    }

    // App Version
    if (data.version) {
      appVersionLabel.innerText = `v${data.version}`;
      cfgCurrentVersion.value = `v${data.version}`;
    }

    // Database connection badge (offline tooltip carries the reason and the fix hint)
    if (data.db?.ok) {
      const isRelay = data.db.mode === 'https-relay' || data.db.transport === 'https-relay';
      const latText = data.db.latencyMs != null ? `${data.db.latencyMs}ms` : 'OK';
      dbBadge.className = 'status-pill status-connected';
      dbBadge.innerHTML = `<span class="dot"></span><span class="text">DB Connected (${latText}${isRelay ? ' · Relay' : ''})</span>`;
      dbBadge.title = isRelay
        ? `Connected via Admin HTTPS DB Relay · Database: ${data.db.database || '--'}`
        : `Database: ${data.db.database || '--'} (${data.db.target || 'direct'})`;
      sysDbLatency.innerText = isRelay ? `${latText} (HTTPS Relay)` : `${data.db.latencyMs} ms`;
      sysDbLatency.title = dbBadge.title;
      appState.dbConnected = true;
    } else {
      const reason = [data.db?.target ? `[${data.db.target}]` : '', data.db?.error, data.db?.hint].filter(Boolean).join(' ');
      dbBadge.className = 'status-pill status-error';
      dbBadge.innerHTML = `<span class="dot"></span><span class="text">DB Offline</span>`;
      dbBadge.title = reason || 'Database unavailable';
      sysDbLatency.innerText = 'Offline';
      sysDbLatency.title = dbBadge.title;
      appState.dbConnected = false;
    }

    // System resources & listener/browser indicators
    if (data.system) {
      sysAppRam.innerText = `${data.system.procMemMb} MB`;
      sysFreeRam.innerText = `${data.system.memFreeMb} MB`;
    }
    if (sysQueueListener && typeof data.queueListenerConnected === 'boolean') {
      sysQueueListener.innerText = data.queueListenerConnected ? 'LISTEN active' : 'Polling (15s)';
    }
    if (sysBrowserStatus && typeof data.browserDetected === 'boolean') {
      sysBrowserStatus.innerText = data.browserDetected ? 'Ready' : 'Not found';
      sysBrowserStatus.title = data.browserPath || 'Install Google Chrome or Microsoft Edge';
    }

    // Scheduler Countdown
    if (data.scheduler) {
      schedNextOffer.innerText = data.scheduler.nextOfferIn || data.scheduler.tasks?.offers?.nextIn || '--';
      schedNextPrice.innerText = data.scheduler.nextPriceIn || data.scheduler.tasks?.prices?.nextIn || '--';
      if (document.activeElement !== schedOfferTime) schedOfferTime.value = data.scheduler.offerTime || '09:00';
      if (document.activeElement !== schedPriceTime) schedPriceTime.value = data.scheduler.priceTime || '11:00';
      if (document.activeElement !== schedMasterEnable) schedMasterEnable.checked = Boolean(data.scheduler.enabled);
      renderSchedulerTasks(data.scheduler);
      if (recallOtpJob && data.scheduler.tasks && data.scheduler.tasks.recall) {
        const rt = data.scheduler.tasks.recall;
        if (rt.lastResult && /failed/i.test(rt.lastResult) && recallOtpFeedback) {
          recallOtpFeedback.innerText = `Last recall run: ${rt.lastResult}`;
        }
      }
    }

    // Recall OTP job indicator
    try {
      const recallRes = await fetch('/api/recalls/status');
      const recallState = await recallRes.json();
      if (recallOtpJob) {
        recallOtpJob.innerText = recallState.isRunning
          ? `Job #${recallState.currentJobId} running - enter OTP below`
          : 'none';
      }
    } catch (_) {}

    if (recallOtpJob && typeof data.recallRunning === 'boolean') {
      setRecallUiState(data.recallRunning);
    }
    updateWorkerStates(
      data.offerRunning,
      data.priceRunning,
      data.activeListingsRunning,
      data.amazonRunning,
      data.myntraRunning,
      data.reviewsRunning,
      data.recallRunning
    );
  } catch (err) {
    dbBadge.className = 'status-pill status-error';
    dbBadge.innerHTML = `<span class="dot"></span><span class="text">Worker Offline</span>`;
  }
}

async function refreshStats() {
  try {
    const res = await fetch('/api/stats');
    const s = await res.json();
    statOffersCount.innerText = s.totalOffers?.toLocaleString() || '0';
    statListingsCount.innerText = s.totalOfferListings?.toLocaleString() || '0';
    statUniqueCount.innerText = s.totalUniqueListings?.toLocaleString() || '0';
    statPricesCount.innerText = s.todayPrices?.toLocaleString() || '0';
  } catch (_) {}
}

// 7. Button Event Listeners
btnStartOffers.addEventListener('click', async () => {
  const skipToday = chkSkipTodayOffer.checked;
  const maxOffers = Number(document.getElementById('cfg-offer-cap')?.value || 0);
  const pauseMs = Number(document.getElementById('cfg-offer-pause')?.value || 2500);
  const { status, data } = await apiFetchJson('/api/offers/start', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ skipToday, maxOffers, pauseMs })
  });
  if (data.success) {
    setOfferUiState(true);
  } else {
    alert(data.error || 'Could not start offer scraper.');
    if (status === 401) checkAuth();
  }
});

btnStopOffers.addEventListener('click', async () => {
  await apiFetchJson('/api/offers/stop', { method: 'POST' });
  setOfferUiState(false);
});

document.getElementById('btn-tab-start-offers')?.addEventListener('click', () => {
  btnStartOffers.click();
});

const cfgPriceForceAll = document.getElementById('cfg-price-force-all');
chkForceAllPrices?.addEventListener('change', () => {
  if (cfgPriceForceAll) cfgPriceForceAll.checked = chkForceAllPrices.checked;
});
cfgPriceForceAll?.addEventListener('change', () => {
  if (chkForceAllPrices) chkForceAllPrices.checked = cfgPriceForceAll.checked;
});

btnStartPrices.addEventListener('click', async () => {
  const forceAll = Boolean(chkForceAllPrices?.checked || cfgPriceForceAll?.checked);
  const limit = Number(document.getElementById('cfg-price-limit')?.value || 0);
  const workers = Number(document.getElementById('cfg-price-workers')?.value || 3);
  const batchSize = Number(document.getElementById('cfg-price-batch-size')?.value || 60);

  const { status, data } = await apiFetchJson('/api/prices/start', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ forceAll, limit, workers, batchSize })
  });
  if (data.success) {
    setPriceUiState(true);
  } else {
    alert(data.error || 'Could not start price scraper.');
    if (status === 401) checkAuth();
  }
});

btnStopPrices.addEventListener('click', async () => {
  await apiFetchJson('/api/prices/stop', { method: 'POST' });
  setPriceUiState(false);
});

document.getElementById('btn-tab-start-prices')?.addEventListener('click', () => {
  btnStartPrices.click();
});

btnRunFullPipeline.addEventListener('click', async () => {
  if (confirm('Start Full Pipeline? This will scrape Flipkart Opted-In Offers, sync the catalog, and scrape customer selling prices.')) {
    const { status, data } = await apiFetchJson('/api/pipeline/start', { method: 'POST' });
    if (!data.success) {
      alert(data.error || 'Could not start pipeline.');
      if (status === 401) checkAuth();
    }
  }
});

// Active Listings Controls
btnStartActiveListings?.addEventListener('click', async () => {
  const { status, data } = await apiFetchJson('/api/active-listings/start', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({})
  });
  if (data.success) {
    setActiveListingsUiState(true);
  } else {
    alert(data.error || 'Could not start active listings scraper.');
    if (status === 401) checkAuth();
  }
});

btnStopActiveListings?.addEventListener('click', async () => {
  await apiFetchJson('/api/active-listings/stop', { method: 'POST' });
  setActiveListingsUiState(false);
});

// Server Queue Monitor, Config Load & Save
let latestQueueJobs = [];
let activeOtpTarget = null;
let lastRenderedQueueHtml = null;

function formatRelativeTime(iso) {
  if (!iso) return '--';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '--';
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function queueBadgeClass(status) {
  if (status === 'success' || status === 'completed') return 'badge-success';
  if (status === 'partial') return 'badge-warn';
  if (status === 'failed' || status === 'cancelled') return 'badge-error';
  if (status === 'awaiting_otp') return 'badge-warn';
  if (status === 'running') return 'badge-running';
  return 'badge-idle';
}

function renderQueueTable(jobs, summary) {
  if (queueSummaryText && summary) {
    const modeLabel = summary.listenerConnected ? 'LISTEN active' : '15s fallback poll';
    queueSummaryText.innerText = `${summary.running || 0} running · ${summary.queued || 0} queued · ${summary.completedToday || 0} done today (${modeLabel})`;
  }

  const waitingJob = (jobs || []).find((j) => j.status === 'awaiting_otp');
  activeOtpTarget = waitingJob || null;
  if (queueOtpBanner) {
    if (waitingJob) {
      queueOtpBanner.classList.remove('hidden');
      if (queueOtpJobLabel) {
        queueOtpJobLabel.innerText = `${waitingJob.label} #${waitingJob.id} is waiting for a Seller Hub OTP code.`;
      }
    } else {
      queueOtpBanner.classList.add('hidden');
    }
  }

  if (!queueTableBody) return;
  const filter = queueFilterSelect?.value || 'all';
  const filtered = (jobs || []).filter((j) => {
    if (filter === 'active') return ['queued', 'pending', 'running', 'awaiting_otp'].includes(j.status);
    if (filter === 'finished') return ['success', 'completed', 'partial', 'failed', 'cancelled'].includes(j.status);
    return true;
  });

  if (!filtered.length) {
    const emptyHtml = `<tr><td colspan="7" class="queue-empty">No ${filter === 'all' ? '' : `${escapeHtml(filter)} `}jobs in shared queue.</td></tr>`;
    if (emptyHtml !== lastRenderedQueueHtml) {
      lastRenderedQueueHtml = emptyHtml;
      queueTableBody.innerHTML = emptyHtml;
    }
    return;
  }

  const nextHtml = filtered.map((j) => {
    const isActive = ['queued', 'pending', 'running', 'awaiting_otp'].includes(j.status);
    const pct = j.total > 0 ? Math.min(100, Math.round((j.processed / j.total) * 100)) : 0;
    const progressText = j.total > 0 ? `${j.processed}/${j.total} (${pct}%)` : (j.processed > 0 ? `${j.processed}` : '--');
    const execLabel = j.thisDevice ? 'This PC' : (j.claimedByDevice ? `${String(j.claimedByDevice).slice(0, 8)}...` : 'Unclaimed');
    const timeText = formatRelativeTime(j.finishedAt || j.startedAt || j.claimedAt);
    const errHtml = j.errorMessage ? `<div class="queue-err-line">${escapeHtml(j.errorMessage)}</div>` : '';
    const actionHtml = isActive
      ? `<button type="button" class="btn btn-danger btn-sm" data-cancel-key="${escapeHtml(j.key)}" data-cancel-id="${j.id}">Cancel</button>`
      : `<span class="hint">${j.status === 'success' || j.status === 'completed' ? 'Done' : escapeHtml(j.status)}</span>`;
    return `
      <tr>
        <td>
          <span class="queue-job-title">${escapeHtml(j.label)}</span>
          <span class="queue-job-id">#${j.id}</span>
          ${errHtml}
        </td>
        <td>${escapeHtml(j.triggeredBy || 'manual')}</td>
        <td><span class="badge ${queueBadgeClass(j.status)}">${escapeHtml(j.status)}</span></td>
        <td>${escapeHtml(progressText)}</td>
        <td>${escapeHtml(execLabel)}</td>
        <td>${escapeHtml(timeText)}</td>
        <td class="text-right">${actionHtml}</td>
      </tr>
    `;
  }).join('');
  if (nextHtml !== lastRenderedQueueHtml) {
    lastRenderedQueueHtml = nextHtml;
    queueTableBody.innerHTML = nextHtml;
  }
}

async function refreshQueue() {
  try {
    const res = await fetch('/api/queue/jobs');
    if (!res.ok) return;
    const data = await res.json();
    latestQueueJobs = Array.isArray(data.jobs) ? data.jobs : [];
    renderQueueTable(latestQueueJobs, data.summary || null);
  } catch (_) {}
}

queueFilterSelect?.addEventListener('change', () => renderQueueTable(latestQueueJobs, null));

queueTableBody?.addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-cancel-key]');
  if (!btn) return;
  const key = btn.getAttribute('data-cancel-key');
  const id = btn.getAttribute('data-cancel-id');
  btn.disabled = true;
  btn.innerText = 'Cancelling...';
  try {
    const res = await fetch(`/api/queue/jobs/${encodeURIComponent(key)}/${encodeURIComponent(id)}/cancel`, { method: 'POST' });
    if (res.status === 401) {
      checkAuth();
      return;
    }
    await refreshQueue();
    await refreshStatus();
  } catch (err) {
    alert(`Could not cancel job: ${err.message}`);
  }
});

btnPollQueue?.addEventListener('click', async () => {
  btnPollQueue.disabled = true;
  const orig = btnPollQueue.innerText;
  btnPollQueue.innerText = 'Checking...';
  try {
    const res = await fetch('/api/queue/poll', { method: 'POST' });
    if (res.status === 401) {
      checkAuth();
      return;
    }
    const data = await res.json().catch(() => ({}));
    if (Array.isArray(data.jobs)) {
      latestQueueJobs = data.jobs;
      renderQueueTable(latestQueueJobs, data.summary || null);
    }
  } finally {
    btnPollQueue.disabled = false;
    btnPollQueue.innerText = orig;
  }
});

btnSubmitQueueOtp?.addEventListener('click', async () => {
  if (!activeOtpTarget) return;
  const code = (inputQueueOtp?.value || '').trim();
  if (!code) {
    alert('Enter the OTP code first.');
    return;
  }
  const endpoint = activeOtpTarget.key === 'activeListings' ? '/api/active-listings/otp' : '/api/recalls/otp';
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jobId: activeOtpTarget.id, code }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    alert(data.error || 'Could not submit OTP');
    return;
  }
  if (inputQueueOtp) inputQueueOtp.value = '';
  refreshQueue();
});

async function loadConfig() {
  try {
    const [cfgRes, agentRes] = await Promise.all([
      fetch('/api/config'),
      fetch('/api/agent/status'),
    ]);
    const cfg = cfgRes.ok ? await cfgRes.json() : {};
    const agent = agentRes.ok ? (await agentRes.json()).agent || {} : {};
    if (cfgServerUrl && !cfgServerUrl.matches(':focus')) {
      cfgServerUrl.value = cfg.serverUrl || agent.serverUrl || '';
    }
    if (cfgDbUrl && !cfgDbUrl.matches(':focus') && cfg.databaseUrl) {
      cfgDbUrl.value = cfg.databaseUrl;
    }
    if (cfgGithubRepo && !cfgGithubRepo.matches(':focus') && cfg.githubRepo) {
      cfgGithubRepo.value = cfg.githubRepo;
    }
    const pw = document.getElementById('cfg-price-workers');
    const pb = document.getElementById('cfg-price-batch-size');
    if (pw && cfg.priceWorkers) pw.value = String(cfg.priceWorkers);
    if (pb && cfg.priceBatchSize) pb.value = String(cfg.priceBatchSize);
  } catch (_) {}
}

btnSaveAllSettings?.addEventListener('click', async () => {
  const payload = {
    priceWorkers: Number(document.getElementById('cfg-price-workers')?.value || 3),
    priceBatchSize: Number(document.getElementById('cfg-price-batch-size')?.value || 60),
    githubRepo: (cfgGithubRepo?.value || '').trim() || undefined,
  };
  const srvVal = (cfgServerUrl?.value || '').trim();
  if (srvVal) payload.serverUrl = srvVal;
  const dbVal = (cfgDbUrl?.value || '').trim();
  if (cfgDbUrl) payload.databaseUrl = dbVal;

  if (saveConfigFeedback) {
    saveConfigFeedback.innerText = 'Saving settings...';
    saveConfigFeedback.className = 'test-feedback';
  }
  btnSaveAllSettings.disabled = true;
  try {
    const res = await fetch('/api/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await res.json().catch(() => ({}));
    if (res.status === 401) {
      checkAuth();
      return;
    }
    if (!res.ok) {
      if (saveConfigFeedback) {
        saveConfigFeedback.innerText = data.error || 'Failed to save configuration.';
        saveConfigFeedback.className = 'test-feedback error';
      }
      return;
    }
    if (saveConfigFeedback) {
      saveConfigFeedback.innerText = 'Configuration saved.';
      saveConfigFeedback.className = 'test-feedback success';
    }
    window.FdwAgentUi?.refreshAgent();
    refreshStatus();
    refreshQueue();
  } catch (err) {
    if (saveConfigFeedback) {
      saveConfigFeedback.innerText = `Save failed: ${err.message}`;
      saveConfigFeedback.className = 'test-feedback error';
    }
  } finally {
    btnSaveAllSettings.disabled = false;
  }
});

// Amazon Scraper Controls
btnStartAmazon?.addEventListener('click', async () => {
  const rawText = document.getElementById('input-amazon-asins')?.value || '';
  const mode = document.getElementById('select-amazon-mode')?.value || 'browser';
  const workers = Number(document.getElementById('input-amazon-workers')?.value || 2);
  const { status, data } = await apiFetchJson('/api/amazon/start', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ rawText, mode, workers })
  });
  if (data.success) {
    setAmazonUiState(true);
    refreshQueue();
  } else {
    alert(data.error || 'Could not start Amazon scraper.');
    if (status === 401) checkAuth();
  }
});

btnStopAmazon?.addEventListener('click', async () => {
  await apiFetchJson('/api/amazon/stop', { method: 'POST' });
  setAmazonUiState(false);
  refreshQueue();
});

// Myntra Scraper Controls
btnStartMyntra?.addEventListener('click', async () => {
  const startUrl = (document.getElementById('input-myntra-url')?.value || '').trim() || undefined;
  const maxPages = Number(document.getElementById('input-myntra-pages')?.value || 5);
  const { status, data } = await apiFetchJson('/api/myntra/start', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ startUrl, maxPages, maxProducts: 200 })
  });
  if (data.success) {
    setMyntraUiState(true);
    refreshQueue();
  } else {
    alert(data.error || 'Could not start Myntra scraper.');
    if (status === 401) checkAuth();
  }
});

btnStopMyntra?.addEventListener('click', async () => {
  await apiFetchJson('/api/myntra/stop', { method: 'POST' });
  setMyntraUiState(false);
  refreshQueue();
});

// Reviews Scraper Controls
btnStartReviews?.addEventListener('click', async () => {
  const marketplace = document.getElementById('select-reviews-mp')?.value || 'flipkart';
  const lookbackDays = Number(document.getElementById('input-reviews-days')?.value || 20);
  const rawIds = document.getElementById('input-reviews-ids')?.value || '';
  const identifiers = rawIds.split(/[\s,;]+/).map((s) => s.trim()).filter(Boolean);
  const { status, data } = await apiFetchJson('/api/reviews/start', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ marketplace, identifiers, lookbackDays, maxPages: 5 })
  });
  if (data.success) {
    setReviewsUiState(true);
    refreshQueue();
  } else {
    alert(data.error || 'Could not start reviews scraper.');
    if (status === 401) checkAuth();
  }
});

btnStopReviews?.addEventListener('click', async () => {
  await apiFetchJson('/api/reviews/stop', { method: 'POST' });
  setReviewsUiState(false);
  refreshQueue();
});

// FBF Recall Start / Stop (Scheduler tab)
btnStartRecall?.addEventListener('click', async () => {
  const { status, data } = await apiFetchJson('/api/recalls/start', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ force: false })
  });
  if (data.success) {
    setRecallUiState(true);
    refreshStatus();
  } else {
    alert(data.error || 'Could not start recall scraper.');
    if (status === 401) checkAuth();
  }
});

btnStopRecall?.addEventListener('click', async () => {
  await apiFetchJson('/api/recalls/stop', { method: 'POST' });
  setRecallUiState(false);
  refreshStatus();
});

btnSaveScheduler.addEventListener('click', async () => {
  const tasks = {};
  for (const name of SCHED_TASKS) {
    const enableEl = document.getElementById(`sched-enable-${name}`);
    const timeEl = document.getElementById(`sched-time-${name}`);
    const cronEl = document.getElementById(`sched-cron-${name}`);
    if (!enableEl || !timeEl) continue;
    const cron = cronEl ? cronEl.value.trim() : '';
    if (cron && window.FdwAgentUi && !window.FdwAgentUi.cronLooksValid(cron)) {
      alert(`The cron expression for ${name} is not valid. Use 5 fields: minute hour day-of-month month weekday (for example 0 9,15 * * *).`);
      cronEl.focus();
      return;
    }
    tasks[name] = { enabled: enableEl.checked, time: timeEl.value || undefined, cron: cron || null };
  }
  const payload = {
    enabled: schedMasterEnable.checked,
    offerTime: schedOfferTime.value,
    priceTime: schedPriceTime.value,
    tasks
  };
  try {
    const res = await fetch('/api/scheduler', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await res.json().catch(() => ({}));
    if (data.success) {
      alert('Scheduler settings saved successfully!');
      refreshStatus();
    } else if (res.status === 401) {
      checkAuth();
    } else {
      alert(`Could not save the schedule: ${data.error || 'unknown error'}`);
    }
  } catch (err) {
    alert(`Could not save the schedule: ${err.message}`);
  }
});

document.querySelectorAll('[data-run-task]').forEach((btn) => {
  btn.addEventListener('click', async () => {
    const task = btn.getAttribute('data-run-task');
    btn.disabled = true;
    try {
      const res = await fetch('/api/scheduler/run', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ task })
      });
      const data = await res.json();
      if (data.success) {
        alert(`${task} run started.`);
        refreshStatus();
      } else {
        alert(`Could not start ${task}: ${data.error || 'unknown error'}`);
      }
    } catch (err) {
      alert(`Could not start ${task}: ${err.message}`);
    } finally {
      btn.disabled = false;
    }
  });
});

btnSubmitRecallOtp?.addEventListener('click', async () => {
  const code = (recallOtpCode?.value || '').trim();
  if (!code) {
    if (recallOtpFeedback) recallOtpFeedback.innerText = 'Enter the OTP code first.';
    return;
  }
  let jobId = null;
  try {
    const recallRes = await fetch('/api/recalls/status');
    const recallState = await recallRes.json();
    jobId = recallState.currentJobId;
  } catch (_) {}
  if (!jobId) {
    if (recallOtpFeedback) recallOtpFeedback.innerText = 'No active recall job is waiting for OTP.';
    return;
  }
  try {
    const res = await fetch('/api/recalls/otp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jobId, code })
    });
    const data = await res.json();
    if (data.success) {
      if (recallOtpFeedback) recallOtpFeedback.innerText = `OTP submitted for job #${jobId}.`;
      if (recallOtpCode) recallOtpCode.value = '';
    } else {
      if (recallOtpFeedback) recallOtpFeedback.innerText = `Failed: ${data.error || 'unknown error'}`;
    }
  } catch (err) {
    if (recallOtpFeedback) recallOtpFeedback.innerText = `Failed: ${err.message}`;
  }
});

btnFlushStaging.addEventListener('click', async () => {
  stagingFeedback.innerText = 'Pushing pending files to PostgreSQL...';
  stagingFeedback.style.color = '#38bdf8';
  try {
    const res = await fetch('/api/staging/flush', { method: 'POST' });
    const data = await res.json();
    stagingFeedback.innerText = `✓ Flushed ${data.flushed || 0} batch(es) to DB and cleaned disk!`;
    stagingFeedback.style.color = '#22c55e';
    refreshStaging();
  } catch (err) {
    stagingFeedback.innerText = `✗ Failed: ${err.message}`;
    stagingFeedback.style.color = '#ef4444';
  }
});

btnTestDb.addEventListener('click', async () => {
  btnTestDb.disabled = true;
  testDbFeedback.innerText = 'Testing connection...';
  testDbFeedback.style.color = '#38bdf8';
  const url = (cfgDbUrl?.value || '').trim();
  try {
    const { data } = await apiFetchJson('/api/db/test', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ databaseUrl: url })
    });
    if (data.ok) {
      testDbFeedback.innerText = `✓ Connected to "${data.database}" in ${data.latencyMs}ms!`;
      testDbFeedback.style.color = '#22c55e';
    } else {
      testDbFeedback.innerText = `✗ Failed: ${data.error || 'Connection error'}`;
      testDbFeedback.style.color = '#ef4444';
    }
  } finally {
    btnTestDb.disabled = false;
  }
});

// 8. GitHub Releases Auto-Updater Client
async function checkForGitHubUpdates() {
  updateCheckStatus.innerText = 'Checking GitHub Releases API...';
  try {
    const res = await fetch('/api/updater/check');
    const data = await res.json();

    if (data.hasUpdate) {
      appState.updateInfo = data;
      updateCheckStatus.innerText = `Update found: ${data.releaseName} (${data.releaseTag})`;
      updateCheckStatus.style.color = '#22c55e';

      updateBanner.classList.remove('hidden');
      updateVersionLabel.innerText = `${data.releaseName} is ready to download from GitHub Releases.`;

      modalReleaseName.innerText = data.releaseName;
      modalReleaseTag.innerText = data.releaseTag;
      modalReleaseDate.innerText = new Date(data.publishedAt).toLocaleDateString();
      modalReleaseSize.innerText = `${data.assetSizeMb || '--'} MB`;
      modalReleaseNotes.innerText = data.releaseNotes;
      updateDetailsCard.classList.remove('hidden');
    } else if (data.error) {
      updateCheckStatus.innerText = data.error;
      updateCheckStatus.style.color = '#f59e0b';
    } else {
      updateCheckStatus.innerText = `Desktop Worker is up to date (${data.currentVersion}).`;
      updateCheckStatus.style.color = '#94a3b8';
      updateBanner.classList.add('hidden');
      updateDetailsCard.classList.add('hidden');
    }
  } catch (err) {
    updateCheckStatus.innerText = `Check failed: ${err.message}`;
    updateCheckStatus.style.color = '#ef4444';
  }
}

btnManualCheckUpdate.addEventListener('click', checkForGitHubUpdates);
document.getElementById('btn-quick-check-update').addEventListener('click', checkForGitHubUpdates);
btnViewUpdate.addEventListener('click', () => {
  document.querySelector('[data-tab="tab-settings"]')?.click();
  updateDetailsCard.scrollIntoView({ behavior: 'smooth' });
});

btnApplyUpdate.addEventListener('click', startDownloadUpdate);
btnStartDownloadUpdate.addEventListener('click', startDownloadUpdate);

async function startDownloadUpdate() {
  if (!appState.updateInfo?.downloadUrl) {
    // Nothing to download manually — an update may already be downloaded by
    // the automatic updater and waiting to install.
    try {
      const res = await fetch('/api/updater/apply-pending', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      const data = await res.json();
      alert(data.applied ? 'Installing downloaded update; the app will restart.' : (data.message || 'No downloaded update is waiting.'));
    } catch (err) {
      alert(`Update failed: ${err.message}`);
    }
    return;
  }
  if (!confirm(`Download and install update ${appState.updateInfo.releaseTag}? The desktop app will automatically restart after updating.`)) return;

  btnApplyUpdate.disabled = true;
  btnStartDownloadUpdate.disabled = true;
  btnStartDownloadUpdate.innerText = 'Downloading Update...';

  try {
    const res = await fetch('/api/updater/apply', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        downloadUrl: appState.updateInfo.downloadUrl,
        checksumUrl: appState.updateInfo.checksumUrl || null,
        assetName: appState.updateInfo.assetName || null,
        expectedSha256: appState.updateInfo.assetDigest || appState.updateInfo.expectedSha256 || null,
      })
    });
    const data = await res.json();
    if (data.success) {
      alert('Update downloaded! The application will now restart.');
    } else {
      alert(`Update error: ${data.error}`);
    }
  } catch (err) {
    alert(`Update failed: ${err.message}`);
  } finally {
    btnStartDownloadUpdate.disabled = false;
    btnStartDownloadUpdate.innerText = '⚡ Download & Restart Application';
  }
}

// Init
window.refreshStatus = refreshStatus;
window.refreshStats = refreshStats;
window.refreshQueue = refreshQueue;
checkAuth();
setupEventSource();
refreshStatus();
refreshStats();
refreshStaging();
refreshQueue();
loadConfig();
setInterval(refreshStatus, 8000);
setInterval(refreshStats, 15000);
setInterval(refreshStaging, 20000);
setInterval(refreshQueue, 6000);

// Auto-check GitHub updates after 4 seconds
setTimeout(checkForGitHubUpdates, 4000);
