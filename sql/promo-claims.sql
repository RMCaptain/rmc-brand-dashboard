-- Brand promo claims (Mike, 2026-12-10). Replaces the promo-credit
-- calculator (promo_credit_* tables, kept but unused): the claim is worked
-- out elsewhere (a Claude chat builds the reconciliation sent to the brand)
-- and logged here as totals: per marketplace, the discount owed and the deal
-- fees, over one or more event date ranges. Counted in margin once claimed;
-- spread over the brand's sales per ASIN per event day (promo_claim_daily).
-- Walmart and other non-Amazon channels are tracked outside the app.
-- Idempotent.

CREATE TABLE IF NOT EXISTS promo_claims (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  brand_id      text NOT NULL,
  name          text NOT NULL,
  currency      text NOT NULL DEFAULT 'CAD',     -- the claim / invoice currency
  periods       jsonb NOT NULL DEFAULT '[]'::jsonb,  -- [{label, start, end}]
  lines         jsonb NOT NULL DEFAULT '[]'::jsonb,  -- [{mp, period, discount, fees, fx}]
  total         numeric NOT NULL DEFAULT 0,      -- discount + fees + other_amount, claim currency
  status        text NOT NULL DEFAULT 'claimed' CHECK (status IN ('draft', 'claimed', 'deducted')),
  actual_amount numeric,                         -- what the brand actually deducted, claim currency
  invoice_ref   text,
  notes         text,
  link          text,                            -- the claim document (Drive, etc.)
  allocation    jsonb,                           -- per-line summary of the last spread
  created_by    text,
  updated_by    text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);
-- Non-Amazon part of the claim (Walmart...): in the total and the deduction
-- match, never in margin (Mike, 2026-12-10).
ALTER TABLE promo_claims ADD COLUMN IF NOT EXISTS other_amount numeric NOT NULL DEFAULT 0;
ALTER TABLE promo_claims ADD COLUMN IF NOT EXISTS other_note   text;
CREATE INDEX IF NOT EXISTS promo_claims_brand_idx ON promo_claims (brand_id);

CREATE TABLE IF NOT EXISTS promo_claim_daily (
  claim_id   uuid NOT NULL REFERENCES promo_claims(id) ON DELETE CASCADE,
  date       date NOT NULL,
  asin       text NOT NULL,
  mp_id      text NOT NULL,
  brand_id   text NOT NULL,
  currency   text NOT NULL,                      -- marketplace native currency
  amount     numeric NOT NULL DEFAULT 0,         -- credit (discount + covered fees), native
  fee_cost   numeric NOT NULL DEFAULT 0,         -- Amazon deal fees booked as a cost, native
  estimated  boolean NOT NULL DEFAULT false,
  PRIMARY KEY (claim_id, date, asin, mp_id)
);
CREATE INDEX IF NOT EXISTS promo_claim_daily_date_idx ON promo_claim_daily (date);

ALTER TABLE promo_claims      ENABLE ROW LEVEL SECURITY;
ALTER TABLE promo_claim_daily ENABLE ROW LEVEL SECURITY;

SELECT (SELECT count(*) FROM promo_claims) AS claims,
       (SELECT count(*) FROM promo_claim_daily) AS daily_rows;
