'use strict';
// Production sits behind Cloudflare, which answers non-browser clients with an HTML "Just a moment..." challenge
// (HTTP 429, cf-mitigated: challenge). The desktop used to read that 429 as "too many failed sign-in attempts",
// and in a packaged install it then tried a localhost database because the shipped placeholder databaseUrl
// counted as a configured one. Both now report what is actually wrong.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fw-challenge-'));
process.env.WORKER_DATA_DIR = dataDir;
delete process.env.DESKTOP_DATABASE_URL;

const { AgentClient, isFirewallChallenge } = require('../../desktop-worker/src/agent/agent-client');
const bootGrant = require('../../desktop-worker/src/agent/boot-grant');

function reply(status, headers, body) {
  const h = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (k) => (h[String(k).toLowerCase()] === undefined ? null : h[String(k).toLowerCase()]) },
    json: async () => { if (body === undefined) throw new SyntaxError('Unexpected token < in JSON'); return body; },
  };
}
const challengeReply = () => reply(429, { 'cf-mitigated': 'challenge', server: 'cloudflare', 'content-type': 'text/html; charset=UTF-8' });

(async () => {
  try {
    // detection
    assert.strictEqual(isFirewallChallenge(challengeReply()), true, 'cf-mitigated header');
    assert.strictEqual(isFirewallChallenge(reply(403, { server: 'cloudflare', 'content-type': 'text/html' })), true, 'Cloudflare HTML block page');
    assert.strictEqual(isFirewallChallenge(reply(429, { 'content-type': 'application/json' }, { code: 'rate_limited' })), false, 'our own rate limit is JSON');
    assert.strictEqual(isFirewallChallenge(reply(401, { server: 'cloudflare', 'content-type': 'application/json' }, { error: 'x' })), false, 'a normal 401 through Cloudflare');
    assert.strictEqual(isFirewallChallenge(reply(502, { server: 'cloudflare', 'content-type': 'text/html' })), false, 'origin down is not a challenge');
    assert.strictEqual(isFirewallChallenge({}), false);

    // client: sign-in result carries the code and a message that names the fix
    const mk = (fetchImpl) => new AgentClient({ baseUrl: 'https://scraper.example.test', dataDir, fetchImpl, log: () => {} });
    let r = await mk(async () => challengeReply()).login('admin@example.com', 'pw');
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.code, 'firewall_challenge');
    assert.strictEqual(r.status, 429);
    assert.match(r.error, /Cloudflare/);
    assert.match(r.error, /\/api\/desktop\/\*/);

    // our own JSON rate limit is still a rate limit
    r = await mk(async () => reply(429, { 'content-type': 'application/json' }, { code: 'rate_limited', error: 'slow down' })).login('a@b.test', 'pw');
    assert.strictEqual(r.code, 'rate_limited');

    // auth service: firewall is reported as itself, not as rate_limited / invalid_credentials / unreachable
    const auth = require('../../desktop-worker/src/auth/auth-service');
    auth.setAgentClient({ login: async () => ({ ok: false, status: 429, code: 'firewall_challenge', error: 'blocked by firewall text' }) });
    let out = await auth.login('admin@example.com', 'pw');
    assert.deepStrictEqual({ success: out.success, code: out.code }, { success: false, code: 'firewall_challenge' });
    assert.match(out.error, /firewall/);

    auth.setAgentClient({ login: async () => ({ ok: false, status: 429, code: 'rate_limited', error: 'x' }) });
    out = await auth.login('admin@example.com', 'pw');
    assert.strictEqual(out.code, 'rate_limited');
    auth.setAgentClient({ login: async () => ({ ok: false, status: 401, code: 'invalid_credentials', error: 'x' }) });
    assert.strictEqual((await auth.login('admin@example.com', 'pw')).code, 'invalid_credentials');

    // unreachable server + the SHIPPED placeholder databaseUrl: friendly code, no localhost database attempt
    assert.ok(bootGrant.isPlaceholderDatabaseUrl(JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'desktop-worker', 'worker-config.example.json'), 'utf8')).databaseUrl),
      'the example config ships the placeholder database');
    const cwd = process.cwd();
    const cfgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fw-cfg-'));
    fs.copyFileSync(path.join(__dirname, '..', '..', 'desktop-worker', 'worker-config.example.json'), path.join(cfgDir, 'worker-config.json'));
    process.chdir(cfgDir);
    try {
      auth.setAgentClient({ login: async () => ({ ok: false, status: 0, code: 'server_error', error: 'fetch failed' }) });
      out = await auth.login('admin@example.com', 'pw');
      assert.strictEqual(out.code, 'unreachable', JSON.stringify(out));
      // a database the operator really pinned is still a legitimate fallback
      const pinned = JSON.parse(fs.readFileSync(path.join(cfgDir, 'worker-config.json'), 'utf8'));
      pinned.databaseUrl = 'postgresql://office:secret@db.example.test:5432/scraper';
      fs.writeFileSync(path.join(cfgDir, 'worker-config.json'), JSON.stringify(pinned));
      auth.setAgentClient({ login: async () => ({ ok: false, status: 0, code: 'server_error', error: 'fetch failed' }) });
      out = await auth.login('admin@example.com', 'pw');
      assert.notStrictEqual(out.code, 'unreachable', 'a pinned database keeps the direct fallback');
    } finally {
      process.chdir(cwd);
      fs.rmSync(cfgDir, { recursive: true, force: true });
    }

    console.log('Firewall challenge handling: OK');
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
})().then(() => process.exit(0), (err) => { console.error('66-firewall-challenge failed:', err && err.stack || err); process.exit(1); });
