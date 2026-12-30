-- The öresavrundning of an invoice is taken back once: at most one credit note
-- of an invoice holds invoices.credited_ore_rounding (20261229060000). Two
-- partial credits made at the same moment can each see that they credit the
-- last of the invoice together; the second then credits its exact amounts
-- (createPartialCreditNoteDraft, lib/invoices/partial-credit.ts). A cancelled
-- credit note gives it back.
--
-- Built CONCURRENTLY, as 20261223194333 and for the same reasons: invoices
-- keep being written during the build, a half-built index left by a cancelled
-- run is dropped first, and the drop gives up within seconds instead of
-- holding the table behind a long transaction. The column is new and NULL on
-- every row, so the build finds nothing to refuse.
--
-- pg-test: covered-by tests/pg/document-carried-sek.pg.test.ts

SET statement_timeout = 0;

SET lock_timeout = '5s';

DROP INDEX IF EXISTS public.idx_invoices_credited_ore_rounding_once;

RESET lock_timeout;

CREATE UNIQUE INDEX CONCURRENTLY idx_invoices_credited_ore_rounding_once
  ON public.invoices (credited_invoice_id)
  WHERE credited_ore_rounding IS NOT NULL AND status IS DISTINCT FROM 'cancelled';

RESET statement_timeout;
