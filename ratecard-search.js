const { Pool } = require('pg');
const { launchBrowser, closeBrowser, restoreSession } = require('./src/scraper/browser.js');
const fs = require('fs');
const config = require('./src/config.js');

async function run() {
  const pool = new Pool({ connectionString: config.offerDatabaseUrl });
  const { rows } = await pool.query('SELECT cookies_json, local_storage FROM seller_sessions ORDER BY updated_at DESC LIMIT 1');
  if(!rows.length) process.exit(1);
  const session = rows[0];

  const browser = await launchBrowser({ headlessOverride: true });
  const page = await browser.newPage();
  await page.setViewport({ width: 1366, height: 900 });

  try {
    await restoreSession(page, session);
    await page.goto('https://seller.flipkart.com/index.html#dashboard/payments/rate-card', { waitUntil: 'networkidle2', timeout: 60000 });
    await new Promise(r => setTimeout(r, 5000));
    
    console.log('Typing into search box...');
    const inputSelector = 'input[placeholder="Search Product vertical or FSN"]';
    await page.waitForSelector(inputSelector);
    await page.type(inputSelector, 'Sari', { delay: 100 });
    await new Promise(r => setTimeout(r, 4000));
    
    // Instead of blind ArrowDown, let's try to click the dropdown item
    await page.evaluate(() => {
        // Look for div with text "Sari" or similar dropdown
        const items = Array.from(document.querySelectorAll('div, span, li')).filter(el => {
           return el.innerText && el.innerText.trim() === 'Sari' && el.childElementCount === 0;
        });
        if(items.length > 0) {
            items[0].click();
        } else {
            // fallback
            const fallback = Array.from(document.querySelectorAll('div')).find(d => d.innerText.includes('Sari ('));
            if(fallback) fallback.click();
        }
    });
    
    await new Promise(r => setTimeout(r, 2000));
    // Let's fallback to ArrowDown just in case
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Enter');
    await new Promise(r => setTimeout(r, 2000));

    console.log('Clicking Get Rate Card...');
    const clicked = await page.evaluate(() => {
        const btns = Array.from(document.querySelectorAll('button'));
        const target = btns.find(b => b.innerText.includes('Get Rate Card'));
        if (target && !target.disabled && !target.hasAttribute('disabled')) {
            target.click();
            return true;
        }
        return false;
    });
    
    if(clicked) {
        console.log('Clicked! Waiting for results to load...');
        await new Promise(r => setTimeout(r, 6000));
        const html = await page.content();
        fs.writeFileSync('ratecard_results.html', html);
        console.log('Saved ratecard_results');
    } else {
        console.log('Get Rate Card button not found or still disabled');
        const html = await page.content();
        fs.writeFileSync('ratecard_results_failed.html', html);
    }

  } catch (err) {
    console.error('Error:', err);
  } finally {
    await closeBrowser(browser);
    pool.end();
  }
}
run();
