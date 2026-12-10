-- Validate the salary_line_items.dimensions CHECK added NOT VALID in
-- 20261210222400. Separate transaction: the scan runs under SHARE UPDATE
-- EXCLUSIVE, not under the ACCESS EXCLUSIVE lock of the column add.
-- VALIDATE CONSTRAINT only reads the rows; nothing is rewritten.
-- pg-test: covered-by: a constraint validation, no trigger, RPC, RLS or
-- DEFERRABLE change.

-- salary_line_items is written by every calculation: fail the migration job
-- instead of queueing writes behind a long transaction.
DO $$
BEGIN
  PERFORM set_config('lock_timeout', '5s', true);
  ALTER TABLE public.salary_line_items
    VALIDATE CONSTRAINT salary_line_items_dimensions_is_object;
END;
$$;
