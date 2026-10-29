# Dual-database offer scrape architecture

## Why

Offer scrapes can take a long time. Office Postgres may be offline.
Neon stays online 24/7, so the droplet writes offer results to Neon, then copies
them to office Postgres whenever it is reachable.

## Databases

| Role | Env var | Stores |
|------|---------|--------|
| Office | `DATABASE_URL` | Users, settings, Mailgun prefs, synced offer copy |
| Neon | `PRICE_DATABASE_URL` (or `OFFER_DATABASE_URL`) | Offers, listings, eligibility, scrape jobs/logs, sessions, unique catalog, selling prices |

`OFFER_DATABASE_URL` defaults to `PRICE_DATABASE_URL` (same Neon project).

## Flow

1. **Scrape → Neon** — 11 AM cron / UI starts offer job; all writes go to Neon.
2. **After each offer** — CSV deleted from disk (no leftover downloads).
3. **After job + every 15 min** — Neon → office upsert (jobs, offers, listings, eligibility, first-seen, catalog).
4. **Bootstrap** — If Neon offers are empty, seed from office when office is online.

## Manual sync

```http
POST /api/offer-db/sync
POST /api/price-db/sync
```
