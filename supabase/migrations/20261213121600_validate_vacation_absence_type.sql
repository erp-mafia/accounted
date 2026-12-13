-- Validate the two absence_type CHECK constraints re-added NOT VALID in
-- 20261213121500. Separate transaction: the scan runs under SHARE UPDATE
-- EXCLUSIVE, which blocks no reader and no writer. VALIDATE CONSTRAINT only
-- reads the rows, and every existing row holds a type the lists already had.
-- pg-test: tests/pg/vacation-absence-type.pg.test.ts

DO $$
BEGIN
  PERFORM set_config('lock_timeout', '5s', true);
  ALTER TABLE public.salary_absence_days
    VALIDATE CONSTRAINT salary_absence_days_absence_type_check;
  ALTER TABLE public.employee_absence_requests
    VALIDATE CONSTRAINT employee_absence_requests_absence_type_check;
END;
$$;
