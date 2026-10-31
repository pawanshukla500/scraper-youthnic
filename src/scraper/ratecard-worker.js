const { Pool } = require('pg');
const puppeteer = require('puppeteer-extra');
const StealthPlugin = require('puppeteer-extra-plugin-stealth');
const config = require('../config.js');
const { launchBrowser, closeBrowser, restoreSession } = require('./browser.js');

puppeteer.use(StealthPlugin());

const scapingtooPool = new Pool({ connectionString: config.offerDatabaseUrl });
const ratecardPool = new Pool({ connectionString: process.env.RATECARD_DATABASE_URL || process.env.DATABASE_URL || 'postgresql://postgres:postgres@localhost:5432/paymentapp' });

const wait = (ms) => new Promise(resolve => setTimeout(resolve, ms));

const VALID_FULFILLMENTS = new Set(['seller', 'fbf']);
const VALID_SECTIONS = new Set(['commission', 'fixed_fee', 'reverse_shipping_fee', 'collection_fee', 'pick_pack']);

/**
 * Validate and normalize a scraped fee table (array of row arrays).
 * Returns the cleaned table or null when there is nothing worth storing.
 */
function normalizeSectionTable(data) {
  if (!Array.isArray(data)) return null;
  const rows = data
    .filter((r) => Array.isArray(r))
    .map((r) =>
      r
        .filter((c) => ['string', 'number', 'boolean'].includes(typeof c))
        .map((c) => String(c).slice(0, 500))
        .slice(0, 50)
    )
    .filter((r) => r.length > 0)
    .slice(0, 500);
  return rows.length ? rows : null;
}

/**
 * Compare-and-skip upsert: unchanged fee tables are never rewritten.
 * Returns { status: 'inserted' | 'updated' | 'unchanged' | 'invalid', reason? }.
 */
async function upsertRateCard(pool, { fsn, fulfillment, section, rows }) {
  const clean = normalizeSectionTable(rows);
  if (!fsn || !VALID_FULFILLMENTS.has(fulfillment) || !VALID_SECTIONS.has(section) || !clean) {
    return { status: 'invalid', reason: 'missing fsn/fulfillment/section or empty table' };
  }
  const canonical = JSON.stringify(clean);
  const current = await pool.query(
    'SELECT rows_json FROM flipkart_rate_cards WHERE fsn = $1 AND fulfillment = $2 AND section = $3',
    [fsn, fulfillment, section]
  );
  if (current.rows.length && JSON.stringify(current.rows[0].rows_json) === canonical) {
    return { status: 'unchanged' };
  }
  await pool.query(
    `INSERT INTO flipkart_rate_cards (fsn, fulfillment, section, rows_json, scraped_at, updated_at)
     VALUES ($1, $2, $3, $4::jsonb, now(), now())
     ON CONFLICT (fsn, fulfillment, section) DO UPDATE SET
       rows_json = EXCLUDED.rows_json,
       scraped_at = now(),
       updated_at = now()`,
    [fsn, fulfillment, section, canonical]
  );
  return { status: current.rows.length ? 'updated' : 'inserted' };
}

async function storeSection(pool, fsn, fulfillment, section, data) {
  try {
    const outcome = await upsertRateCard(pool, { fsn, fulfillment, section, rows: data });
    console.log(`Rate card [${fsn}/${fulfillment}/${section}]: ${outcome.status}`);
    return outcome;
  } catch (e) {
    console.error(`Rate card store failed [${fsn}/${fulfillment}/${section}]:`, e.message);
    return { status: 'error', reason: e.message };
  }
}


async function getActiveSession() {
  const { rows } = await scapingtooPool.query('SELECT cookies_json, local_storage FROM seller_sessions ORDER BY updated_at DESC LIMIT 1');
  if(!rows.length) throw new Error("No active seller session found in database");
  return rows[0];
}

async function getUniqueFSNs() {
  const { rows } = await scapingtooPool.query('SELECT DISTINCT fsn FROM unique_listings WHERE fsn IS NOT NULL');
  return rows.map(r => r.fsn);
}

async function parseTable(page, containerSelector) {
    return page.evaluate((sel) => {
        const container = document.querySelector(sel);
        if (!container) return null;
        const tables = Array.from(container.querySelectorAll('table'));
        const result = [];
        for (let table of tables) {
            const rows = Array.from(table.querySelectorAll('tr'));
            const tableData = [];
            for (let row of rows) {
                const cols = Array.from(row.querySelectorAll('th, td')).map(col => col.innerText.trim());
                tableData.push(cols);
            }
            result.push(tableData);
        }
        return result;
    }, containerSelector);
}

async function processFSN(page, fsn, deps = {}) {
    const storePool = deps.pool || scapingtooPool;
    console.log(`\n--- Processing FSN: ${fsn} ---`);
    await page.goto('https://seller.flipkart.com/index.html#dashboard/payments/rate-card', { waitUntil: 'networkidle2', timeout: 60000 });
    await wait(3000);
    
    // 1. Search for FSN
    const inputSelector = 'input[placeholder="Search Product vertical or FSN"]';
    try {
        await page.waitForSelector(inputSelector, { timeout: 10000 });
        await page.type(inputSelector, fsn, { delay: 100 });
        await wait(3000);
        
        await page.keyboard.press('ArrowDown');
        await page.keyboard.press('Enter');
        await wait(2000);
        
        // 2. Default: Seller Fulfillment. Click Get Rate Card
        let clicked = await page.evaluate(() => {
            const btns = Array.from(document.querySelectorAll('button'));
            const target = btns.find(b => b.innerText.includes('Get Rate Card'));
            if (target && !target.disabled) {
                target.click();
                return true;
            }
            return false;
        });
        
        if (!clicked) {
            console.log(`Skipping ${fsn}: Get Rate Card button disabled or not found.`);
            return;
        }
        
        console.log(`Clicked Get Rate Card (Seller Fulfillment). Waiting for results...`);
        await wait(5000); // wait for modal to load
        
        // 3. Extract standard fees
        const commissionData = await parseTable(page, '#commission');
        const fixedFeeData = await parseTable(page, '#fixedFee');
        const reverseShippingData = await parseTable(page, '#reverseShippingFee');
        const collectionFeeData = await parseTable(page, '#collectionFee');
        
        console.log('Commission Data:', JSON.stringify(commissionData));
        await storeSection(storePool, fsn, 'seller', 'commission', commissionData);
        await storeSection(storePool, fsn, 'seller', 'fixed_fee', fixedFeeData);
        await storeSection(storePool, fsn, 'seller', 'reverse_shipping_fee', reverseShippingData);
        await storeSection(storePool, fsn, 'seller', 'collection_fee', collectionFeeData);
        console.log('Fixed Fee Data:', JSON.stringify(fixedFeeData));
        
        // 4. Close Modal
        await page.keyboard.press('Escape');
        await wait(2000);
        
        // 5. Change Fulfillment to FBF
        console.log(`Switching to Flipkart Fulfillment (FBF)...`);
        await page.evaluate(() => {
            const dropdowns = Array.from(document.querySelectorAll('.content-single-select'));
            for(let dd of dropdowns) {
                if(dd.innerText.includes('Seller Fulfillment')) {
                    dd.click(); // open dropdown
                }
            }
        });
        await wait(1000);
        await page.evaluate(() => {
            const options = Array.from(document.querySelectorAll('li, div, span'));
            const fbf = options.find(o => o.innerText === 'Flipkart Fulfillment' || o.innerText === 'FBF');
            if(fbf) fbf.click();
        });
        await wait(2000);
        
        // 6. Click Get Rate Card again
        clicked = await page.evaluate(() => {
            const btns = Array.from(document.querySelectorAll('button'));
            const target = btns.find(b => b.innerText.includes('Get Rate Card'));
            if (target && !target.disabled) {
                target.click();
                return true;
            }
            return false;
        });
        
        if(clicked) {
            console.log(`Clicked Get Rate Card (FBF). Waiting for Pick & Pack...`);
            await wait(5000);
            
            // Extract Pick & Pack
            const pickPackData = await page.evaluate(() => {
                // Look through tabs and find the table matching Pick & Pack
                // Since the modal is rendered, we just grab all tables and find one with 'Pick'
                const tables = Array.from(document.querySelectorAll('table'));
                for(let table of tables) {
                    const text = table.innerText;
                    if(text.includes('0kg') && text.includes('Local') && text.includes('Zonal')) {
                        return Array.from(table.querySelectorAll('tr')).map(row => 
                            Array.from(row.querySelectorAll('th, td')).map(col => col.innerText.trim())
                        );
                    }
                }
                return null;
            });
            console.log('Pick & Pack Data:', JSON.stringify(pickPackData));
            await storeSection(storePool, fsn, 'fbf', 'pick_pack', pickPackData);
            
            await page.keyboard.press('Escape');
        }

    } catch(e) {
        console.error(`Error processing FSN ${fsn}:`, e.message);
    }
}

async function runWorker() {
    console.log('Starting Rate Card Scraper Worker...');
    let browser;
    try {
        const session = await getActiveSession();
        const fsns = await getUniqueFSNs();
        console.log(`Found ${fsns.length} unique FSNs to process.`);
        
        browser = await launchBrowser({ headlessOverride: true });
        const page = await browser.newPage();
        await page.setViewport({ width: 1366, height: 900 });
        
        await restoreSession(page, session);
        
        for (const fsn of fsns) {
            await processFSN(page, fsn);
            await wait(2000);
        }
        
    } catch(e) {
        console.error('Fatal Error in Worker:', e);
    } finally {
        if(browser) await closeBrowser(browser);
        await scapingtooPool.end();
        await ratecardPool.end();
        console.log('Worker finished.');
    }
}

if (require.main === module) {
    runWorker();
}

module.exports = { runWorker, processFSN, normalizeSectionTable, upsertRateCard };
