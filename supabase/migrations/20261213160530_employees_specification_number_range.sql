-- employees.specification_number: every employee has one, and it is 1 to
-- 99999.
--
-- The number is the employee's specifikationsnummer in the AGI (FK570) and
-- the base of the utbetalningsnummer in a Bankgirot LB salary file: five
-- digits and a check digit (PAYEE_NUMBER_MAX in
-- lib/salary/payment/bg-lb-generator.ts). employees_assign_spec_number gives a
-- new employee the next number of its company; the only other writer is the
-- sandbox seed, which names 1 and 2. The generators refuse an employee
-- without a number. These constraints put the rule in the schema, for every
-- writer.
--
-- Both are added NOT VALID, so no row is read under this migration's ACCESS
-- EXCLUSIVE lock. 20261213160531 validates them, sets the column NOT NULL
-- (the validated employees_specification_number_set lets Postgres do that
-- without reading the table) and then drops that one: NOT NULL says the same.
--
-- pg-test: covered-by tests/pg/employees-specification-number.pg.test.ts

-- employees is written by every employee edit: fail the migration job instead
-- of queueing those writes behind a long lock. Inside the DO block the
-- timeout holds however the file is applied, as one transaction or statement
-- by statement.
DO $$
BEGIN
  PERFORM set_config('lock_timeout', '5s', true);
  ALTER TABLE public.employees
    ADD CONSTRAINT employees_specification_number_range
      CHECK (specification_number BETWEEN 1 AND 99999) NOT VALID,
    ADD CONSTRAINT employees_specification_number_set
      CHECK (specification_number IS NOT NULL) NOT VALID;
END;
$$;
