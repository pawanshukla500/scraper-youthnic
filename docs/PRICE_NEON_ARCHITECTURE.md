# Dual-database price scrape architecture

## Why

Price scraping ~10k Flipkart listings takes hours. The office Postgres may be offline overnight.
Neon stays online 24/7, so the droplet can scrape after 4 PM IST into Neon, then copy rows to
office Postgres whenever it comes back online.

## Databases

| Role | Env var | Stores |
|------|---------|--------|
| Office / local | `DATABASE_URL` | Offers, users, settings, Mailgun prefs, synced price copy |
| Neon (always-on) | `PRICE_DATABASE_URL` | `unique_listings`, `listing_selling_prices`, `price_scrape_jobs`, logs |

If `PRICE_DATABASE_URL` is unset, price scrape falls back to `DATABASE_URL` (legacy single-DB).

## Flow

```mermaid
flowchart LR
  subgraph day [Daytime]
    Offers[Offer scrape 11 AM] --> Office[(Office Postgres)]
    Office -->|catalog sync| Neon[(Neon Postgres)]
  end
  subgraph night [Overnight]
    Cron[4 PM price cron] --> Neon
    Neon -->|scrape prices| Flipkart[Flipkart.com]
  end
  subgraph sync [When office is online]
    Neon -->|every 15 min + after job| Office
  end
```

1. **Catalog → Neon** — After offer scrape / before price scrape / every 15 min: push `unique_listings` from office → Neon.
2. **Scrape → Neon** — 4 PM cron writes all selling prices + job logs to Neon (works if office is offline).
3. **Prices → office** — After each price job and every 15 min: upsert new/changed `listing_selling_prices` from Neon → office.

## UI

Price pages (`/prices/*`, live scrape, exports, monitor price logs) read from Neon so you see overnight progress immediately.

## Throughput knobs

| Env | Default | Effect |
|-----|---------|--------|
| `PRICE_WORKERS` | `2` | Parallel Chromium pages (max 2 on 2GB droplet) |
| `PRICE_WORKER_PAUSE_MS_MIN/MAX` | `450` / `900` | Delay between listings |
| `PRICE_NAV_SETTLE_MS` | `350` | Wait after navigation |
| `PRICE_BROWSER_RECYCLE_EVERY` | `60` | Restart Chromium every N navigations |

Do not run offer + price scrapes at the same time on a 2GB droplet.

## Manual sync

```http
POST /api/price-db/sync
```

(Requires admin / scraper API key.)
