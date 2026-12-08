-- Validate the operation type CHECK re-added in 20261208150100.
-- Separate transaction: the scan runs under SHARE UPDATE EXCLUSIVE, not under
-- the ACCESS EXCLUSIVE lock of the preceding migration. VALIDATE CONSTRAINT
-- only reads the rows; nothing is rewritten.
-- pg-test: covered-by tests/pg/pending-operations-op-type-audit.pg.test.ts

-- pending_operations is written on every staging and approval: fail the
-- migration job instead of queueing writes behind a long transaction. Set in
-- the same block as the VALIDATE, so it holds however the runner groups the
-- statements of this file.
DO $$
BEGIN
  PERFORM set_config('lock_timeout', '5s', true);
  ALTER TABLE public.pending_operations
    VALIDATE CONSTRAINT pending_operations_operation_type_check;
END;
$$;
