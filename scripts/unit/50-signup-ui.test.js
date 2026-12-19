'use strict';

/**
 * Protocol §6/§7 web side: self-signup → pending account → admin approval,
 * pending login redirect, /desktop admin page gate. Runs against the
 * throwaway DATABASE_URL from scripts/run-tests.js.
 */

const assert = require('assert');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');

async function main() {
  delete process.env.NEON_AUTH_URL;
  if (!process.env.SESSION_SECRET) {
    process.env.SESSION_SECRET = 'test-session-secret-0123456789abcdef0123456789';
  }
  // Own uniquely-named throwaway DB (see 30-desktop-agent.test.js).
  const { createTestDatabase } = require('../lib/test-db');
  const ownDb = await createTestDatabase('signup_ui50');
  process.env.DATABASE_URL = ownDb.url;
  const dropDb = ownDb.drop;

  const express = require('express');
  const cookieParser = require('cookie-parser');
  const ejs = require('ejs');
  const db = require(path.join(ROOT, 'src', 'db'));
  await db.ensureAppSchema();
  const auth = require(path.join(ROOT, 'src', 'utils', 'auth'));
  const accessUtil = require(path.join(ROOT, 'src', 'utils', 'access'));
  const signupService = require(path.join(ROOT, 'src', 'utils', 'signupService'));
  const nav = require(path.join(ROOT, 'src', 'config', 'marketplaces'));

  const suffix = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6)}`;
  const adminEmail = `ui-admin-${suffix}@test.local`;
  const memberEmail = `ui-member-${suffix}@test.local`;
  const admin = await auth.createUser({ name: 'UI Admin', email: adminEmail, password: 'AdminPass123!', role: 'admin' });
  const member = await auth.createUser({ name: 'UI Member', email: memberEmail, password: 'MemberPass123!', role: 'member' });

  // --- access pure checks ---------------------------------------------------
  const pending = accessUtil.pendingAccess();
  assert.strictEqual(pending.approved, false);
  assert.deepStrictEqual(pending.marketplaces, []);
  assert.strictEqual(pending.can_scrape, false);
  assert.strictEqual(accessUtil.normalizeAccess({}, 'member').approved, true, 'legacy access without flag is approved');
  assert.strictEqual(accessUtil.normalizeAccess(pending, 'member').approved, false);
  const pendingUser = { role: 'member', access: pending };
  assert.strictEqual(accessUtil.isPendingUser(pendingUser), true);
  assert.strictEqual(accessUtil.canAccessPath(pendingUser, '/'), false);
  assert.strictEqual(accessUtil.canAccessPath(pendingUser, '/pending'), true);
  assert.strictEqual(accessUtil.canAccessPath({ role: 'member', access: accessUtil.memberAccess() }, '/'), true);
  console.log('ok: pending access defaults and path rules');

  // --- signup service ---------------------------------------------------------
  signupService.resetSignupRateLimits();
  await assert.rejects(
    signupService.signup({ name: 'Weak', email: `weak-${suffix}@test.local`, password: 'short1', honeypot: '' }, '10.0.0.1'),
    (err) => err.code === 'weak_password'
  );
  await assert.rejects(
    signupService.signup({ name: 'Weak', email: `weak2-${suffix}@test.local`, password: 'longpasswordnodigit', honeypot: '' }, '10.0.0.1'),
    (err) => err.code === 'weak_password'
  );

  const honeypotEmail = `bot-${suffix}@test.local`;
  const honey = await signupService.signup({ name: 'Bot', email: honeypotEmail, password: 'ValidPass123', honeypot: 'http://spam' }, '10.0.0.2');
  assert.strictEqual(honey.user, null);
  assert.strictEqual(await auth.findByEmail(honeypotEmail), null);

  const pendingEmail = `pending-${suffix}@test.local`;
  const signed = await signupService.signup(
    { name: 'Pending User', email: pendingEmail, password: 'PendingPass123', honeypot: '' },
    '10.0.0.3'
  );
  assert.ok(signed.user);
  const pendingRow = await auth.findById(signed.user.id);
  assert.strictEqual(pendingRow.role, 'member');
  assert.strictEqual(pendingRow.access.approved, false);
  assert.deepStrictEqual(pendingRow.access.marketplaces, []);

  await assert.rejects(
    signupService.signup({ name: 'Dup', email: pendingEmail, password: 'PendingPass123', honeypot: '' }, '10.0.0.4'),
    (err) => err.status === 409 && err.code === 'email_exists'
  );
  console.log('ok: signup service validation, honeypot, pending account, duplicate');

  // --- rate limit ---------------------------------------------------------------
  signupService.resetSignupRateLimits();
  let created = 0;
  let rateErr = null;
  for (let i = 0; i < 7 && !rateErr; i += 1) {
    try {
      await signupService.signup(
        { name: `RL ${i}`, email: `rl-${suffix}-${i}@test.local`, password: 'RatePass1234', honeypot: '' },
        '10.9.9.9'
      );
      created += 1;
    } catch (err) {
      rateErr = err;
    }
  }
  assert.strictEqual(created, 5);
  assert.strictEqual(rateErr.status, 429);
  assert.ok(rateErr.retryAfterSec > 0);
  signupService.resetSignupRateLimits();
  console.log('ok: signup IP rate limit 5/hour → 429');

  // --- HTTP harness (real ui + api routes) ---------------------------------------
  const app = express();
  app.set('view engine', 'ejs');
  app.set('views', path.join(ROOT, 'src', 'views'));
  app.use(express.json({ limit: '1mb' }));
  app.use(express.urlencoded({ extended: false }));
  app.use(cookieParser());
  app.use(async (req, res, next) => {
    const session = auth.readSession(req);
    req.user = null;
    req.isAuthenticated = false;
    if (session?.uid) {
      const user = await auth.findById(session.uid).catch(() => null);
      if (user) {
        req.user = user;
        req.isAuthenticated = true;
      }
    }
    res.locals.isAuthenticated = req.isAuthenticated;
    res.locals.currentUser = req.user;
    res.locals.currentPath = req.path || '/';
    res.locals.hideSidebar = false;
    res.locals.platform = nav.PLATFORM;
    res.locals.marketplaces = nav.MARKETPLACES;
    res.locals.globalNav = nav.GLOBAL_NAV;
    res.locals.pathMatches = nav.pathMatches;
    res.locals.isNavActive = nav.isNavActive;
    res.locals.marketplaceOpenByDefault = nav.marketplaceOpenByDefault;
    res.locals.flipkartEmail = '';
    next();
  });
  app.use('/api', require(path.join(ROOT, 'src', 'routes', 'api')));
  app.use('/', require(path.join(ROOT, 'src', 'routes', 'ui')));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  async function formPost(p, fields, cookie) {
    const res = await fetch(`${base}${p}`, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        ...(cookie ? { Cookie: cookie } : {}),
      },
      body: new URLSearchParams(fields).toString(),
    });
    const text = await res.text();
    return { status: res.status, location: res.headers.get('location'), text, setCookie: res.headers.get('set-cookie') };
  }
  async function get(p, cookie) {
    const res = await fetch(`${base}${p}`, { redirect: 'manual', headers: cookie ? { Cookie: cookie } : {} });
    return { status: res.status, location: res.headers.get('location'), text: await res.text() };
  }
  function sessionCookie(setCookie) {
    return String(setCookie || '').split(';')[0];
  }

  try {
    signupService.resetSignupRateLimits();

    let r = await get('/register');
    assert.strictEqual(r.status, 200);
    assert.match(r.text, /Create Account/);
    assert.match(r.text, /name="website"/, 'honeypot field present');

    const pageEmail = `page-${suffix}@test.local`;
    r = await formPost('/register', { name: 'Page User', email: pageEmail, password: 'PagePass1234', website: '' });
    assert.strictEqual(r.status, 302);
    assert.strictEqual(r.location, '/login?registered=1');
    const pageUser = await auth.findByEmail(pageEmail);
    assert.ok(pageUser && pageUser.access.approved === false);

    r = await formPost('/register', { name: 'Weak', email: `weakpage-${suffix}@test.local`, password: 'short', website: '' });
    assert.strictEqual(r.status, 400);
    assert.match(r.text, /10 characters/);
    console.log('ok: register page form, honeypot, weak password rejection');

    // API signup
    let res = await fetch(`${base}/api/auth/signup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Api User', email: `api-${suffix}@test.local`, password: 'ApiPass1234' }),
    });
    let json = await res.json();
    assert.strictEqual(res.status, 201);
    assert.strictEqual(json.pendingApproval, true);

    res = await fetch(`${base}/api/auth/signup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Weak', email: `apiweak-${suffix}@test.local`, password: 'short' }),
    });
    json = await res.json();
    assert.strictEqual(res.status, 400);
    assert.strictEqual(json.code, 'weak_password');
    console.log('ok: POST /api/auth/signup shapes');

    // Pending login flow
    r = await formPost('/login', { email: pendingEmail, password: 'PendingPass123' });
    assert.strictEqual(r.status, 302);
    assert.strictEqual(r.location, '/pending');
    const pendingCookie = sessionCookie(r.setCookie);
    assert.ok(pendingCookie.startsWith('fk_session='));

    r = await get('/pending', pendingCookie);
    assert.strictEqual(r.status, 200);
    assert.match(r.text, /Waiting for approval/);

    r = await get('/', pendingCookie);
    assert.strictEqual(r.status, 302);
    assert.strictEqual(r.location, '/pending');
    console.log('ok: pending login lands on /pending and stays there');

    // Admin approves
    r = await formPost('/login', { email: adminEmail, password: 'AdminPass123!' });
    assert.strictEqual(r.status, 302);
    assert.strictEqual(r.location, '/');
    const adminCookie = sessionCookie(r.setCookie);

    r = await formPost(`/admin/users/${signed.user.id}/approve`, {}, adminCookie);
    assert.strictEqual(r.status, 302);
    const approved = await auth.findById(signed.user.id);
    assert.strictEqual(approved.access.approved, true);
    assert.ok(approved.access.marketplaces.includes('flipkart'));

    r = await get('/pending', pendingCookie);
    assert.strictEqual(r.status, 302);
    assert.strictEqual(r.location, '/');
    console.log('ok: admin approve grants member defaults');

    // /desktop gate + render
    r = await get('/desktop', adminCookie);
    assert.strictEqual(r.status, 200);
    assert.match(r.text, /Desktop Agent/);
    assert.match(r.text, /Devices/);

    r = await formPost('/login', { email: memberEmail, password: 'MemberPass123!' });
    const memberCookie = sessionCookie(r.setCookie);
    r = await get('/desktop', memberCookie);
    assert.strictEqual(r.status, 403);

    r = await get('/desktop');
    assert.strictEqual(r.status, 302);
    assert.strictEqual(r.location, '/login');
    console.log('ok: /desktop admin-only page');

    // admin-users view shows pending pill + approve (render directly)
    const usersHtml = await ejs.renderFile(path.join(ROOT, 'src', 'views', 'admin-users.ejs'), {
      title: 'Users',
      isAuthenticated: true,
      currentUser: admin,
      currentPath: '/admin/users',
      hideSidebar: false,
      flipkartEmail: '',
      platform: nav.PLATFORM,
      marketplaces: nav.MARKETPLACES,
      globalNav: nav.GLOBAL_NAV,
      pathMatches: nav.pathMatches,
      isNavActive: nav.isNavActive,
      marketplaceOpenByDefault: nav.marketplaceOpenByDefault,
      users: [pendingRow, admin],
      notice: null,
      error: null,
      allMarketplaces: accessUtil.ALL_MARKETPLACES,
      marketplaceLabels: accessUtil.MARKETPLACE_LABELS,
      allPanels: Object.keys(accessUtil.ALL_PANELS),
      panelLabels: accessUtil.PANEL_LABELS,
      panelGroups: accessUtil.PANEL_GROUPS,
      roleMeta: accessUtil.ROLE_META,
      roleDefaults: {
        admin: accessUtil.adminAccess(),
        member: accessUtil.memberAccess(),
        viewer: accessUtil.viewerAccess(),
      },
      fmtDate: (d) => (d ? new Date(d).toISOString() : '—'),
    });
    assert.match(usersHtml, /Pending approval/);
    assert.match(usersHtml, /\/approve/);
    console.log('ok: admin-users view pending pill + approve action');
  } finally {
    server.close();
    await db.query(
      `DELETE FROM users WHERE email LIKE $1 OR email IN ($2, $3)`,
      [`%@test.local`, adminEmail, memberEmail]
    ).catch(() => {});
    await db.pool.end().catch(() => {});
    // No in-process drop (see 10-desktop-auth.test.js): the named DB is
    // reset on the next run; dropping here crashes still-open pools.
  }
  console.log('50-signup-ui: OK');
}

main().then(
  () => process.exit(0),
  (err) => {
    console.error('50-signup-ui failed:', err && err.stack ? err.stack : err);
    process.exit(1);
  }
);
