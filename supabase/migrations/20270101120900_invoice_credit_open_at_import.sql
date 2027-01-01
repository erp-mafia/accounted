-- What the previous system still had open on an imported kreditfaktura: the
-- part not yet set off or paid back, in the invoice's currency.
--
-- The import lands every issued credit note settled, because the books it came
-- with already hold the amount, and says the open part in its note. The invoice
-- list never reads notes, so there a credit note paid back in part looked like
-- one paid back in full. It reads this column.
--
-- A fact about the day of the import: status, paid_amount, remaining_amount,
-- the reskontra and the VAT do not read it, and nothing moves it afterwards.
-- Written by the provider import (mapSalesInvoice).

-- invoices is read by every page: wait at most 5 s for the brief lock.
SELECT set_config('lock_timeout', '5s', true);

-- NOT VALID: the column is new and null on every row, so there is nothing to
-- check in the rows that exist, and validating would scan the whole table
-- while it is locked. New and changed rows are checked.
ALTER TABLE public.invoices
  ADD COLUMN IF NOT EXISTS credit_open_at_import numeric,
  DROP CONSTRAINT IF EXISTS invoices_credit_open_at_import_positive,
  ADD CONSTRAINT invoices_credit_open_at_import_positive
    CHECK (credit_open_at_import IS NULL OR credit_open_at_import > 0) NOT VALID;

COMMENT ON COLUMN public.invoices.credit_open_at_import IS
  'On an imported credit note: what the previous system still had open on it at the import, as a positive amount in the currency of the invoice. Null when nothing was open or the source did not say.';
