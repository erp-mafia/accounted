SELECT set_config('lock_timeout', '5s', true);

-- The needs-doc index swap, last step of the three in 20261127161250.
-- pg-test: covered-by tests/pg/spend-expenses.pg.test.ts
--
-- The two needs-doc functions read the new index since 20261127161300, so
-- the old one (20261023093920, without spend_item) serves nothing; it is
-- dropped and the new one takes its name, which the other migrations and
-- their comments use. Both are catalog changes: the ACCESS EXCLUSIVE lock the
-- drop takes on journal_entries lasts only until this transaction commits,
-- with no scan, and the lock timeout gives up within seconds instead of
-- queueing every verifikat read behind a long transaction.

DROP INDEX IF EXISTS public.idx_journal_entries_posted_needs_doc;

ALTER INDEX public.idx_journal_entries_posted_needs_doc_next
  RENAME TO idx_journal_entries_posted_needs_doc;
