-- Change feed indexes for the two payroll registers.
--
-- GET /api/v1/companies/{id}/salary/{absence-days,worked-days}?updated_since=...
-- reads one company's days by (updated_at, id) exactly as the lists of
-- 20261207234000 do, and neither table has an index that starts with
-- (company_id, updated_at): each poll would read and sort every day the
-- company has ever registered. updated_at on both is kept by the
-- update_updated_at_column() BEFORE UPDATE trigger
-- (salary_absence_days_updated_at, salary_worked_days_updated_at).
--
-- Plain CREATE INDEX, as in 20261207234000: lock_timeout limits the wait to
-- acquire each SHARE lock, and past it the migration fails whole and is run
-- again (IF NOT EXISTS).
SELECT set_config('lock_timeout', '5s', true);

CREATE INDEX IF NOT EXISTS idx_salary_absence_days_company_updated_at
  ON public.salary_absence_days (company_id, updated_at, id);

CREATE INDEX IF NOT EXISTS idx_salary_worked_days_company_updated_at
  ON public.salary_worked_days (company_id, updated_at, id);
