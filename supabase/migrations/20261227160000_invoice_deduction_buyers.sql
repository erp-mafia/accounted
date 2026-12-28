-- Several buyers who share the skattereduktion of one invoice (ROT, RUT or
-- grön teknik), each with their own share.
--
-- Skatteverket lets two or more buyers share the deduction, and the begäran
-- om utbetalning takes one ärende per buyer (Begaran.xsd). One buyer stays in
-- deduction_personnummer_encrypted / _last4 as today. A list is stored only
-- when there are two or more, and the two single columns are then empty, so
-- code that does not read the list finds no buyer and stops instead of
-- claiming the whole amount for one of them.
--
-- Each element: id, name, personnummer_encrypted (AES-256-GCM, never the
-- digits), personnummer_last4, share_bp (basis points of 100 %, null on every
-- buyer when they share equally). Written by lib/invoices/build-invoice-write.ts.

-- invoices is read by every page: wait at most 5 s for the brief lock.
SELECT set_config('lock_timeout', '5s', true);

-- NOT VALID: the column is new and null on every row, so there is nothing to
-- check in the rows that exist, and validating would scan the whole table
-- while it is locked. New and changed rows are checked.
ALTER TABLE public.invoices
  ADD COLUMN IF NOT EXISTS deduction_buyers jsonb,
  DROP CONSTRAINT IF EXISTS invoices_deduction_buyers_shape,
  ADD CONSTRAINT invoices_deduction_buyers_shape CHECK (
    deduction_buyers IS NULL
    OR (
      CASE
        WHEN jsonb_typeof(deduction_buyers) = 'array'
          THEN jsonb_array_length(deduction_buyers) BETWEEN 2 AND 10
        ELSE false
      END
      AND deduction_personnummer_encrypted IS NULL
      AND deduction_personnummer_last4 IS NULL
    )
  ) NOT VALID;

COMMENT ON COLUMN public.invoices.deduction_buyers IS
  'The buyers who share the skattereduktion, two to ten: id, name, personnummer_encrypted, personnummer_last4, share_bp. Null with one buyer (deduction_personnummer_*).';
