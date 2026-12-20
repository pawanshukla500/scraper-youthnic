'use strict';

/**
 * Desktop UI: web-console connection, marketplace sign-ins, one-time-code prompt, restart banner.
 *
 * Loaded before app.js. app.js hands over its EventSource through FdwAgentUi.bind() and calls the small
 * helpers below (sign-in errors, cron fields). Everything here is rendered with textContent / createElement:
 * values from the server (error text, host names) are never interpreted as HTML.
 */
(function () {
  const MARKETPLACES = [
    { id: 'flipkart', name: 'Flipkart Seller Hub', initial: 'F', blurb: 'Used for offers and seller-hub reports.' },
    { id: 'amazon', name: 'Amazon', initial: 'A', blurb: 'Seller account session.' },
    { id: 'myntra', name: 'Myntra', initial: 'M', blurb: 'Partner account session.' },
  ];

  const STATE_BADGES = {
    valid: { cls: 'badge-success', text: 'Signed in' },
    expired: { cls: 'badge-warn', text: 'Expired' },
    missing: { cls: 'badge-idle', text: 'Not signed in' },
    needs_manual: { cls: 'badge-warn', text: 'Needs your help' },
    login_failed: { cls: 'badge-error', text: 'Sign-in failed' },
  };

  const AGENT_PILLS = {
    'signed-out': { cls: 'status-idle', text: 'Server: signed out' },
    'signing-in': { cls: 'status-loading', text: 'Server: signing in…' },
    connected: { cls: 'status-connected', text: 'Server: connected' },
    degraded: { cls: 'status-warn', text: 'Server: offline' },
  };

  const $ = (id) => document.getElementById(id);
  const ui = {
    agent: null,
    sessions: null,
    otpPending: [],
    busy: new Map(), // marketplace -> timeout handle while a login is running
    messages: {},    // marketplace -> { text, tone }
    otpDismissed: false,
    restartDismissed: false,
    signedIn: false,
  };

  /* ---------- formatting ---------- */

  function hostOf(url) {
    try { return new URL(url).host; } catch (_) { return String(url || '--'); }
  }

  function ago(iso) {
    if (!iso) return 'never';
    const t = new Date(iso).getTime();
    if (!Number.isFinite(t)) return '--';
    const sec = Math.max(0, Math.round((Date.now() - t) / 1000));
    if (sec < 10) return 'just now';
    if (sec < 90) return `${sec}s ago`;
    const min = Math.round(sec / 60);
    if (min < 90) return `${min} min ago`;
    const hr = Math.round(min / 60);
    if (hr < 48) return `${hr} h ago`;
    return `${Math.round(hr / 24)} days ago`;
  }

  function dateTime(iso) {
    if (!iso) return '--';
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? '--' : d.toLocaleString();
  }

  function until(iso) {
    if (!iso) return null;
    const ms = new Date(iso).getTime() - Date.now();
    if (!Number.isFinite(ms) || ms <= 0) return null;
    const min = Math.ceil(ms / 60000);
    if (min < 90) return `in ${min} min`;
    return `in ${Math.round(min / 60)} h`;
  }

  function el(tag, attrs, children) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v == null || v === false) continue;
      if (k === 'class') node.className = v;
      else if (k === 'text') node.textContent = v;
      else node.setAttribute(k, v === true ? '' : String(v));
    }
    for (const c of [].concat(children || [])) {
      if (c == null) continue;
      node.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
    }
    return node;
  }

  async function getJson(url, options) {
    const res = await fetch(url, options);
    let data = null;
    try { data = await res.json(); } catch (_) { data = null; }
    return { res, data: data || {} };
  }

  /* ---------- agent status: header pill, server card, restart banner ---------- */

  function renderAgent() {
    const a = ui.agent;
    if (!a) return;
    const pillCfg = AGENT_PILLS[a.state] || AGENT_PILLS['signed-out'];
    const badge = $('agent-badge');
    if (badge) {
      badge.className = `status-pill ${pillCfg.cls}`;
      badge.querySelector('.text').textContent = pillCfg.text;
      badge.title = a.state === 'connected'
        ? `Last contact ${ago(a.lastHeartbeatAt)} · ${hostOf(a.serverUrl)}`
        : a.state === 'degraded'
          ? `Cannot reach ${hostOf(a.serverUrl)} — retrying automatically.${a.lastError ? ` (${a.lastError})` : ''}`
          : hostOf(a.serverUrl);
    }

    const subtitle = $('brand-subtitle');
    if (subtitle) {
      subtitle.textContent = a.state === 'connected'
        ? `Desktop Node · ${hostOf(a.serverUrl)}`
        : a.state === 'degraded' ? 'Desktop Node · server unreachable' : 'Desktop Node';
    }

    const set = (id, text) => { const n = $(id); if (n) n.textContent = text; };
    const stateBadge = $('server-state-badge');
    if (stateBadge) {
      const map = {
        connected: ['badge-success', 'Connected'],
        degraded: ['badge-warn', 'Unreachable — retrying'],
        'signing-in': ['badge-idle', 'Signing in…'],
        'signed-out': ['badge-idle', 'Signed out'],
      };
      const [cls, text] = map[a.state] || map['signed-out'];
      stateBadge.className = `badge ${cls}`;
      stateBadge.textContent = text;
    }
    set('srv-url', a.serverUrl || '--');
    set('srv-user', a.user ? `${a.user.name || a.user.email} (${a.user.role || 'admin'})` : '--');
    set('srv-device', a.deviceId || '--');
    set('srv-heartbeat', a.lastHeartbeatAt ? `${ago(a.lastHeartbeatAt)} (${dateTime(a.lastHeartbeatAt)})` : (a.state === 'connected' ? 'waiting for first contact' : 'never'));
    set('srv-grant', a.grantVersion ? String(a.grantVersion).slice(0, 12) : '--');
    set('srv-schedule', a.scheduleVersion != null ? `v${a.scheduleVersion}` : '--');
    set('srv-expiry', a.tokenExpiresAt ? dateTime(a.tokenExpiresAt) : '--');
    const dbMode = a.dbTransport && a.dbTransport.mode;
    set('srv-db', a.databaseUrlPinned
      ? 'Set on this PC (overrides the server)'
      : dbMode === 'relay'
        ? 'Connected via Web Console HTTPS Relay'
        : (a.state === 'connected' ? 'Provided by the web console' : 'Provided after sign-in'));

    const err = $('srv-error');
    if (err) {
      const show = Boolean(a.lastError) && a.state !== 'connected';
      err.classList.toggle('hidden', !show);
      err.textContent = show ? `Last problem: ${a.lastError}` : '';
    }

    const dbSubtitle = $('db-card-subtitle');
    if (dbSubtitle) {
      dbSubtitle.textContent = a.databaseUrlPinned
        ? 'This PC uses the database set below. The web console\'s database setting is ignored while this is set.'
        : 'Connection used to store scraped offers, listings, prices, and session state. The web console provides this automatically after you sign in; set it here only to override.';
    }

    const auth = $('auth-server-host');
    if (auth) auth.textContent = hostOf(a.serverUrl);
    const reg = $('auth-register-link');
    if (reg && a.serverUrl) reg.setAttribute('href', `${String(a.serverUrl).replace(/\/$/, '')}/register`);

    renderRestartBanner();
  }

  function renderRestartBanner() {
    const a = ui.agent;
    const banner = $('restart-banner');
    if (!banner || !a) return;
    const show = Boolean(a.restartPending) && !ui.restartDismissed;
    banner.classList.toggle('hidden', !show);
    if (!show) return;
    $('restart-title').textContent = a.supervised ? 'Restarting soon' : 'Restart needed';
    $('restart-detail').textContent = a.supervised
      ? `${a.restartReason || 'The server changed this desktop\'s settings.'} The worker restarts by itself as soon as no scrape is running.`
      : `${a.restartReason || 'The server changed this desktop\'s settings.'} Close and reopen Desktop Worker to apply them.`;
  }

  async function refreshAgent() {
    try {
      const { res, data } = await getJson('/api/agent/status');
      if (!res.ok || !data.agent) return;
      const wasPending = ui.agent && ui.agent.restartPending;
      ui.agent = data.agent;
      if (!ui.agent.restartPending) ui.restartDismissed = false;
      else if (!wasPending) ui.restartDismissed = false;
      ui.otpPending = Array.isArray(data.otpPending) ? data.otpPending : [];
      renderAgent();
      renderOtpDialog();
    } catch (_) {
      const badge = $('agent-badge');
      if (badge) {
        badge.className = 'status-pill status-error';
        badge.querySelector('.text').textContent = 'Worker engine offline';
      }
    }
  }

  /* ---------- sign-in overlay helpers ---------- */

  const AUTH_MESSAGES = {
    invalid_credentials: 'That email and password were not accepted. Use your web console login.',
    not_admin: 'This account is not an admin. Desktop access is limited to admins — ask an admin to approve or upgrade the account.',
    rate_limited: 'Too many failed attempts. Wait a few minutes before trying again.',
    unreachable: 'Cannot reach the server. Check your internet connection, then try again.',
    server_outdated: 'The configured web server does not have the Desktop Agent API deployed yet. Deploy the latest server update or verify the Server URL.',
    server_waking: 'The web server is waking up from hosting hibernation or temporarily busy (HTTP 429/503). Wait ~30 seconds and click Sign in again.',
    https_required: 'The server only accepts a secure (HTTPS) connection. Check the server address in the configuration.',
    firewall_challenge: "The server's firewall (Cloudflare) is blocking this app. Ask whoever runs the server to allow /api/desktop/* in Cloudflare, then try again.",
  };

  function showAuthError(data, status) {
    const alert = $('auth-error-alert');
    const text = $('auth-error-text');
    const link = $('auth-error-link');
    if (!alert || !text) return;
    const code = data && data.code;
    text.textContent = (code && AUTH_MESSAGES[code]) || (data && data.error) || (status >= 500 ? 'The server had a problem. Try again in a moment.' : 'Sign-in failed.');
    if (link) {
      const href = ui.agent && ui.agent.serverUrl ? String(ui.agent.serverUrl).replace(/\/$/, '') : '';
      const showLink = code === 'not_admin' && href;
      link.classList.toggle('hidden', !showLink);
      if (showLink) {
        link.textContent = 'Open the web console';
        link.setAttribute('href', href);
      }
    }
    alert.classList.remove('hidden');
  }

  function prepareAuthOverlay() {
    const alert = $('auth-error-alert');
    if (alert) alert.classList.add('hidden');
    const email = $('input-auth-email');
    if (email && !email.value) email.focus();
    refreshAgent();
  }

  function initPasswordToggle() {
    const btn = $('btn-toggle-password');
    const input = $('input-auth-password');
    if (!btn || !input) return;
    btn.addEventListener('click', () => {
      const show = input.type === 'password';
      input.type = show ? 'text' : 'password';
      btn.textContent = show ? 'Hide' : 'Show';
      btn.setAttribute('aria-pressed', String(show));
      btn.setAttribute('aria-label', show ? 'Hide password' : 'Show password');
      input.focus();
    });
  }

  /* ---------- marketplace sessions ---------- */

  function metaRow(label, value, title) {
    return el('div', { class: 'mp-meta-row' }, [
      el('dt', { text: label }),
      el('dd', { text: value, title: title || null }),
    ]);
  }

  function renderSessions() {
    const grid = $('mp-session-grid');
    if (!grid) return;
    grid.textContent = '';
    if (!ui.sessions) {
      grid.appendChild(el('div', { class: 'mp-empty', text: ui.signedIn ? 'Loading sessions…' : 'Sign in to the desktop worker to see marketplace sessions.' }));
      return;
    }
    for (const mp of MARKETPLACES) {
      const s = ui.sessions[mp.id] || { state: 'missing', cookieCount: 0 };
      const waitingOtp = ui.otpPending.some((p) => p.marketplace === mp.id);
      const busy = ui.busy.has(mp.id);
      const badge = STATE_BADGES[s.state] || STATE_BADGES.missing;
      const retry = until(s.nextAttemptAt);

      const message = ui.messages[mp.id];
      const card = el('article', { class: `card mp-card mp-${s.state}`, 'data-marketplace': mp.id }, [
        el('header', { class: 'mp-head' }, [
          el('div', { class: 'mp-logo', 'aria-hidden': 'true', text: mp.initial }),
          el('div', { class: 'mp-title' }, [
            el('h3', { text: mp.name }),
            el('span', { class: 'mp-blurb', text: mp.blurb }),
          ]),
          el('span', {
            class: `badge ${waitingOtp || busy ? 'badge-running' : badge.cls}`,
            text: waitingOtp ? 'Waiting for code' : (busy ? 'Signing in…' : badge.text),
          }),
        ]),
        el('dl', { class: 'mp-meta' }, [
          metaRow('Method', s.method ? ({ auto: 'Automatic (human-like)', manual: 'Manual', cookies: 'Saved cookies' }[s.method] || s.method) : '--'),
          metaRow('Last checked', s.lastValidatedAt ? ago(s.lastValidatedAt) : 'never', s.lastValidatedAt ? dateTime(s.lastValidatedAt) : null),
          metaRow('Saved cookies', String(s.cookieCount || 0)),
          metaRow('Login from server', s.credentialsConfigured ? 'Configured' : 'Not set'),
          retry ? metaRow('Next automatic try', retry) : null,
        ]),
        s.lastError && s.state !== 'valid' ? el('p', { class: 'mp-error', text: String(s.lastError).slice(0, 220) }) : null,
        !s.credentialsConfigured
          ? el('p', { class: 'hint', text: 'To sign in automatically, save this marketplace\'s login on the web console (Desktop page → Marketplace credentials). Manual sign-in works without it.' })
          : null,
        el('div', { class: 'mp-actions' }, [
          el('button', {
            type: 'button', class: 'btn btn-success btn-sm', 'data-act': 'auto', 'data-mp': mp.id,
            disabled: busy || !s.credentialsConfigured,
            title: s.credentialsConfigured ? null : 'No login has been provided by the server',
            text: busy ? 'Signing in…' : 'Auto sign-in',
          }),
          el('button', { type: 'button', class: 'btn btn-secondary btn-sm', 'data-act': 'manual', 'data-mp': mp.id, disabled: busy, text: 'Manual sign-in' }),
          el('button', { type: 'button', class: 'btn btn-secondary btn-sm', 'data-act': 'validate', 'data-mp': mp.id, disabled: busy || s.state === 'missing', text: 'Check session' }),
          waitingOtp ? el('button', { type: 'button', class: 'btn btn-primary btn-sm', 'data-act': 'otp', 'data-mp': mp.id, text: 'Enter code' }) : null,
        ]),
        el('p', { class: `mp-message ${message ? `tone-${message.tone}` : ''}`, role: 'status', text: message ? message.text : '' }),
      ]);
      grid.appendChild(card);
    }
  }

  function setMessage(mp, text, tone) {
    ui.messages[mp] = text ? { text, tone: tone || 'info' } : null;
    renderSessions();
  }

  async function refreshSessions() {
    if (!ui.signedIn) return;
    try {
      const { res, data } = await getJson('/api/sessions');
      if (res.status === 401) { ui.signedIn = false; ui.sessions = null; renderSessions(); return; }
      if (!res.ok || !data.sessions) return;
      ui.sessions = data.sessions;
      if (Array.isArray(data.otpPending)) ui.otpPending = data.otpPending;
      renderSessions();
      renderOtpDialog();
    } catch (_) { /* engine restarting — the next poll recovers */ }
  }

  function finishBusy(mp) {
    const handle = ui.busy.get(mp);
    if (handle) clearTimeout(handle);
    ui.busy.delete(mp);
  }

  async function startLogin(mp, mode) {
    if (ui.busy.has(mp)) return;
    ui.busy.set(mp, setTimeout(() => { finishBusy(mp); setMessage(mp, 'Still no result — check the Chrome window and the Terminal tab.', 'warn'); }, 4 * 60 * 1000));
    setMessage(mp, mode === 'manual' ? 'Opening Chrome — sign in there and the cookies will be kept.' : 'Signing in like a person would… a Chrome window may open.', 'info');
    try {
      const { res, data } = await getJson(`/api/sessions/${mp}/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode }),
      });
      if (!res.ok) {
        finishBusy(mp);
        setMessage(mp, data.error || 'Could not start the sign-in.', 'error');
        if (res.status === 401 && window.checkAuth) window.checkAuth();
      }
    } catch (err) {
      finishBusy(mp);
      setMessage(mp, `Could not reach the worker engine: ${err.message}`, 'error');
    }
  }

  async function validate(mp) {
    if (ui.busy.has(mp)) return;
    ui.busy.set(mp, setTimeout(() => finishBusy(mp), 90 * 1000));
    setMessage(mp, 'Checking the saved session…', 'info');
    try {
      const { res, data } = await getJson(`/api/sessions/${mp}/validate`, { method: 'POST' });
      finishBusy(mp);
      if (!res.ok) setMessage(mp, data.error || 'Could not check the session.', 'error');
      else setMessage(mp, data.ok ? 'Session is still signed in.' : 'Session is no longer valid — sign in again.', data.ok ? 'success' : 'warn');
    } catch (err) {
      finishBusy(mp);
      setMessage(mp, `Could not check the session: ${err.message}`, 'error');
    }
    refreshSessions();
  }

  function initSessionActions() {
    const grid = $('mp-session-grid');
    if (!grid) return;
    grid.addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-act]');
      if (!btn || btn.disabled) return;
      const mp = btn.getAttribute('data-mp');
      const act = btn.getAttribute('data-act');
      if (act === 'auto') startLogin(mp, 'auto');
      else if (act === 'manual') startLogin(mp, 'manual');
      else if (act === 'validate') validate(mp);
      else if (act === 'otp') { ui.otpDismissed = false; renderOtpDialog(); }
    });
  }

  /* ---------- one-time code prompt ---------- */

  function otpTargetInfo(entry) {
    if (!entry) return null;
    const rawKey = String(entry.marketplace || entry.target || entry.kind || 'flipkart');
    const norm = rawKey.toLowerCase();
    const mp = MARKETPLACES.find((m) => m.id === norm);
    const labelMap = {
      recall: entry.jobId ? `Flipkart FBF Recall #${entry.jobId}` : 'Flipkart FBF Recall',
      active_listings: entry.jobId ? `Flipkart Active Listings #${entry.jobId}` : 'Flipkart Active Listings',
      activelistings: entry.jobId ? `Flipkart Active Listings #${entry.jobId}` : 'Flipkart Active Listings',
    };
    const displayName = entry.label || (mp ? mp.name : null) || labelMap[norm] || rawKey || 'Flipkart Seller Hub';
    let endpoint = `/api/sessions/${rawKey}/otp`;
    let useJobPayload = false;
    if (norm === 'recall' && entry.jobId != null) {
      endpoint = '/api/recalls/otp';
      useJobPayload = true;
    } else if ((norm === 'active_listings' || norm === 'activelistings') && entry.jobId != null) {
      endpoint = '/api/active-listings/otp';
      useJobPayload = true;
    }
    return { key: rawKey, displayName, endpoint, useJobPayload, jobId: entry.jobId || null };
  }

  function renderOtpDialog() {
    const dialog = $('otp-dialog');
    if (!dialog) return;
    const first = ui.otpPending[0];
    const show = Boolean(first) && !ui.otpDismissed;
    const wasHidden = dialog.classList.contains('hidden');
    dialog.classList.toggle('hidden', !show);
    if (!show) return;
    const info = otpTargetInfo(first);
    $('otp-subtitle').textContent = `${info.displayName} is waiting for the code that was just sent to you (SMS, e-mail or authenticator).`;
    if (wasHidden) {
      $('otp-input').value = '';
      $('otp-error').classList.add('hidden');
      setTimeout(() => $('otp-input').focus(), 30);
    }
  }

  function initOtp() {
    const form = $('otp-form');
    if (!form) return;
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const first = ui.otpPending[0];
      const info = otpTargetInfo(first);
      if (!first || !info) return;
      const input = $('otp-input');
      const error = $('otp-error');
      const code = input.value.replace(/\s+/g, '');
      if (!/^[A-Za-z0-9]{4,10}$/.test(code)) {
        error.textContent = 'Enter the 4–10 character code exactly as received.';
        error.classList.remove('hidden');
        return;
      }
      const submit = $('btn-otp-submit');
      submit.disabled = true;
      try {
        const body = info.useJobPayload ? { jobId: info.jobId, code } : { code };
        const { res, data } = await getJson(info.endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        if (res.ok) {
          input.value = '';
          error.classList.add('hidden');
          ui.otpPending = ui.otpPending.filter((p) => p !== first && (p.marketplace || p.target || p.kind) !== info.key);
          renderOtpDialog();
          if (MARKETPLACES.some((m) => m.id === info.key)) {
            setMessage(info.key, 'Code sent — finishing the sign-in…', 'info');
          }
        } else {
          error.textContent = data.error || 'The code was not accepted.';
          error.classList.remove('hidden');
        }
      } catch (err) {
        error.textContent = `Could not send the code: ${err.message}`;
        error.classList.remove('hidden');
      } finally {
        submit.disabled = false;
      }
    });
    $('btn-otp-later')?.addEventListener('click', () => { ui.otpDismissed = true; renderOtpDialog(); });
  }

  /* ---------- scheduler additions ---------- */

  function renderSchedulerBanner(scheduler) {
    const banner = $('sched-managed-banner');
    if (!banner || !scheduler) return;
    const managed = scheduler.remoteScheduleVersion != null;
    banner.classList.toggle('hidden', !managed);
    if (managed) {
      const detail = $('sched-managed-detail');
      const deferred = Array.isArray(scheduler.deferred) && scheduler.deferred.length
        ? ` Waiting for a free worker: ${scheduler.deferred.join(', ')}.` : '';
      detail.textContent = `Schedule version ${scheduler.remoteScheduleVersion} from the web console. Changes made there reach this PC within a minute; changes saved here are sent back to the server.${deferred}`;
    }
  }

  function fillCron(name, task) {
    const input = $(`sched-cron-${name}`);
    if (input && document.activeElement !== input) input.value = (task && task.cron) || '';
  }

  /** Light client-side check; the engine validates for real and answers 400 with a message. */
  function cronLooksValid(expr) {
    const parts = String(expr || '').trim().split(/\s+/);
    return parts.length === 5 && parts.every((field) => field.split(',').every((part) => /^(\*|\d+)(-\d+)?(\/\d+)?$/.test(part)));
  }

  /* ---------- wiring ---------- */

  function bind(evtSource) {
    const parse = (e) => { try { return JSON.parse(e.data); } catch (_) { return {}; } };
    evtSource.addEventListener('agent_state', () => refreshAgent());
    evtSource.addEventListener('db_transport', () => refreshAgent());
    evtSource.addEventListener('restart_pending', () => { ui.restartDismissed = false; refreshAgent(); });
    evtSource.addEventListener('need_otp', (e) => {
      const d = parse(e);
      if (d.marketplace && !ui.otpPending.some((p) => p.marketplace === d.marketplace)) {
        ui.otpPending.push({ marketplace: d.marketplace, since: new Date().toISOString() });
      }
      ui.otpDismissed = false;
      renderOtpDialog();
      renderSessions();
    });
    evtSource.addEventListener('otp_pending', (e) => {
      const d = parse(e);
      ui.otpPending = Array.isArray(d.pending) ? d.pending : [];
      renderOtpDialog();
      renderSessions();
    });
    evtSource.addEventListener('need_login', (e) => {
      const d = parse(e);
      if (d.marketplace) setMessage(d.marketplace, 'Complete the sign-in in the Chrome window that opened. Cookies are saved automatically when you are in.', 'warn');
    });
    evtSource.addEventListener('login_update', (e) => {
      const d = parse(e);
      if (!d.marketplace) { refreshSessions(); return; }
      finishBusy(d.marketplace);
      if (d.ok) setMessage(d.marketplace, `Signed in (${d.method || 'ok'}). Cookies saved.`, 'success');
      else setMessage(d.marketplace, d.error || (d.state === 'needs_manual' ? 'Automatic sign-in did not complete — use “Sign in manually”.' : 'Sign-in did not complete.'), 'error');
      refreshSessions();
    });
    evtSource.addEventListener('auth_change', (e) => {
      const d = parse(e);
      ui.signedIn = Boolean(d.authenticated);
      if (ui.signedIn) refreshSessions(); else { ui.sessions = null; renderSessions(); }
      refreshAgent();
    });
  }

  function setSignedIn(isSignedIn) {
    ui.signedIn = Boolean(isSignedIn);
    if (ui.signedIn) refreshSessions();
    else { ui.sessions = null; renderSessions(); }
    refreshAgent();
  }

  function initFlipkartCredentialsForm() {
    const form = $('fk-creds-form');
    const btn = $('btn-save-fk-creds');
    if (!form && !btn) return;
    const submitCreds = async () => {
      const emailInput = $('input-fk-cred-email');
      const passInput = $('input-fk-cred-password');
      const fb = $('fk-cred-feedback');
      const email = emailInput ? emailInput.value.trim() : '';
      const password = passInput ? passInput.value : '';
      if (!email || !password) {
        if (fb) {
          fb.textContent = 'Enter both Flipkart Seller email/phone and password.';
          fb.className = 'test-feedback error';
        }
        return;
      }
      if (btn) btn.disabled = true;
      if (fb) {
        fb.textContent = 'Encrypting and saving credentials...';
        fb.className = 'test-feedback';
      }
      try {
        const { res, data } = await getJson('/api/sessions/flipkart/credentials', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email, password }),
        });
        if (!res.ok) {
          if (fb) {
            fb.textContent = data.error || 'Failed to save credentials.';
            fb.className = 'test-feedback error';
          }
          if (res.status === 401 && window.checkAuth) window.checkAuth();
          return;
        }
        if (passInput) passInput.value = '';
        if (fb) {
          fb.textContent = 'Saved and DPAPI-encrypted for long-term Flipkart sign-in.';
          fb.className = 'test-feedback success';
        }
        refreshSessions();
      } catch (err) {
        if (fb) {
          fb.textContent = `Save failed: ${err.message}`;
          fb.className = 'test-feedback error';
        }
      } finally {
        if (btn) btn.disabled = false;
      }
    };
    if (btn) btn.addEventListener('click', submitCreds);
    if (form) {
      form.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          submitCreds();
        }
      });
    }
  }

  function init() {
    initPasswordToggle();
    initSessionActions();
    initOtp();
    initFlipkartCredentialsForm();
    $('btn-restart-dismiss')?.addEventListener('click', () => { ui.restartDismissed = true; renderRestartBanner(); });
    $('btn-sync-now')?.addEventListener('click', async () => {
      const btn = $('btn-sync-now');
      const fb = $('sync-feedback');
      btn.disabled = true;
      fb.textContent = 'Syncing…';
      fb.className = 'test-feedback';
      try {
        const { res, data } = await getJson('/api/agent/sync', { method: 'POST' });
        if (res.ok) { fb.textContent = 'Up to date.'; fb.className = 'test-feedback success'; }
        else { fb.textContent = data.error || 'Sync failed.'; fb.className = 'test-feedback error'; }
      } catch (err) {
        fb.textContent = `Sync failed: ${err.message}`;
        fb.className = 'test-feedback error';
      } finally {
        btn.disabled = false;
        refreshAgent();
        refreshSessions();
        if (typeof window.refreshStatus === 'function') window.refreshStatus();
        if (typeof window.refreshStats === 'function') window.refreshStats();
        if (typeof window.refreshQueue === 'function') window.refreshQueue();
      }
    });
    renderSessions();
    refreshAgent();
    setInterval(() => { if (!document.hidden) refreshAgent(); }, 15000);
    setInterval(() => { if (!document.hidden) refreshSessions(); }, 30000);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) { refreshAgent(); refreshSessions(); } });
  }

  window.FdwAgentUi = {
    bind, init, setSignedIn, showAuthError, prepareAuthOverlay, refreshAgent, refreshSessions,
    renderSchedulerBanner, fillCron, cronLooksValid,
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
