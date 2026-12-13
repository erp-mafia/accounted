-- Förskott after the first booked salary run.
-- pg-test: tests/pg/employee-opening-balances-advance-after-lock.pg.test.ts
--
-- Why: an employee's opening balances lock at the first booked salary run
-- (enforce_opening_balances_lock, 20260713101000), because YTD, paid days,
-- sparade dagar, the opening semesterlöneskuld and the karens adjustment are
-- the starting point every booked run was calculated from. Two columns are
-- not: the förskott pool (vacation_advance_days_remaining) only counts down
-- as advance vacation lines are booked (lib/salary/vacation-ledger.ts), and
-- the förskottsskuld (opening_advance_vacation_debt) is a report figure
-- (Semesterlagen 29 a §). An employer who recorded förskottssemester after
-- the first booked run had no way to put either in.
--
--   1. Once locked, an UPDATE goes through when it changes nothing but those
--      two columns (and the audit columns updated_at, updated_by).
--   2. An employee locked without an opening row can get one only as an
--      advance_only row: the förskott pool and the förskottsskuld and nothing
--      else (the CHECK below). Every reader of the cutover figures skips such
--      a row, so it never changes YTD, the year's paid days, sparade dagar,
--      the as-of date or the karens count. Its cutover_date names the
--      vacation year the pool belongs to, and the förskottsskuld shows on the
--      vacation-liability report from that date.
--   3. An INSERT that meets the stored row of the same employee is the first
--      step of an upsert: ON CONFLICT turns it into the UPDATE of point 1,
--      which the trigger judges on its own. Without this, a locked row could
--      never be upserted, whatever the update changed.
--
-- Every other write to a locked row is still refused with the same message.
-- The function gets SET search_path = public now that it is restated (its
-- body already qualifies every name).

ALTER TABLE public.employee_opening_balances
  ADD COLUMN IF NOT EXISTS advance_only BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE public.employee_opening_balances
  ADD CONSTRAINT employee_opening_balances_advance_only_check CHECK (
    NOT advance_only OR (
      ytd_gross = 0
      AND ytd_tax = 0
      AND COALESCE(ytd_net, 0) = 0
      AND vacation_paid_days_remaining = 0
      AND vacation_days_taken_this_year = 0
      AND vacation_saved_days_by_year = '{}'::jsonb
      AND opening_semester_liability = 0
      AND opening_semester_liability_avgifter = 0
      AND karens_periods_adjustment = 0
      AND vacation_as_of_date IS NULL
      AND vacation_unpaid_days_remaining = 0
      AND vacation_extra_paid_days_remaining = 0
    )
  );

COMMENT ON COLUMN public.employee_opening_balances.advance_only IS
  'true = added after the employee''s first booked salary run: holds only the förskott pool and the förskottsskuld. Readers of the cutover figures (YTD, paid days, sparade dagar, as-of date, karens) treat the employee as having no opening row. cutover_date names the vacation year the förskott pool belongs to.';

CREATE OR REPLACE FUNCTION public.enforce_opening_balances_lock()
RETURNS TRIGGER AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM public.salary_run_employees sre
    JOIN public.salary_runs sr ON sr.id = sre.salary_run_id
    WHERE sre.employee_id = NEW.employee_id
      AND sre.company_id = NEW.company_id
      AND sr.status = 'booked'
  ) THEN
    RETURN NEW;
  END IF;

  -- Locked. The förskott pool and the förskottsskuld stay editable.
  IF TG_OP = 'INSERT' THEN
    -- A row holding only those two (the CHECK holds advance_only to that).
    IF NEW.advance_only THEN
      RETURN NEW;
    END IF;
    -- An upsert's INSERT that meets the stored row becomes the UPDATE below.
    IF EXISTS (
      SELECT 1
      FROM public.employee_opening_balances eob
      WHERE eob.company_id = NEW.company_id
        AND eob.employee_id = NEW.employee_id
    ) THEN
      RETURN NEW;
    END IF;
  ELSIF (to_jsonb(NEW) - ARRAY['vacation_advance_days_remaining', 'opening_advance_vacation_debt', 'updated_at', 'updated_by'])
      = (to_jsonb(OLD) - ARRAY['vacation_advance_days_remaining', 'opening_advance_vacation_debt', 'updated_at', 'updated_by']) THEN
    RETURN NEW;
  END IF;

  RAISE EXCEPTION
    'Ingående saldon är låsta: den anställda har en bokförd lönekörning.'
    USING ERRCODE = 'check_violation';
END;
$$ LANGUAGE plpgsql
SET search_path = public;

NOTIFY pgrst, 'reload schema';
