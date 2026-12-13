-- Add AUD (Australian dollar) to the supported currency set, so an invoice
-- can be issued in it. Riksbanken publishes a daily rate for it (series
-- SEKAUDPMI, in SEK per one AUD), so the SEK value of the sale is worked out
-- like for the other foreign currencies. The TypeScript side reads the same
-- set from CURRENCIES in src/types/index.ts.
-- pg-test: tests/pg/invoice-payee-every-currency.pg.test.ts
--
-- invoice_payee_defaults.currency references public.currencies, so the new
-- row is a payee currency at once. The keys of
-- company_settings.invoice_payment_accounts are a CHECK, which cannot read a
-- table (20261203103100), so its list gets the code here. No row changes: the
-- constraint only widens. It is added NOT VALID (no scan under the strong
-- lock; company_settings is read on every page) and 20261213114600 validates
-- it under the weaker one.

SELECT set_config('lock_timeout', '5s', true);

INSERT INTO public.currencies (code, name, sort_order) VALUES
  ('AUD', 'Australian dollar', 90)
ON CONFLICT (code) DO NOTHING;

-- Replaced only while it still lacks AUD, so a replay of this file after
-- 20261213114600 leaves the validated constraint as it is.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'company_settings_invoice_payment_account_currencies'
      AND conrelid = 'public.company_settings'::regclass
      AND pg_get_constraintdef(oid) LIKE '%''AUD''%'
  ) THEN
    ALTER TABLE public.company_settings
      DROP CONSTRAINT IF EXISTS company_settings_invoice_payment_account_currencies;
    ALTER TABLE public.company_settings
      ADD CONSTRAINT company_settings_invoice_payment_account_currencies
      CHECK (
        invoice_payment_accounts - ARRAY['SEK', 'EUR', 'USD', 'GBP', 'NOK', 'DKK', 'CHF', 'CAD', 'AUD']::text[]
        = '{}'::jsonb
      )
      NOT VALID;
  END IF;
END
$$;

NOTIFY pgrst, 'reload schema';
