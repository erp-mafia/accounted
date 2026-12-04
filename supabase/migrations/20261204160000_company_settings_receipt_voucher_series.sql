-- A verifikationsserie of its own for receipts (kvitton).
--
-- company_settings.receipt_voucher_series: the series a voucher takes when
-- its underlag is a receipt (an inbox item or a document typed as one),
-- whatever the door it is booked through: a bank row, the inbox, an expense
-- claim, the voucher form or an agent. An explicit pick and the bank
-- account's own series (cash_accounts.voucher_series) still come first; the
-- per-type map (default_voucher_series_per_source_type) comes after
-- (lib/bookkeeping/receipt-voucher-series.ts).
--
-- Null by default, and null means every voucher follows its type exactly as
-- before. No company is moved to another series here: a company fills the
-- row in itself under Inställningar > Bokföring, where the save records who
-- changed the behandlingsregel and when (BFNAR 2013:2 p. 9.16). One letter
-- A-Z, like every other series column.
--
-- pg-test: covered-by tests/pg/company-settings-receipt-voucher-series.pg.test.ts

-- company_settings is read on every request: fail the migration job instead
-- of queueing those reads behind its lock.
SELECT set_config('lock_timeout', '5s', true);

ALTER TABLE public.company_settings
  ADD COLUMN IF NOT EXISTS receipt_voucher_series text;

ALTER TABLE public.company_settings
  DROP CONSTRAINT IF EXISTS company_settings_receipt_voucher_series_check;

ALTER TABLE public.company_settings
  ADD CONSTRAINT company_settings_receipt_voucher_series_check
  CHECK (receipt_voucher_series IS NULL OR receipt_voucher_series ~ '^[A-Z]$');

COMMENT ON COLUMN public.company_settings.receipt_voucher_series IS
  'Verifikationsserie for vouchers whose underlag is a receipt; null follows the voucher''s type (lib/bookkeeping/receipt-voucher-series.ts).';

NOTIFY pgrst, 'reload schema';
