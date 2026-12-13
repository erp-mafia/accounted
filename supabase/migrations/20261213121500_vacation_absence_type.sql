-- Vacation as a type of absence (salary_absence_days, employee_absence_requests).
-- pg-test: tests/pg/vacation-absence-type.pg.test.ts
--
-- An employee reports vacation through their own login like any other
-- absence, the employer approves it into the payroll calendar, and the
-- salary calculation turns the days into a vacation line
-- (src/lib/salary/register-vacation-days.ts). Both tables hold the same list
-- of types, src/lib/salary/absence-types.ts.
--
-- What else in the database reads the type's value reads other values: the
-- frånvarouppgift triggers (20260517120000, 20260517135000) act on vab and
-- parental only, so a vacation day gets no specifikationsnummer and no
-- frånvarouppgift. The approval function (decide_employee_absence_request)
-- treats every type alike. The line the calculation writes carries
-- calculation_source 'vacation_pay' on item_type 'vacation', which
-- 20261023142500 already allows.
--
-- Additive: every existing row holds one of the eight earlier types and
-- passes. Added NOT VALID and validated in 20261213121600, so the DDL scans no
-- rows under its lock.

DO $$
BEGIN
  PERFORM set_config('lock_timeout', '5s', true);

  ALTER TABLE public.salary_absence_days
    DROP CONSTRAINT IF EXISTS salary_absence_days_absence_type_check;
  ALTER TABLE public.salary_absence_days
    ADD CONSTRAINT salary_absence_days_absence_type_check
    CHECK (absence_type IN (
      'sick',          -- sjukfrånvaro
      'vacation',      -- semester
      'vab',           -- vård av barn (tillfällig föräldrapenning)
      'parental',      -- föräldraledighet (föräldrapenning)
      'pregnancy',     -- graviditetspenning
      'care_relative', -- närståendepenning
      'study',         -- studieledig
      'unpaid_leave',  -- tjänstledighet utan lön
      'other_leave'
    ))
    NOT VALID;

  ALTER TABLE public.employee_absence_requests
    DROP CONSTRAINT IF EXISTS employee_absence_requests_absence_type_check;
  ALTER TABLE public.employee_absence_requests
    ADD CONSTRAINT employee_absence_requests_absence_type_check
    CHECK (absence_type IN (
      'sick',
      'vacation',
      'vab',
      'parental',
      'pregnancy',
      'care_relative',
      'study',
      'unpaid_leave',
      'other_leave'
    ))
    NOT VALID;
END;
$$;

COMMENT ON COLUMN public.salary_line_items.calculation_source IS
  'Engine provenance: vacation_compensation on the semesterersättning row run-calculation derives and replaces on every calculate; vacation_pay on the vacation rows it derives: the days registered as vacation in the payroll calendar, and the pay for vacation days taken (semestertillägg, semesterlön, semesterlöneavdrag, obetald semester). NULL = manually entered row, preserved across recalculations.';

NOTIFY pgrst, 'reload schema';
