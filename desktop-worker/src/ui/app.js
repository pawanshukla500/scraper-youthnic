'use strict';

// State
let appState = {
  currentTab: 'tab-dashboard',
  offerRunning: false,
  priceRunning: false,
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

// Pipeline Button
const btnRunFullPipeline = document.getElementById('btn-run-full-pipeline');

// Terminal Elements
const terminalConsole = document.getElementById('terminal-console');
const logFilter = document.getElementById('log-filter');
const btnClearLogs = document.getElementById('btn-clear-logs');
const btnDownloadLogs = document.getElementById('btn-download-logs');

// Session Elements
const sellerSessionEmail = document.getElementById('seller-session-email');
const sellerSessionBadge = document.getElementById('seller-session-badge');
const sellerSessionTime = document.getElementById('seller-session-time');
const btnOpenLoginWindow = document.getElementById('btn-open-login-window');

// Scheduler Elements
const schedMasterEnable = document.getElementById('sched-master-enable');
const schedOfferTime = document.getElementById('sched-offer-time');
const schedPriceTime = document.getElementById('sched-price-time');
const schedNextOffer = document.getElementById('sched-next-offer');
const schedNextPrice = document.getElementById('sched-next-price');
const btnSaveScheduler = document.getElementById('btn-save-scheduler');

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
    appState.currentTab = targetTab;
  });
});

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
}

function setUserLoggedOut() {
  appState.user = null;
  authModal.classList.remove('hidden');
  userProfilePill.classList.add('hidden');
}

authForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const email = inputAuthEmail.value.trim();
  const password = inputAuthPassword.value;

  btnSubmitAuth.disabled = true;
  btnSubmitAuth.innerText = 'Authenticating...';
  authErrorAlert.classList.add('hidden');

  try {
    const res = await fetch('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password })
    });
    const data = await res.json();
    if (data.success && data.user) {
      setUserLoggedIn(data.user);
      inputAuthPassword.value = '';
      refreshStatus();
      refreshStats();
    } else {
      authErrorAlert.classList.remove('hidden');
      authErrorText.innerText = data.error || 'Invalid email or password.';
    }
  } catch (err) {
    authErrorAlert.classList.remove('hidden');
    authErrorText.innerText = `Sign in error: ${err.message}`;
  } finally {
    btnSubmitAuth.disabled = false;
    btnSubmitAuth.innerText = '🔐 Sign In & Save Token';
  }
});

btnSignOut.addEventListener('click', async () => {
  if (confirm('Sign out of Desktop Worker? You will need your dashboard credentials to log back in.')) {
    await fetch('/api/auth/logout', { method: 'POST' });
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

  evtSource.addEventListener('initial_state', (e) => {
    const data = JSON.parse(e.data);
    if (data.logs) {
      data.logs.forEach(renderLog);
    }
    if (data.user) {
      setUserLoggedIn(data.user);
    }
    updateWorkerStates(data.offerRunning, data.priceRunning);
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

  evtSource.addEventListener('update_progress', (e) => {
    const p = JSON.parse(e.data);
    updateCheckStatus.innerText = `Downloading update: ${p.percent}% (${(p.downloaded / (1024 * 1024)).toFixed(1)} MB / ${(p.totalBytes / (1024 * 1024)).toFixed(1)} MB)...`;
  });

  evtSource.onerror = () => {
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

function updateWorkerStates(offerRunning, priceRunning) {
  setOfferUiState(offerRunning);
  setPriceUiState(priceRunning);
}

function updateOverallBadge() {
  if (appState.offerRunning && appState.priceRunning) {
    workerStateBadge.className = 'status-pill status-running';
    workerStateBadge.innerHTML = '<span class="dot"></span><span class="text">Offers &amp; Prices Running</span>';
  } else if (appState.offerRunning) {
    workerStateBadge.className = 'status-pill status-running';
    workerStateBadge.innerHTML = '<span class="dot"></span><span class="text">Scraping Offers</span>';
  } else if (appState.priceRunning) {
    workerStateBadge.className = 'status-pill status-running';
    workerStateBadge.innerHTML = '<span class="dot"></span><span class="text">Scraping Prices</span>';
  } else {
    workerStateBadge.className = 'status-pill status-idle';
    workerStateBadge.innerHTML = '<span class="dot"></span><span class="text">Idle</span>';
  }
}

function updateStagingDisplay(s) {
  if (!s) return;
  if (sysStagingCount) {
    sysStagingCount.innerText = s.totalPending > 0 ? `${s.totalPending} pending` : '0 files (clean)';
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

    // Database connection badge
    if (data.db?.ok) {
      dbBadge.className = 'status-pill status-connected';
      dbBadge.innerHTML = `<span class="dot"></span><span class="text">VPS DB Connected (${data.db.latencyMs}ms)</span>`;
      sysDbLatency.innerText = `${data.db.latencyMs} ms`;
      appState.dbConnected = true;
    } else {
      dbBadge.className = 'status-pill status-error';
      dbBadge.innerHTML = `<span class="dot"></span><span class="text">DB Offline</span>`;
      sysDbLatency.innerText = 'Offline';
      appState.dbConnected = false;
    }

    // System resources
    if (data.system) {
      sysAppRam.innerText = `${data.system.procMemMb} MB`;
      sysFreeRam.innerText = `${data.system.memFreeMb} MB`;
    }

    // Seller Login
    if (data.sellerLogin?.isLoggedIn) {
      sellerSessionBadge.className = 'badge badge-success';
      sellerSessionBadge.innerText = 'Session Active';
      sellerSessionEmail.innerText = data.sellerLogin.email || 'manual-seller@vbexports.co.in';
      sellerSessionTime.innerText = `Last Login: ${new Date(data.sellerLogin.lastLogin).toLocaleString()}`;
    } else {
      sellerSessionBadge.className = 'badge badge-error';
      sellerSessionBadge.innerText = 'Login Required';
      sellerSessionTime.innerText = 'No active Flipkart session found.';
    }

    // Scheduler Countdown
    if (data.scheduler) {
      schedNextOffer.innerText = data.scheduler.nextOfferIn || '--';
      schedNextPrice.innerText = data.scheduler.nextPriceIn || '--';
      schedOfferTime.value = data.scheduler.offerTime || '09:00';
      schedPriceTime.value = data.scheduler.priceTime || '11:00';
      schedMasterEnable.checked = Boolean(data.scheduler.enabled);
    }

    updateWorkerStates(data.offerRunning, data.priceRunning);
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
  const res = await fetch('/api/offers/start', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ skipToday })
  });
  const data = await res.json();
  if (data.success) {
    setOfferUiState(true);
  } else {
    alert(data.error);
    if (res.status === 401) checkAuth();
  }
});

btnStopOffers.addEventListener('click', async () => {
  await fetch('/api/offers/stop', { method: 'POST' });
  setOfferUiState(false);
});

document.getElementById('btn-tab-start-offers')?.addEventListener('click', () => {
  btnStartOffers.click();
});

btnStartPrices.addEventListener('click', async () => {
  const forceAll = chkForceAllPrices.checked;
  const limit = Number(document.getElementById('cfg-price-limit')?.value || 0);
  const workers = Number(document.getElementById('cfg-price-workers')?.value || 3);
  const batchSize = Number(document.getElementById('cfg-price-batch-size')?.value || 60);

  const res = await fetch('/api/prices/start', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ forceAll, limit, workers, batchSize })
  });
  const data = await res.json();
  if (data.success) {
    setPriceUiState(true);
  } else {
    alert(data.error);
    if (res.status === 401) checkAuth();
  }
});

btnStopPrices.addEventListener('click', async () => {
  await fetch('/api/prices/stop', { method: 'POST' });
  setPriceUiState(false);
});

document.getElementById('btn-tab-start-prices')?.addEventListener('click', () => {
  btnStartPrices.click();
});

btnRunFullPipeline.addEventListener('click', async () => {
  if (confirm('Start Full Pipeline? This will scrape Flipkart Opted-In Offers, sync the catalog, and scrape customer selling prices.')) {
    const res = await fetch('/api/pipeline/start', { method: 'POST' });
    const data = await res.json();
    if (!data.success) {
      alert(data.error);
      if (res.status === 401) checkAuth();
    }
  }
});

btnOpenLoginWindow.addEventListener('click', async () => {
  btnOpenLoginWindow.disabled = true;
  btnOpenLoginWindow.innerText = 'Launching Chrome...';
  try {
    const res = await fetch('/api/login/open', { method: 'POST' });
    if (res.status === 401) checkAuth();
  } finally {
    setTimeout(() => {
      btnOpenLoginWindow.disabled = false;
      btnOpenLoginWindow.innerText = '🖥️ Open Flipkart Seller Hub in Chrome';
    }, 4000);
  }
});

btnSaveScheduler.addEventListener('click', async () => {
  const payload = {
    enabled: schedMasterEnable.checked,
    offerTime: schedOfferTime.value,
    priceTime: schedPriceTime.value
  };
  const res = await fetch('/api/scheduler', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  const data = await res.json();
  if (data.success) {
    alert('Scheduler settings saved successfully!');
    refreshStatus();
  } else if (res.status === 401) {
    checkAuth();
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
  testDbFeedback.innerText = 'Testing connection...';
  testDbFeedback.style.color = '#38bdf8';
  const url = cfgDbUrl.value.trim();
  const res = await fetch('/api/db/test', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ databaseUrl: url })
  });
  const data = await res.json();
  if (data.ok) {
    testDbFeedback.innerText = `✓ Connected to "${data.database}" in ${data.latencyMs}ms!`;
    testDbFeedback.style.color = '#22c55e';
  } else {
    testDbFeedback.innerText = `✗ Failed: ${data.error}`;
    testDbFeedback.style.color = '#ef4444';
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
  if (!appState.updateInfo?.downloadUrl) return;
  if (!confirm(`Download and install update ${appState.updateInfo.releaseTag}? The desktop app will automatically restart after updating.`)) return;

  btnApplyUpdate.disabled = true;
  btnStartDownloadUpdate.disabled = true;
  btnStartDownloadUpdate.innerText = 'Downloading Update...';

  try {
    const res = await fetch('/api/updater/apply', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ downloadUrl: appState.updateInfo.downloadUrl })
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
checkAuth();
setupEventSource();
refreshStatus();
refreshStats();
refreshStaging();
setInterval(refreshStatus, 8000);
setInterval(refreshStats, 15000);
setInterval(refreshStaging, 20000);

// Auto-check GitHub updates after 4 seconds
setTimeout(checkForGitHubUpdates, 4000);
