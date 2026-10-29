# Hostinger KVM 2 (production target)

**Specs:** 2 vCPU · 8 GB RAM · 100 GB NVMe

The app auto-detects this class of host (`RAM ≥ 6 GB` and `≥ 2 CPUs`) and applies the **large-VPS** profile at boot.

## What the app does on KVM 2

| Setting | Value | Why |
|---------|-------|-----|
| `PRICE_WORKERS` | **4** | Parallel Chromium tabs (~300–500 MB each); fits in 8 GB |
| `PRICE_BATCH_SIZE` | 100 | Faster flush cycles |
| Offer cron | **09:00 IST** | Daily Seller Hub scrape |
| Price cron | **11:00 IST** | 2h gap after offers |
| Resume incomplete | every 10 min | Cap: 2 attempts per failed listing/day |
| Overlap | Allowed | Offer + price can run together if needed |

Small hosts (≤2 GB / 1 vCPU) still get the old safe profile (`PRICE_WORKERS=1`, hard block on overlap).

## Recommended `.env` on the VPS

```env
PRICE_WORKERS=4
PRICE_WORKERS_MAX=4
FORCE_PRICE_WORKERS=true
PRICE_BATCH_SIZE=100
PRICE_COMPLETE_ROUNDS=2
PRICE_MAX_LISTING_ATTEMPTS=2
DAILY_CRON_EXPR=0 9 * * *
PRICE_CRON_EXPR=0 11 * * *
DAILY_CRON_TZ=Asia/Kolkata
MIN_FREE_MB_OFFER=1200
MIN_FREE_MB_PRICE=1800
MIN_FREE_DISK_MB=4096
SCRAPER_HEADLESS=true
```

If these are empty, `src/utils/vps.js` fills them automatically on KVM 2-class RAM/CPU.

## After upgrading from a smaller plan

1. SSH in and confirm RAM/CPU:
   ```bash
   free -h && nproc
   ```
   Expect ~8 GB and 2 CPUs.
2. Update `.env` with the values above (or remove old `PRICE_WORKERS=1` so auto-profile applies).
3. Restart:
   ```bash
   sudo systemctl restart flipkart-scraper
   sudo journalctl -u flipkart-scraper -n 40 --no-pager
   ```
4. Look for log line: `Large-VPS profile active (4 price workers + 9AM/11AM schedule)`.

## Disk hygiene

- Chrome profiles unique per run, deleted on close
- Nightly job-log retention
- Keep free disk ≥ ~4 GB (`MIN_FREE_DISK_MB`)

## If Chromium still OOMs

1. Confirm only one heavy scrape is thrashing CPU (Amazon + Flipkart price together is heavy)
2. Temporarily set `PRICE_WORKERS=3`
3. Check swap: `swapon --show` (2 GB swap still helps spikes)
