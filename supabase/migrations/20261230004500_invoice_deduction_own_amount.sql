-- The ROT or RUT an invoice was told to deduct, when somebody stated an amount
-- instead of taking what the lines give (InvoiceWriteInput.deduction_amount).
--
-- deduction_total and invoice_items.deduction_amount hold what is deducted
-- either way, and everything after the draft reads those. This says that the
-- amount was chosen, so that editing the draft's lines keeps it. The amounts
-- alone cannot tell: a stated amount can equal what the lines give, and a
-- draft saved under an older rule can hold less without anyone choosing it.
--
-- Written by lib/invoices/build-invoice-write.ts. Whole kronor, since the
-- begäran om utbetalning drops the öre (lag 2009:194, 5 §).

-- invoices is read by every page: wait at most 5 s for the brief lock.
SELECT set_config('lock_timeout', '5s', true);

-- NOT VALID: the column is new and null on every row, so there is nothing to
-- check in the rows that exist, and validating would scan the whole table
-- while it is locked. New and changed rows are checked.
ALTER TABLE public.invoices
  ADD COLUMN IF NOT EXISTS deduction_own_amount integer,
  DROP CONSTRAINT IF EXISTS invoices_deduction_own_amount_positive,
  ADD CONSTRAINT invoices_deduction_own_amount_positive
    CHECK (deduction_own_amount IS NULL OR deduction_own_amount > 0) NOT VALID;

COMMENT ON COLUMN public.invoices.deduction_own_amount IS
  'The ROT or RUT somebody stated for the invoice, in whole kronor. Null when the deduction is what the lines give.';
