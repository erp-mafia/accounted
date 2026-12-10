-- The 24-hour cap on a day counts a day an upsert replaces once.
-- pg-test: tests/pg/salary-day-hours-cap.pg.test.ts
--
-- WHAT HAPPENED
-- -------------
-- check_salary_day_hours_cap (20260512120100) caps one employee's worked and
-- absence hours on a date at 24. It sums the date's stored rows, leaving out
-- the written row itself by id, and adds NEW.hours. An upsert
-- (INSERT ... ON CONFLICT DO UPDATE, the way upsertWorkedDays,
-- upsertAbsenceRange, the calendar, the API and the MCP tools write a day)
-- fires the INSERT leg first, with a new row's id: the stored row it is
-- about to replace was summed as well, so its old hours and its new hours
-- both counted. Replacing 8 hours worked with 20 was refused (28 > 24), and
-- so was 8 hours worked to 16 beside 8 hours sick. It only ever refused,
-- never wrote a wrong day, but it refused valid edits for every writer.
--
-- WHAT CHANGES
-- ------------
-- On an INSERT the stored row of the written row's own key is left out of
-- the sum, as an UPDATE leaves out its own row: one row per employee and
-- date for worked days (idx_salary_worked_days_unique), one per employee,
-- date and type for absence (idx_salary_absence_days_unique). That row is
-- the one an ON CONFLICT DO UPDATE replaces, and the UPDATE leg that follows
-- checks the row as it is finally written; a plain INSERT of it fails on the
-- index, and an ON CONFLICT DO NOTHING writes nothing. Every other row of
-- the date counts as before: the other table's, and the date's other absence
-- types. The message, the error code and the triggers are unchanged.
--
-- Rebuilt on the function's newest (and only) definition, 20260512120100.

CREATE OR REPLACE FUNCTION public.check_salary_day_hours_cap()
RETURNS TRIGGER AS $$
DECLARE
  v_employee_id  UUID;
  v_date         DATE;
  v_other_total  NUMERIC(6, 2);
  v_same_total   NUMERIC(6, 2);
  v_total        NUMERIC(6, 2);
BEGIN
  -- Resolve the (employee, date) pair from whichever table fired the trigger.
  IF TG_TABLE_NAME = 'salary_worked_days' THEN
    v_employee_id := NEW.employee_id;
    v_date        := NEW.work_date;

    SELECT COALESCE(SUM(hours), 0) INTO v_other_total
      FROM public.salary_absence_days
     WHERE employee_id = v_employee_id
       AND absence_date = v_date;

    -- One row per employee and date (idx_salary_worked_days_unique): the
    -- date's stored row is the one this write replaces, an UPDATE's own row
    -- or the row an INSERT's ON CONFLICT updates. NEW counts in its place.
    SELECT COALESCE(SUM(hours), 0) INTO v_same_total
      FROM public.salary_worked_days
     WHERE employee_id = v_employee_id
       AND work_date   = v_date
       AND id <> NEW.id
       AND TG_OP = 'UPDATE';

  ELSIF TG_TABLE_NAME = 'salary_absence_days' THEN
    v_employee_id := NEW.employee_id;
    v_date        := NEW.absence_date;

    SELECT COALESCE(SUM(hours), 0) INTO v_other_total
      FROM public.salary_worked_days
     WHERE employee_id = v_employee_id
       AND work_date   = v_date;

    -- One row per employee, date and type (idx_salary_absence_days_unique):
    -- on an INSERT the stored row of NEW's type is the one its ON CONFLICT
    -- updates, so NEW counts in its place. The date's other types count.
    SELECT COALESCE(SUM(hours), 0) INTO v_same_total
      FROM public.salary_absence_days
     WHERE employee_id = v_employee_id
       AND absence_date = v_date
       AND id <> NEW.id
       AND (TG_OP = 'UPDATE' OR absence_type <> NEW.absence_type);

  ELSE
    -- Defensive: should not be reachable given the trigger bindings below.
    RETURN NEW;
  END IF;

  v_total := v_other_total + v_same_total + NEW.hours;

  IF v_total > 24 THEN
    RAISE EXCEPTION 'Total tid (arbete + frånvaro) för % får inte överstiga 24 timmar (försökte boka %, befintligt %)',
      v_date, NEW.hours, (v_other_total + v_same_total)
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

NOTIFY pgrst, 'reload schema';
