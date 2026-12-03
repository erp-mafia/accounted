-- Every supported currency can have an invoice payee account.
-- pg-test: tests/pg/invoice-payee-every-currency.pg.test.ts
--
-- CHF (20260916160000) and CAD (20261006122000) were added to
-- public.currencies and to CURRENCIES in src/types/index.ts, and the payee
-- settings offer every one of them (INVOICE_PAYMENT_ACCOUNT_CURRENCIES), but
-- two constraints from before still named the first six codes:
--
--   * invoice_payee_defaults_currency_check (20260904010000): choosing the
--     payee account for CHF or CAD failed on the insert, and the settings
--     page answered 500.
--   * company_settings_invoice_payment_account_currencies (20260722191000):
--     the map the mirror trigger writes from those defaults (and the legacy
--     settings writers) refused a CHF or CAD key the same way.
--
-- invoice_payee_defaults.currency now references public.currencies, as
-- articles.currency and sales_orders.currency do, so a currency added there
-- is a payee currency at once. A CHECK cannot read a table, so the map's
-- keys stay a list; it now names every code in public.currencies, and
-- tests/pg/invoice-payee-every-currency.pg.test.ts sets a payee default for
-- each row of public.currencies, so a currency added there without this list
-- fails that test.
--
-- No row changes: both constraints only widen. The FK and the CHECK are
-- added NOT VALID (no scan under the strong lock; company_settings is read
-- on every page) and 20261203103200 validates them under the weaker one.

SELECT set_config('lock_timeout', '5s', true);

ALTER TABLE public.invoice_payee_defaults
  DROP CONSTRAINT IF EXISTS invoice_payee_defaults_currency_check;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'invoice_payee_defaults_currency_fkey'
      AND conrelid = 'public.invoice_payee_defaults'::regclass
  ) THEN
    ALTER TABLE public.invoice_payee_defaults
      ADD CONSTRAINT invoice_payee_defaults_currency_fkey
      FOREIGN KEY (currency) REFERENCES public.currencies (code)
      NOT VALID;
  END IF;
END
$$;

-- Replaced only while it still has the six-code list, so a replay of this
-- file after 20261203103200 leaves the validated constraint as it is.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'company_settings_invoice_payment_account_currencies'
      AND conrelid = 'public.company_settings'::regclass
      AND pg_get_constraintdef(oid) LIKE '%''CAD''%'
  ) THEN
    ALTER TABLE public.company_settings
      DROP CONSTRAINT IF EXISTS company_settings_invoice_payment_account_currencies;
    ALTER TABLE public.company_settings
      ADD CONSTRAINT company_settings_invoice_payment_account_currencies
      CHECK (
        invoice_payment_accounts - ARRAY['SEK', 'EUR', 'USD', 'GBP', 'NOK', 'DKK', 'CHF', 'CAD']::text[]
        = '{}'::jsonb
      )
      NOT VALID;
  END IF;
END
$$;

NOTIFY pgrst, 'reload schema';
