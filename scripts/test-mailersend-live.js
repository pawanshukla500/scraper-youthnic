'use strict';

require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });

if (process.env.EMAIL_LIVE_TEST !== '1' && process.env.MAILERSEND_LIVE_TEST !== '1') {
  console.error('Set EMAIL_LIVE_TEST=1 to send a real validation email.');
  process.exit(2);
}

const { sendEmail, parseEmailList } = require('../src/utils/notify');

function maskEmail(email) {
  const [local, domain = ''] = String(email).split('@');
  return `${local.slice(0, 2)}***@${domain}`;
}

function usable(email) {
  return /@/.test(email) && !/@(?:flipkart\.local|example\.(?:com|org|net))$/i.test(email);
}

(async () => {
  const candidates = [
    ...parseEmailList(process.env.EMAIL_TEST_TO),
    ...parseEmailList(process.env.MAILERSEND_TEST_TO),
    'returnorders@vbexports.co.in',
  ].filter(usable);
  const to = candidates.find((email, index) => candidates.indexOf(email) === index);
  if (!to) throw new Error('No non-placeholder production recipient is configured');

  const provider = String(process.env.EMAIL_PROVIDER || 'auto').trim().toLowerCase();
  console.log(`Sending live ${provider} validation to ${maskEmail(to)}`);
  const sent = await sendEmail({
    kind: 'EMAIL_PROVIDER_TEST',
    to: [to],
    subject: 'Scraper - Email provider production test',
    text: `${provider} is connected successfully to the production Scraper application.`,
    html: `<div style="font-family:Segoe UI,Arial,sans-serif"><h2>Email provider connected</h2><p>${provider} is connected successfully to the production Scraper application.</p><p>This is a one-time migration test.</p></div>`,
  });
  console.log(`EMAIL_LIVE_TEST=${sent ? 'accepted' : 'failed'}`);
  process.exit(sent ? 0 : 1);
})().catch((error) => {
  console.error(`EMAIL_LIVE_TEST_ERROR=${error.message}`);
  process.exit(1);
});
