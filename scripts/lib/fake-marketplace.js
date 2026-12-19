'use strict';

/**
 * Fake marketplace for desktop-agent tests (Protocol §9.5/§10): a loopback
 * HTTP server with a username/password form, a session cookie, and a
 * dashboard marker the fake adapter validates. Never touches a real
 * marketplace or a non-loopback network.
 */

const http = require('http');

async function startFakeMarketplace({ username = 'fake-user', password = 'fake-pass', port = 0 } = {}) {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const hasSession = /(?:^|;\s*)fake_session=1(?:;|$)/.test(req.headers.cookie || '');

    if (url.pathname === '/login' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(`<!doctype html><html><body>
        <h1>Fake Partner Login</h1>
        <form method="post" action="/auth">
          <label>Username <input name="username" type="text"></label>
          <label>Password <input name="password" type="password"></label>
          <button type="submit">Login</button>
        </form>
      </body></html>`);
      return;
    }
    if (url.pathname === '/auth' && req.method === 'POST') {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        const params = new URLSearchParams(body);
        if (params.get('username') === username && params.get('password') === password) {
          res.writeHead(302, { Location: '/dashboard', 'Set-Cookie': 'fake_session=1; Path=/; HttpOnly' });
          res.end();
        } else {
          res.writeHead(401, { 'Content-Type': 'text/html' });
          res.end('<html><body>Invalid credentials</body></html>');
        }
      });
      return;
    }
    if (url.pathname === '/dashboard') {
      if (!hasSession) {
        res.writeHead(302, { Location: '/login' });
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<!doctype html><html><body><div data-fake-auth="in">Dashboard</div><button>Logout</button></body></html>');
      return;
    }
    if (url.pathname === '/') {
      res.writeHead(302, { Location: hasSession ? '/dashboard' : '/login' });
      res.end();
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  const actualPort = server.address().port;
  return {
    url: `http://127.0.0.1:${actualPort}`,
    port: actualPort,
    username,
    password,
    close: () => new Promise((resolve) => {
      server.close(resolve);
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    }),
  };
}

module.exports = { startFakeMarketplace };
