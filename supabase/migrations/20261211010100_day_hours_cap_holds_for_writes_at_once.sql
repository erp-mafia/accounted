-- The 24-hour cap on a day holds for two writes at the same moment.
-- pg-test: tests/pg/salary-day-hours-cap.pg.test.ts
--
-- WHAT HAPPENED
-- -------------
-- check_salary_day_hours_cap (20260512120100, newest 20261210031417) adds up
-- the worked and absence hours a date holds when one of its rows is written.
-- Two writes of one date at the same moment each added it up before the
-- other had committed, so both passed: 16 hours worked, approved from an
-- employee's report, and 16 hours of sick leave, entered in the calendar,
-- left the day with 32.
--
-- WHAT CHANGES
-- ------------
-- A write that gives a day its hours first takes a lock on the employee,
-- held until its transaction ends. The second of two writes waits for the
-- first, and then adds the date up with what the first left.
--
-- One lock for all of an employee's days, not one per date: a write of a
-- month would take its dates' locks one by one, and two such writes in
-- different orders would wait for each other (a deadlock). An advisory lock,
-- not the employees row: the trigger runs as the person writing, and a row
-- lock would also hold up whoever edits the employee.
--
-- An UPDATE that another trigger makes takes no lock: the foreign key's, when
-- a payslip is removed (salary_run_employee_id set to null). It leaves the
-- hours as they are, and it holds the day's row already, which a write that
-- has the lock may be waiting for. An UPDATE sent on its own does take it,
-- also after its row: write days as upserts, as every writer does.
--
-- Rebuilt on the function's newest definition, 20261210031417, which is
-- otherwise unchanged, as are the message, the error code and the triggers.

CREATE OR REPLACE FUNCTION public.check_salary_day_hours_cap()
RETURNS TRIGGER AS $$
DECLARE
  v_employee_id  UUID;
  v_date         DATE;
  v_other_total  NUMERIC(6, 2);
  v_same_total   NUMERIC(6, 2);
  v_total        NUMERIC(6, 2);
BEGIN
  -- Two writes of one employee's days at the same moment: the second waits
  -- here until the first has ended, and the sums below then count what it
  -- left. Each would otherwise count the date without the other's hours. Not
  -- for an UPDATE another trigger makes: the foreign key's, when a payslip is
  -- removed, which leaves the hours as they are.
  IF TG_OP = 'INSERT' OR pg_trigger_depth() = 1 THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('salary-day-hours:' || NEW.employee_id::text, 0));
  END IF;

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
