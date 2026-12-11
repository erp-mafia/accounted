-- Validate the salary_line_items pay input key added NOT VALID in
-- 20261211130000. Separate transaction: the scan runs under SHARE UPDATE
-- EXCLUSIVE, not under the ACCESS EXCLUSIVE lock of the preceding migration.
-- VALIDATE CONSTRAINT only reads the rows; nothing is rewritten, and every
-- existing row has a null source_pay_input_id.
-- pg-test: tests/pg/salary-pay-inputs.pg.test.ts

-- salary_line_items is written on every calculation: fail the migration job
-- instead of queueing writes behind a long transaction. Set in the same block
-- as the VALIDATE, so it holds however the runner groups the statements.
DO $$
BEGIN
  PERFORM set_config('lock_timeout', '5s', true);
  ALTER TABLE public.salary_line_items
    VALIDATE CONSTRAINT salary_line_items_source_pay_input_fkey;
END;
$$;
