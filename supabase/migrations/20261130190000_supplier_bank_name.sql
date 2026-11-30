-- The name of the supplier's bank.
--
-- suppliers.bank_name: the bank that holds the supplier's account, as typed
-- on the supplier card beside the IBAN and BIC. A payment to a supplier
-- abroad names the payee's bank by name as well as by BIC. Free text, NULL
-- when not given.
--
-- The length (1 to 140 characters, trimmed) is checked where suppliers are
-- written (CreateSupplierSchema in src/lib/api/schemas.ts), not by a CHECK
-- constraint here: suppliers is read and written by every supplier invoice
-- path, and a NULL column needs no validation scan.
--
-- Locks and deploy order:
--   * ADD COLUMN without a default is a catalogue change; existing rows read
--     NULL.
--   * lock_timeout fails the job fast instead of queueing supplier writes
--     behind a long transaction; re-running the job retries.
--   * The supplier readers name the column: this has to run before the code
--     that reads it serves traffic, as it does when the migration job starts
--     on the push to main.

SELECT set_config('lock_timeout', '3s', true);

ALTER TABLE public.suppliers
  ADD COLUMN IF NOT EXISTS bank_name text;

COMMENT ON COLUMN public.suppliers.bank_name IS
  'Name of the bank holding the supplier''s account (beside iban and bic), 1 to 140 characters, checked by the application. NULL when not given.';

NOTIFY pgrst, 'reload schema';
