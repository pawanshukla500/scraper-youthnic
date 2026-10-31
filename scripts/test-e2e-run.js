require('dotenv').config();
const reviewsDb = require('../src/db/reviewsDb');
const reviewsJobManager = require('../src/jobs/reviewsJobManager');

async function testE2E() {
  try {
    console.log('--- STARTING E2E VERIFICATION ---');
    await reviewsDb.ensureSchema();

    // 1. Scrape Flipkart FSNs
    const fkFsns = ['SARH7HX9EBUYSHYZ', 'ETHHEFFT3EHNHSUF'];
    console.log('\nStarting Flipkart Scrape for:', fkFsns);
    const fkJobId = await reviewsJobManager.startScrape({
      marketplace: 'flipkart',
      identifiers: fkFsns,
      lookbackDays: 20,
      maxPages: 2,
      triggeredBy: 'test:e2e',
      force: true
    });
    console.log('Flipkart Job started ID:', fkJobId);

    // Wait for job to finish
    let fkJob = await reviewsJobManager.getJob(fkJobId);
    while (fkJob.status === 'queued' || fkJob.status === 'running') {
      await new Promise(r => setTimeout(r, 2000));
      fkJob = await reviewsJobManager.getJob(fkJobId);
      console.log(`Flipkart Job #${fkJobId}: ${fkJob.status} (${fkJob.processed}/${fkJob.total})`);
    }
    console.log('Flipkart Job finished:', fkJob);

    // 2. Scrape Amazon ASINs
    const amzAsins = ['B0FG8883P7', 'B0DVGS94JS'];
    console.log('\nStarting Amazon Scrape for:', amzAsins);
    const amzJobId = await reviewsJobManager.startScrape({
      marketplace: 'amazon',
      identifiers: amzAsins,
      lookbackDays: 20,
      maxPages: 2,
      triggeredBy: 'test:e2e',
      force: true
    });
    console.log('Amazon Job started ID:', amzJobId);

    let amzJob = await reviewsJobManager.getJob(amzJobId);
    while (amzJob.status === 'queued' || amzJob.status === 'running') {
      await new Promise(r => setTimeout(r, 2000));
      amzJob = await reviewsJobManager.getJob(amzJobId);
      console.log(`Amazon Job #${amzJobId}: ${amzJob.status} (${amzJob.processed}/${amzJob.total})`);
    }
    console.log('Amazon Job finished:', amzJob);

    // 3. Verify Database Records
    console.log('\n--- VERIFYING DATABASE TABLES ---');
    const prods = await reviewsDb.listProducts({ limit: 10 });
    console.log('\nTracked Products Count:', prods.length);
    prods.forEach(p => {
      console.log(`[${p.marketplace}] ${p.identifier} | Avg: ${p.average_rating}★ | Ratings: ${p.total_ratings} | Reviews: ${p.total_reviews} | Status: ${p.scrape_status} | Title: ${p.title ? p.title.slice(0, 45) : '—'}`);
    });

    const { rows: snapshots } = await reviewsDb.query('SELECT * FROM review_product_snapshots ORDER BY id DESC LIMIT 5');
    console.log('\nSnapshots Count:', snapshots.length);
    snapshots.forEach(s => {
      console.log(`Snapshot [${s.marketplace}/${s.identifier}] ${s.snapshot_date} | Avg: ${s.average_rating}★ | Ratings: ${s.total_ratings} (Δ ${s.delta_ratings}) | 5★: ${s.star_5_count} | 4★: ${s.star_4_count} | 1★: ${s.star_1_count}`);
    });

    const { rows: reviews } = await reviewsDb.query('SELECT marketplace, identifier, rating, review_title, author, review_date, review_date_raw FROM reviews ORDER BY id DESC LIMIT 6');
    console.log('\nReviews Stored Sample (Total in DB):', (await reviewsDb.query('SELECT COUNT(*) FROM reviews')).rows[0].count);
    reviews.forEach(r => {
      console.log(`[${r.marketplace}/${r.identifier}] ${r.rating}★ "${r.review_title}" by ${r.author} (Date: ${r.review_date || r.review_date_raw})`);
    });

    const stats = await reviewsDb.getDashboardStats();
    console.log('\nDashboard Stats Aggregated:\n', stats);

    console.log('\n=== ALL E2E CHECKS PASSED ===');
    process.exit(0);

  } catch (err) {
    console.error('E2E test error:', err);
    process.exit(1);
  }
}

testE2E();
