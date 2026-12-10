-- Validate the operation type CHECK re-added in 20261209170100 and the
-- salary_line_items pay type key added NOT VALID in 20261209170000.
-- Separate transaction: each scan runs under SHARE UPDATE EXCLUSIVE, not under
-- the ACCESS EXCLUSIVE lock of the preceding migrations. VALIDATE CONSTRAINT
-- only reads the rows; nothing is rewritten.
-- pg-test: covered-by tests/pg/pending-operations-op-type-audit.pg.test.ts
-- pg-test: tests/pg/salary-pay-types.pg.test.ts

-- Both tables are written on every staging, approval and calculation: fail
-- the migration job instead of queueing writes behind a long transaction.
-- Set in the same block as the VALIDATE, so it holds however the runner
-- groups the statements of this file.
DO $$
BEGIN
  PERFORM set_config('lock_timeout', '5s', true);
  ALTER TABLE public.pending_operations
    VALIDATE CONSTRAINT pending_operations_operation_type_check;
  ALTER TABLE public.salary_line_items
    VALIDATE CONSTRAINT salary_line_items_pay_type_fkey;
END;
$$;
