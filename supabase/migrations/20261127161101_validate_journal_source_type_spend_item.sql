SELECT set_config('lock_timeout', '5s', true);
SELECT set_config('statement_timeout', '0', true);

-- Validate the CHECK added NOT VALID in 20261127161100.
-- pg-test: covered-by src/lib/bookkeeping/__tests__/source-type-constraint.pg.test.ts
--
-- Separate transaction: the ALTER there held its lock only for the catalog
-- change, and VALIDATE CONSTRAINT here takes SHARE UPDATE EXCLUSIVE, which
-- lets reads and writes continue while it scans journal_entries. The CHECK
-- only gained a value, so every existing row passes and nothing is
-- rewritten. The scan reads the whole table, so the statement timeout is
-- lifted for this transaction only.

ALTER TABLE public.journal_entries
  VALIDATE CONSTRAINT journal_entries_source_type_check;
