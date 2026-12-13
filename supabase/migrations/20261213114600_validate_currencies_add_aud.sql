-- Validate the constraint 20261213114500 added NOT VALID. Kept separate so
-- the scan runs under the weaker lock (the split of 20261203103100 /
-- 20261203103200). It only widens what was valid before: every existing map
-- key passed the list without AUD, so the validation cannot fail.
-- pg-test: covered-by tests/pg/invoice-payee-every-currency.pg.test.ts

SELECT set_config('lock_timeout', '5s', true);

ALTER TABLE public.company_settings VALIDATE CONSTRAINT company_settings_invoice_payment_account_currencies;
