-- Validate the two constraints 20261203103100 added NOT VALID. Kept separate
-- so the scans run under the weaker lock (the split of 20261201231000 /
-- 20261201231100). Both only widen what was valid before: every existing
-- payee default names one of the first six codes, all in public.currencies,
-- and every existing map key passed the narrower list, so neither validation
-- can fail.
-- pg-test: covered-by tests/pg/invoice-payee-every-currency.pg.test.ts

SELECT set_config('lock_timeout', '5s', true);

ALTER TABLE public.invoice_payee_defaults VALIDATE CONSTRAINT invoice_payee_defaults_currency_fkey;

ALTER TABLE public.company_settings VALIDATE CONSTRAINT company_settings_invoice_payment_account_currencies;
