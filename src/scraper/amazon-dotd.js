const { sheetsRequest, quoteSheetName } = require('../utils/googleSheets.js');
const { scrapeAsinDetails } = require('./amazon/pdp.js');
const { launchBrowser, closeBrowser } = require('./browser.js');

const sheetId = '1z-Ptvj1SVAoASp_0JNjwx_78iTnzqePBkYTjH4kYZ4k';
const sheetName = 'DOTD';

function indexToCol(index) {
  let col = '';
  while (index >= 0) {
    col = String.fromCharCode((index % 26) + 65) + col;
    index = Math.floor(index / 26) - 1;
  }
  return col;
}

const tierValue = (tier) => {
    tier = String(tier || '').toLowerCase();
    if(tier.includes('platinum')) return 1;
    if(tier.includes('gold')) return 2;
    if(tier.includes('silver')) return 3;
    return 4;
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

async function runDOTDScrape() {
    console.log("Fetching DOTD Sheet...");
    
    const range = `${quoteSheetName(sheetName)}!A:ZZ`;
    const encoded = `${encodeURIComponent(sheetId)}/values/${encodeURIComponent(range)}?majorDimension=ROWS`;
    let data;
    try {
        data = await sheetsRequest(encoded);
    } catch(e) {
        console.error("Failed to read Google Sheet:", e.message);
        return;
    }
    
    const rows = data.values || [];
    if (rows.length < 2) {
        console.log("No data found in sheet.");
        return;
    }

    const todayStr = new Date().toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: '2-digit' }).replace(/ /g, '-');
    
    let targetColIndex = rows[0].length;
    if (targetColIndex < 10) targetColIndex = 10; // min K (index 10)
    
    if (rows[0][targetColIndex - 1] === todayStr) {
        targetColIndex--; // reuse today's column if re-running
    }
    const targetColName = indexToCol(targetColIndex);
    console.log(`Target Column for today (${todayStr}) is ${targetColName}`);

    let jobs = [];
    for(let i=1; i<rows.length; i++) {
        const r = rows[i];
        const asin = String(r[3] || '').trim();
        const tier = String(r[5] || '').trim();
        if (asin && asin.length >= 8 && asin.length <= 12 && !asin.includes('N/A')) {
            jobs.push({
                rowIndex: i + 1,
                asin: asin,
                tier: tier
            });
        }
    }
    
    jobs.sort((a, b) => tierValue(a.tier) - tierValue(b.tier));
    console.log(`Found ${jobs.length} valid ASINs to scrape.`);

    // Initialize the column data to be uploaded
    const columnData = new Array(rows.length).fill(null).map(() => [""]);
    columnData[0] = [todayStr];
    
    // Attempt to fill in any existing data in the target column if we are resuming
    for(let i = 1; i < rows.length; i++) {
        if (rows[i] && rows[i][targetColIndex]) {
            columnData[i] = [rows[i][targetColIndex]];
        }
    }

    async function flushColumn() {
        const qs = new URLSearchParams({ valueInputOption: 'USER_ENTERED' });
        const updateUrl = `${encodeURIComponent(sheetId)}/values/DOTD!${targetColName}1:${targetColName}${rows.length}?${qs}`;
        await sheetsRequest(updateUrl, {
            method: 'PUT',
            body: { values: columnData }
        });
    }

    // Worker pool
    const numWorkers = 5;
    console.log(`Launching browser with ${numWorkers} pages...`);
    const browser = await launchBrowser();
    
    const pages = [];
    for (let i = 0; i < numWorkers; i++) {
        const page = await browser.newPage();
        await page.setViewport({ width: 1280, height: 800 });
        pages.push(page);
    }
    
    let jobIndex = 0;
    let completed = 0;
    
    async function worker(page, workerId) {
        while (jobIndex < jobs.length) {
            const job = jobs[jobIndex++];
            try {
                // Pause slightly to avoid sudden bursts
                await sleep(500 + Math.random() * 1000);
                
                const details = await scrapeAsinDetails(page, job.asin);
                const price = details && details.standard_price ? details.standard_price : '';
                
                columnData[job.rowIndex - 1] = [price.toString()];
                console.log(`[Worker ${workerId}] ${completed+1}/${jobs.length} | ASIN: ${job.asin} | Tier: ${job.tier} | Price: ${price || 'Not Found'}`);
            } catch (err) {
                console.error(`[Worker ${workerId}] ASIN ${job.asin} failed: ${err.message}`);
            }
            completed++;
            
            // Periodically flush
            if (completed % 20 === 0) {
                console.log(`Flushing progress to Google Sheets...`);
                await flushColumn().catch(e => console.error("Flush failed:", e.message));
            }
        }
    }
    
    try {
        await Promise.all(pages.map((p, i) => worker(p, i + 1)));
        console.log("All workers finished. Final flush...");
        await flushColumn();
    } finally {
        await closeBrowser(browser);
        console.log("Browser closed. DOTD Scrape complete!");
    }
}

if (require.main === module) {
    runDOTDScrape();
}

module.exports = { runDOTDScrape };
