'use strict';

/**
 * Helpers for integration tests that need the real web app running.
 *
 *   const { ensureTestDb, startWebServer, request } = require('../lib/test-server');
 *   const db = await ensureTestDb('agent_api');      // reuses DATABASE_URL from scripts/run-tests.js
 *   const web = await startWebServer({ env: {...} }); // child process, random port, healthz-gated
 *   const r = await request(web.baseUrl, 'POST', '/api/desktop/auth/login', { body });
 *   await web.stop(); await db.drop();
 */

const { spawn } = require('child_process');
const http = require('http');
const net = require('net');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');

/** Reuse the runner's throwaway database, or create (and later drop) our own when run standalone. */
async function ensureTestDb(name) {
  if (process.env.DATABASE_URL && process.env.TEST_DATABASE_URL) {
    return { url: process.env.DATABASE_URL, owned: false, drop: async () => {} };
  }
  const { createTestDatabase } = require('./test-db');
  const created = await createTestDatabase(name);
  process.env.DATABASE_URL = created.url;
  process.env.TEST_DATABASE_URL = created.url;
  return { url: created.url, owned: true, drop: created.drop };
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function httpRequest(urlString, { method = 'GET', headers = {}, body, timeoutMs = 20000 } = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(urlString);
    const req = http.request(
      { hostname: url.hostname, port: url.port, path: url.pathname + url.search, method, headers, timeout: timeoutMs },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          if (/json/i.test(res.headers['content-type'] || '')) {
            try {
              json = JSON.parse(text);
            } catch (_) {
              json = null;
            }
          }
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      }
    );
    req.on('timeout', () => req.destroy(new Error(`timeout calling ${urlString}`)));
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

/** JSON helper. `form` sends urlencoded. Returns {status, headers, json, text}. */
function request(baseUrl, method, pathname, { body, form, headers = {}, token, cookie } = {}) {
  const h = { ...headers };
  let payload;
  if (form) {
    payload = new URLSearchParams(form).toString();
    h['content-type'] = 'application/x-www-form-urlencoded';
  } else if (body !== undefined) {
    payload = JSON.stringify(body);
    h['content-type'] = 'application/json';
  }
  if (payload !== undefined) h['content-length'] = Buffer.byteLength(payload);
  if (token) h.authorization = `Bearer ${token}`;
  if (cookie) h.cookie = cookie;
  return httpRequest(baseUrl + pathname, { method, headers: h, body: payload });
}

function cookieFrom(res) {
  const raw = res.headers['set-cookie'] || [];
  return raw.map((c) => c.split(';')[0]).join('; ');
}

async function startWebServer({ env = {}, readyTimeoutMs = 60000, port: fixedPort = null } = {}) {
  const port = fixedPort || (await freePort());
  const child = spawn(process.execPath, [path.join(ROOT, 'src', 'index.js')], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      BIND_HOST: '127.0.0.1',
      NODE_ENV: 'test',
      LOCAL_DEV_SAFE_MODE: 'true', // no boot seeds/schedulers/resume; the test seeds what it needs
      ALLOW_INSECURE_DESKTOP_API: 'true',
      SESSION_SECRET: process.env.SESSION_SECRET || 'test-session-secret-0123456789abcdef',
      LOG_LEVEL: 'warn',
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (d) => (output += d));
  child.stderr.on('data', (d) => (output += d));
  let exited = false;
  child.on('exit', () => {
    exited = true;
  });

  const baseUrl = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + readyTimeoutMs;
  for (;;) {
    if (exited) throw new Error(`web server exited early:\n${output.slice(-2000)}`);
    try {
      const r = await httpRequest(`${baseUrl}/healthz`, { timeoutMs: 1500 });
      if (r.status === 200) break;
    } catch (_) {
      /* not up yet */
    }
    if (Date.now() > deadline) {
      child.kill('SIGKILL');
      throw new Error(`web server did not start:\n${output.slice(-2000)}`);
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  // healthz answers before listen finishes boot work in some modes; give routes a beat
  return {
    baseUrl,
    port,
    output: () => output,
    async stop() {
      if (exited) return;
      child.kill('SIGTERM');
      await new Promise((resolve) => {
        const t = setTimeout(() => {
          child.kill('SIGKILL');
          resolve();
        }, 4000);
        child.on('exit', () => {
          clearTimeout(t);
          resolve();
        });
      });
    },
  };
}

module.exports = { ensureTestDb, startWebServer, request, httpRequest, cookieFrom, freePort };
