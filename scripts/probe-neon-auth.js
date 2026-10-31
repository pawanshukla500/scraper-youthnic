'use strict';
const base = (
  process.env.NEON_AUTH_URL ||
  'https://ep-withered-rain-av72pqxa.neonauth.c-11.us-east-1.aws.neon.tech/neondb/auth'
).replace(/\/$/, '');

const body = JSON.stringify({
  email: 'returnorders@vbexports.co.in',
  password: 'Xchange4SCAPER$',
  name: 'Pawan Shukla',
});

async function hit(method, path) {
  const url = `${base}${path}`;
  try {
    const res = await fetch(url, {
      method,
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: method === 'GET' ? undefined : body,
    });
    const text = await res.text();
    console.log(`${method} ${path} -> ${res.status} ${text.slice(0, 160).replace(/\n/g, ' ')}`);
  } catch (err) {
    console.log(`${method} ${path} -> ERR ${err.message}`);
  }
}

(async () => {
  console.log('base', base);
  for (const p of [
    '',
    '/',
    '/ok',
    '/sign-up/email',
    '/sign-in/email',
    '/api/auth/sign-up/email',
    '/api/auth/sign-in/email',
    '/get-session',
    '/api/auth/get-session',
  ]) {
    await hit('POST', p);
  }
  for (const p of ['', '/', '/ok', '/api/auth/ok', '/get-session', '/api/auth/get-session']) {
    await hit('GET', p);
  }
})();
