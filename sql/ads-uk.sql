-- UK (and any non-North-America) Amazon Ads (Mike, 2026-12-15). Idempotent.
--
-- ads_credentials: logins saved by the admin page "Connect UK Ads" flow
-- (Login with Amazon code grant). Service-key only (RLS on, no policies);
-- the app never returns refresh_token to a browser or the connector.
CREATE TABLE IF NOT EXISTS ads_credentials (
  region        text PRIMARY KEY,                -- 'eu' (UK), 'fe'…
  refresh_token text NOT NULL,
  profiles      jsonb NOT NULL DEFAULT '{}'::jsonb,   -- marketplace code -> profile id
  seen_profiles jsonb NOT NULL DEFAULT '[]'::jsonb,   -- what the login can see (no secrets)
  connected_by  text,
  connected_at  timestamptz NOT NULL DEFAULT now(),
  last_error    text,
  updated_at    timestamptz NOT NULL DEFAULT now()
);

-- Sponsored Brands / Display per marketplace in native currency. The wide
-- daily_brand_ads table only has CAD/USD columns (CA/US); every other
-- marketplace lands here. Sponsored Products per ASIN goes to
-- daily_metrics_mp (ad_spend, ad_attributed_sales, ad_clicks…).
CREATE TABLE IF NOT EXISTS daily_brand_ads_mp (
  date        date NOT NULL,
  mp_id       text NOT NULL,
  brand_id    text NOT NULL,
  ad_product  text NOT NULL,                     -- SB | SD
  currency    text NOT NULL,
  spend       numeric NOT NULL DEFAULT 0,
  sales       numeric NOT NULL DEFAULT 0,
  clicks      integer NOT NULL DEFAULT 0,
  impressions integer NOT NULL DEFAULT 0,
  orders      integer NOT NULL DEFAULT 0,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (date, mp_id, brand_id, ad_product)
);
CREATE INDEX IF NOT EXISTS daily_brand_ads_mp_date_idx ON daily_brand_ads_mp (date);

-- 7-day attribution per marketplace (what sellers see in the Ads console;
-- the PPC page uses it). Only the UK writer fills these today; CA/US keep
-- their 7d numbers on the wide daily_metrics table.
ALTER TABLE daily_metrics_mp ADD COLUMN IF NOT EXISTS ad_attributed_sales_7d numeric;
ALTER TABLE daily_metrics_mp ADD COLUMN IF NOT EXISTS ad_orders_7d integer;

-- The two ads tables only accepted profile CA/US (MARKETPLACE-EXPANSION-PLAN
-- Phase 1; Mike approved lifting it 2026-12-15). Widens what INSERTs may
-- carry; no data changes.
ALTER TABLE IF EXISTS ads_search_terms      DROP CONSTRAINT IF EXISTS ads_search_terms_profile_check;
ALTER TABLE IF EXISTS ads_campaign_snapshot DROP CONSTRAINT IF EXISTS ads_campaign_snapshot_profile_check;

ALTER TABLE ads_credentials    ENABLE ROW LEVEL SECURITY;
ALTER TABLE daily_brand_ads_mp ENABLE ROW LEVEL SECURITY;

SELECT (SELECT count(*) FROM ads_credentials) AS ads_logins,
       (SELECT count(*) FROM daily_brand_ads_mp) AS brand_ads_mp_rows;
