-- employees.employee_number: the employee's anställningsnummer, the key
-- another system names the employee by. A time or HR system, a separate
-- payroll app and a PAXml file (the anstid attribute on every transaction)
-- all match people on it, so an import can name an employee without our id
-- or the personnummer. Optional; trimmed, 1 to 30 characters; one per
-- company whatever its case, so "a12" and "A12" are the same employee.
--
-- The column is added with its CHECK on a table of a few thousand rows: the
-- column is new, so the CHECK has no row to fail, as in
-- 20261022201639_employees_fora_markup. The unique index is built on a column
-- that is null everywhere, so it indexes nothing yet. employees is written by
-- every employee edit: fail the migration job instead of queueing those
-- writes behind a long lock.
--
-- pg-test: covered-by tests/pg/employees-employee-number.pg.test.ts

SET lock_timeout = '5s';

ALTER TABLE public.employees
  ADD COLUMN IF NOT EXISTS employee_number text
    CONSTRAINT employees_employee_number_format_check
      CHECK (employee_number = btrim(employee_number) AND char_length(employee_number) BETWEEN 1 AND 30);

CREATE UNIQUE INDEX IF NOT EXISTS employees_company_employee_number_key
  ON public.employees (company_id, lower(employee_number))
  WHERE employee_number IS NOT NULL;

COMMENT ON COLUMN public.employees.employee_number IS
  'Anställningsnummer: the key another system (a time system, a payroll app, a PAXml anstid) names the employee by. Unique per company whatever its case. Null: none set.';

NOTIFY pgrst, 'reload schema';
