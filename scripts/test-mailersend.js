'use strict';

const assert = require('assert');

process.env.DATABASE_URL ||= 'postgresql://test:test@127.0.0.1:5432/test';
process.env.FLIPKART_EMAIL ||= 'test@example.com';
process.env.FLIPKART_PASSWORD ||= 'test-password';
process.env.RESEND_API_KEY = 'test-resend-token';
process.env.RESEND_API_BASE = 'https://api.resend.test';
process.env.RESEND_FROM = 'Scraper Alerts <fk_Scaper@youthnic.shop>';
process.env.EMAIL_PROVIDER = 'resend';
process.env.EMAIL_DELIVERY_LOG_ENABLED = 'false';
delete process.env.MAILERSEND_API_TOKEN;
delete process.env.MAILERSEND_API_KEY;
delete process.env.MAILGUN_API_KEY;

const { parseMailbox, sendEmail, sendResend } = require('../src/utils/notify');
const db = require('../src/db');

async function main() {
  assert.deepStrictEqual(parseMailbox('Scraper Alerts <fk_Scaper@youthnic.shop>'), {
    email: 'fk_Scaper@youthnic.shop',
    name: 'Scraper Alerts',
  });

  let request;
  global.fetch = async (url, options) => {
    request = { url, options };
    return {
      ok: true,
      status: 200,
      headers: { get: () => null },
      text: async () => JSON.stringify({ id: 'resend-message-id' }),
    };
  };

  const sent = await sendResend({
    to: 'one@example.com, two@example.com',
    cc: ['copy@example.com'],
    bcc: 'audit@example.com',
    subject: 'Resend transport test',
    text: 'Plain body',
    html: '<strong>HTML body</strong>',
    attachments: [{ filename: 'report.xlsx', content: Buffer.from('xlsx-bytes') }],
  });

  assert.strictEqual(sent, true);
  assert.strictEqual(request.url, 'https://api.resend.test/emails');
  assert.strictEqual(request.options.method, 'POST');
  assert.strictEqual(request.options.headers.Authorization, 'Bearer test-resend-token');
  assert.strictEqual(request.options.headers['Content-Type'], 'application/json');
  assert.strictEqual(request.options.headers['User-Agent'], 'flipkart-scraper/1.0');

  const body = JSON.parse(request.options.body);
  assert.strictEqual(body.from, 'Scraper Alerts <fk_Scaper@youthnic.shop>');
  assert.deepStrictEqual(body.to, [
    'one@example.com',
    'two@example.com',
  ]);
  assert.deepStrictEqual(body.cc, ['copy@example.com']);
  assert.deepStrictEqual(body.bcc, ['audit@example.com']);
  assert.deepStrictEqual(body.attachments, [
    {
      content: Buffer.from('xlsx-bytes').toString('base64'),
      filename: 'report.xlsx',
    },
  ]);

  let fallbackUrl;
  delete process.env.RESEND_API_KEY;
  process.env.EMAIL_PROVIDER = 'mailgun';
  process.env.MAILGUN_API_KEY = 'legacy-test-key';
  process.env.MAILGUN_DOMAIN = 'youthnic.shop';
  process.env.MAILGUN_API_BASE = 'https://api.mailgun.test';
  global.fetch = async (url) => {
    fallbackUrl = url;
    return { ok: true, status: 200, text: async () => '' };
  };
  assert.strictEqual(
    await sendEmail({ to: ['one@example.com'], subject: 'Fallback test', text: 'Body' }),
    true
  );
  assert.strictEqual(fallbackUrl, 'https://api.mailgun.test/v3/youthnic.shop/messages');

  console.log('Resend transport + attachment + Mailgun fallback: OK');
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await db.pool.end().catch(() => null);
  });
