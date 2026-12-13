-- Validate the two CHECK constraints added NOT VALID in 20261213160530, then
-- make employees.specification_number NOT NULL. Separate transaction:
-- VALIDATE CONSTRAINT reads the rows under SHARE UPDATE EXCLUSIVE, which
-- blocks no reader and no writer, and rewrites nothing. SET NOT NULL takes the
-- ACCESS EXCLUSIVE lock for a moment and reads no row: the validated
-- employees_specification_number_set already proves none is null. That
-- constraint then goes, since NOT NULL says the same.
--
-- pg-test: covered-by tests/pg/employees-specification-number.pg.test.ts

-- employees is written by every employee edit: fail the migration job instead
-- of queueing those writes behind a long transaction.
DO $$
BEGIN
  PERFORM set_config('lock_timeout', '5s', true);
  ALTER TABLE public.employees VALIDATE CONSTRAINT employees_specification_number_range;
  ALTER TABLE public.employees VALIDATE CONSTRAINT employees_specification_number_set;
  ALTER TABLE public.employees ALTER COLUMN specification_number SET NOT NULL;
  ALTER TABLE public.employees DROP CONSTRAINT employees_specification_number_set;
END;
$$;
