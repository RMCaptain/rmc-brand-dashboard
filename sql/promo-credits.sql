-- Brand promo credits (Mike, 2026-12-03). Brands reimburse RMC for event
-- discounts (Black Friday, Cyber Monday, Prime Day...) plus the event's own
-- fees, as a deduction on the next due invoice. The deal terms are
-- negotiated per brand (promo_credit_rules); each event drafts a claim from
-- real sales (promo_credit_events) and its credit is allocated per ASIN per
-- event day (promo_credit_daily) so it lands in margin on the days the
-- discount was given, not the day the invoice is paid. Idempotent.

CREATE TABLE IF NOT EXISTS promo_credit_rules (
  brand_id      text PRIMARY KEY,
  discount_pct  numeric NOT NULL DEFAULT 100,   -- share of the discount the brand covers
  fees_covered  boolean NOT NULL DEFAULT true,  -- brand also covers the event's fees
  notes         text,
  updated_by    text,
  updated_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS promo_credit_events (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  brand_id       text NOT NULL,
  mp_id          text NOT NULL,
  currency       text NOT NULL,
  name           text NOT NULL,
  start_date     date NOT NULL,
  end_date       date NOT NULL,
  baseline_days  integer NOT NULL DEFAULT 14,
  baseline_from  date,                          -- normal-price window; null = baseline_days before start
  baseline_to    date,
  discount_pct   numeric NOT NULL DEFAULT 100,  -- copied from the brand rule, editable per event
  fees_covered   boolean NOT NULL DEFAULT true,
  event_fees     numeric NOT NULL DEFAULT 0,    -- deal / coupon fees, native currency, entered by hand
  cap            numeric,                       -- optional max credit for the event
  base_overrides jsonb NOT NULL DEFAULT '{}'::jsonb,  -- asin -> normal price (native)
  excluded_asins jsonb NOT NULL DEFAULT '[]'::jsonb,
  lines          jsonb NOT NULL DEFAULT '[]'::jsonb,  -- per-ASIN draft snapshot
  draft_total    numeric,
  status         text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'claimed', 'deducted')),
  actual_amount  numeric,                       -- what the brand actually deducted
  invoice_ref    text,
  notes          text,
  computed_at    timestamptz,
  created_by     text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  CHECK (end_date >= start_date)
);
ALTER TABLE promo_credit_events ADD COLUMN IF NOT EXISTS baseline_from date;
ALTER TABLE promo_credit_events ADD COLUMN IF NOT EXISTS baseline_to   date;
-- v2 (Mike, 2026-12-03): scope (entire catalog or picked ASINs), per-ASIN
-- coverage %, Amazon deal fees (% of deal sales, daily base x days, flat per
-- event — each with its own brand-covers switch), and the three
-- confirmations a claim needs before it can be sent.
ALTER TABLE promo_credit_events ADD COLUMN IF NOT EXISTS scope text NOT NULL DEFAULT 'catalog';
ALTER TABLE promo_credit_events ADD COLUMN IF NOT EXISTS asins jsonb NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE promo_credit_events ADD COLUMN IF NOT EXISTS asin_pct jsonb NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE promo_credit_events ADD COLUMN IF NOT EXISTS fee_pct numeric NOT NULL DEFAULT 0;
ALTER TABLE promo_credit_events ADD COLUMN IF NOT EXISTS fee_pct_covered boolean NOT NULL DEFAULT true;
ALTER TABLE promo_credit_events ADD COLUMN IF NOT EXISTS fee_daily numeric NOT NULL DEFAULT 0;
ALTER TABLE promo_credit_events ADD COLUMN IF NOT EXISTS fee_days integer;
ALTER TABLE promo_credit_events ADD COLUMN IF NOT EXISTS totals jsonb;
ALTER TABLE promo_credit_events ADD COLUMN IF NOT EXISTS dates_confirmed_by text;
ALTER TABLE promo_credit_events ADD COLUMN IF NOT EXISTS dates_confirmed_at timestamptz;
ALTER TABLE promo_credit_events ADD COLUMN IF NOT EXISTS pct_confirmed_by text;
ALTER TABLE promo_credit_events ADD COLUMN IF NOT EXISTS pct_confirmed_at timestamptz;
ALTER TABLE promo_credit_events ADD COLUMN IF NOT EXISTS fees_confirmed_by text;
ALTER TABLE promo_credit_events ADD COLUMN IF NOT EXISTS fees_confirmed_at timestamptz;
ALTER TABLE promo_credit_rules  ADD COLUMN IF NOT EXISTS fee_pct_covered boolean NOT NULL DEFAULT true;
CREATE INDEX IF NOT EXISTS promo_credit_events_brand_idx ON promo_credit_events (brand_id, start_date);

CREATE TABLE IF NOT EXISTS promo_credit_daily (
  event_id   uuid NOT NULL REFERENCES promo_credit_events(id) ON DELETE CASCADE,
  date       date NOT NULL,
  asin       text NOT NULL,
  mp_id      text NOT NULL,
  brand_id   text NOT NULL,
  currency   text NOT NULL,
  amount     numeric NOT NULL,
  estimated  boolean NOT NULL DEFAULT true,     -- false once the brand's deduction is confirmed
  PRIMARY KEY (event_id, date, asin)
);
ALTER TABLE promo_credit_daily ADD COLUMN IF NOT EXISTS fee_cost numeric NOT NULL DEFAULT 0;   -- Amazon deal fees booked on this ASIN-day
CREATE INDEX IF NOT EXISTS promo_credit_daily_date_idx ON promo_credit_daily (date);

ALTER TABLE promo_credit_rules  ENABLE ROW LEVEL SECURITY;
ALTER TABLE promo_credit_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE promo_credit_daily  ENABLE ROW LEVEL SECURITY;

SELECT (SELECT count(*) FROM promo_credit_rules) AS rules,
       (SELECT count(*) FROM promo_credit_events) AS events,
       (SELECT count(*) FROM promo_credit_daily) AS daily_rows;
