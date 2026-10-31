-- Browse helpers for price data / failures pages
CREATE INDEX IF NOT EXISTS idx_listing_prices_date_status
  ON listing_selling_prices (price_date DESC, status);
