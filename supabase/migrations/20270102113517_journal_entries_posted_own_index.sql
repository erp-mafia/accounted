-- journal_entries: a company's own posted verifikat, apart from the imported.
--
-- The count of verifikat that lack an underlag (verifikat_without_documents)
-- asks for the company's own: an imported verifikat keeps its underlag where
-- the earlier books were kept. The index it read,
-- idx_journal_entries_posted_needs_doc, holds both kinds and does not say
-- which is which, so every imported verifikat was fetched from the table only
-- to be dropped.
--
-- This index holds the own ones alone, a few percent of the table, with their
-- source type, and an SIE import never writes to it. A reversal (storno) needs
-- no underlag and is left out too: there are more of them than of the rest
-- together. Which types need an underlag is not said here, so a new type
-- needs no new index.
--
-- Built CONCURRENTLY, as 20261228110500 and for the same reasons: bookkeeping
-- goes on during the build, a half-built index left by a cancelled run is
-- dropped first, and the drop gives up within seconds instead of holding the
-- table behind a long transaction.
--
-- pg-test: covered-by tests/pg/verifikat-underlag-one-rule.pg.test.ts

SET statement_timeout = 0;

SET lock_timeout = '5s';

DROP INDEX IF EXISTS public.idx_journal_entries_posted_own;

RESET lock_timeout;

CREATE INDEX CONCURRENTLY idx_journal_entries_posted_own
  ON public.journal_entries (company_id, entry_date, voucher_number, id)
  INCLUDE (source_type)
  WHERE status = 'posted'
    AND source_type NOT IN ('import', 'storno');

RESET statement_timeout;
