-- Dimensions on each payslip line (salary_line_items.dimensions).
-- pg-test: covered-by: a plain column add with a type CHECK, no trigger, RPC,
-- RLS or DEFERRABLE change; the booking is TS-side
-- (lib/salary/salary-entries.ts unit tests).
--
-- The same shape and CHECK as invoice_items.dimensions and
-- journal_entry_lines.dimensions: a {sie_dim_no: code} bag. A line's bag is
-- merged OVER the employee's default_dimensions when the run is booked, the
-- line winning per key, as an invoice row's over its invoice
-- (mergeDimensionBags). A line with dimensions of its own books its wage cost
-- on that bag, and the employee's avgifter, vacation accrual, pension and SLP
-- follow the same split (salary-entries.ts employeeWageSplit). A line without
-- ('{}', every existing row) books on the employee's bag exactly as before.
--
-- NOT NULL DEFAULT '{}' is metadata-only on PG11+. The CHECK is added NOT
-- VALID, so this migration scans nothing; 20261210220500 validates it in its
-- own transaction. No index: the column is read with its run, never
-- containment-queried; reports read journal_entry_lines.

DO $$
BEGIN
  PERFORM set_config('lock_timeout', '5s', true);
  ALTER TABLE public.salary_line_items
    ADD COLUMN dimensions jsonb NOT NULL DEFAULT '{}'::jsonb;
  ALTER TABLE public.salary_line_items
    ADD CONSTRAINT salary_line_items_dimensions_is_object
    CHECK (jsonb_typeof(dimensions) = 'object') NOT VALID;
END;
$$;

COMMENT ON COLUMN public.salary_line_items.dimensions IS
  'The line''s own dimensions ({sie_dim_no: code}), merged over the employee''s default_dimensions when the run is booked (line wins per key). {} = the employee''s bag. The employee''s avgifter, vacation accrual, pension and SLP follow the same split (lib/salary/salary-entries.ts).';

NOTIFY pgrst, 'reload schema';
