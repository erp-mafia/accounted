-- The needs-doc partial index with spend_item, built beside the old one.
--
-- idx_journal_entries_posted_needs_doc (20261023093920) holds exactly the
-- needs-doc source types, and verifikat_without_documents and
-- list_verifikat_missing_underlag read the needs-doc set from it. A function
-- whose list differs from the index's still answers the same; one whose list
-- is a subset of the index's still lets the planner use it, so the index
-- gains spend_item first and the two functions after it
-- (20261203180000).
--
-- Rebuilding it in place would hold journal_entries for the whole build:
-- DROP INDEX takes an ACCESS EXCLUSIVE lock, kept until the transaction ends,
-- and a plain CREATE INDEX scans every verifikat under it, so every read and
-- write of a verifikat would wait. Instead the new index is built here under
-- another name, CONCURRENTLY, so bookkeeping keeps reading and writing during
-- the build; the CLI that applies migrations runs it outside the migration's
-- transaction. The old index is dropped and this one takes its name
-- (161310), and the functions then switch to the new list (20261203180000). A half-built
-- index left by a cancelled run is dropped first (on a normal run the drop
-- finds nothing). As in 20261126000200_journal_entries_company_id_id_period_index,
-- the statement timeout is lifted for the build and restored after, and the
-- drop gives up within seconds instead of holding the table behind a long
-- transaction.
--
-- Keep the needs-doc list in lockstep with NEEDS_DOC_SOURCE_TYPES
-- (lib/worklist/types.ts), here and in the two functions of 20261203180000.
--
-- pg-test: covered-by tests/pg/spend-expenses.pg.test.ts and tests/pg/document-surfaces-unification.pg.test.ts

SET statement_timeout = 0;

SET lock_timeout = '5s';

DROP INDEX IF EXISTS public.idx_journal_entries_posted_needs_doc_next;

RESET lock_timeout;

CREATE INDEX CONCURRENTLY idx_journal_entries_posted_needs_doc_next
  ON public.journal_entries (company_id, entry_date, voucher_number, id)
  WHERE status = 'posted'
    AND source_type IN (
      'manual',
      'bank_transaction',
      'supplier_invoice_registered',
      'supplier_invoice_paid',
      'supplier_invoice_cash_payment',
      'import',
      'webshop_order',
      'inbox_item',
      'pos_daily_sales',
      'spend_item'
    );

RESET statement_timeout;
