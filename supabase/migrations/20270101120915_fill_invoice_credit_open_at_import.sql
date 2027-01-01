-- The credit notes imported before credit_open_at_import existed carry the
-- amount only as a sentence in their note, written by the import:
--   Öppet belopp i källsystemet vid importen: 4 500 kr.
-- Their column gets that amount. The note and every other column stay as they are,
-- except updated_at, which moves with any update.
--
-- Only an imported credit note (credited, or sent since somebody linked it to
-- its invoice, with a total below zero) whose note has the sentence whole, from
-- its first word to the currency and the full stop, in the currency of the
-- credit note, and only an amount the credit note can hold. A sentence somebody
-- reworded is left out, never read in part.
-- A second run finds nothing.
--
-- A company archived by a migration reset is left out: its rows are immutable
-- (block_migration_reset_source_mutation refuses the update).
--
-- A file of its own: it reads the whole table, which the lock of the ALTER in
-- 20270101120900 must not wait for.
UPDATE public.invoices i
   SET credit_open_at_import = stated.amount
  FROM (
    SELECT id,
           replace(replace(said[1], ' ', ''), ',', '.')::numeric AS amount,
           said[2] AS unit
      FROM (
        SELECT id,
               regexp_match(notes, 'Öppet belopp i källsystemet vid importen: ([0-9]{1,3}(?: [0-9]{3})*(?:,[0-9]{1,2})?) ([^0-9.\s]+)[.](?:\s|$)') AS said
          FROM public.invoices
         WHERE (status = 'credited' OR (status = 'sent' AND credited_invoice_id IS NOT NULL))
           AND total < 0
           AND credit_open_at_import IS NULL
           AND notes LIKE '%Öppet belopp i källsystemet vid importen: %'
      ) note
  ) stated
 WHERE i.id = stated.id
   -- As the import writes a currency in Swedish: a sign, or its code.
   AND stated.unit = ANY (CASE coalesce(i.currency, 'SEK')
         WHEN 'SEK' THEN ARRAY['kr']
         WHEN 'EUR' THEN ARRAY['€']
         WHEN 'USD' THEN ARRAY['US$', 'USD']
         WHEN 'NOK' THEN ARRAY['Nkr', 'NOK']
         WHEN 'DKK' THEN ARRAY['Dkr', 'DKK']
         WHEN 'CAD' THEN ARRAY['CA$', 'CAD']
         ELSE ARRAY[i.currency]
       END)
   AND stated.amount > 0
   AND stated.amount <= abs(i.total)
   AND NOT EXISTS (
     SELECT 1 FROM public.company_migration_resets r WHERE r.source_company_id = i.company_id
   );
