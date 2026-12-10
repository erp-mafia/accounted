-- A salary run whose pay lines come finished from another system
-- (lib/salary/external-pay-lines.ts).
--
-- A company that runs its time reporting, kollektivavtal and pay rules in its
-- own system (a staffing or field-service platform) calculates every pay line
-- there: Grundlön or Timlön, sjukavdrag, karensavdrag, sjuklön, VAB,
-- tjänstledighet, OB, övertid, semester. On an ordinary run the calculation
-- derives those rows itself from the employee, the absence register, the
-- worked days and the premium rules, and refuses them as hand-entered lines,
-- so such a system had to send part of the pay as time and part as money.
--
-- external_pay_lines marks a run whose payslip lines are taken as given: the
-- calculation derives no pay row and prices no base pay from the employee,
-- and the line commands accept every type a payslip can carry. Tax,
-- arbetsgivaravgifter, öresavrundning, the vacation accrual, the booking and
-- the AGI are calculated from those lines as on any run. The absence register
-- is still read for the AGI frånvarouppgifter, the sick-pay notices and the
-- semesterlönegrundande hours of hourly pay, but prices no deduction. The
-- one pay row still derived is the semesterlön of the rörliga lönedelar under
-- sammalöneregeln, which the calculation accrues from those lines itself.
--
-- Set when the run is created (and carried to its correction run), never
-- changed: a run switched over would keep the rows the calculation derived
-- before, now read as given lines. Additive: the column defaults to false,
-- so every existing run keeps its meaning, and code that does not know the
-- column never writes it.

ALTER TABLE public.salary_runs
  ADD COLUMN IF NOT EXISTS external_pay_lines boolean NOT NULL DEFAULT false;

COMMENT ON COLUMN public.salary_runs.external_pay_lines IS
  'The payslip lines come finished from another system: the calculation takes every line as given and derives no pay row but the semesterlön of rörliga lönedelar it accrues itself (lib/salary/external-pay-lines.ts). Set at creation only.';

-- Written once. salary_runs_update lets any company writer PATCH a run, so
-- the database, not only the application, keeps the mark as the run was
-- created with: no caller can switch an existing run over or back.
CREATE OR REPLACE FUNCTION public.salary_runs_external_pay_lines_write_once()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF NEW.external_pay_lines IS DISTINCT FROM OLD.external_pay_lines THEN
    RAISE EXCEPTION 'Whether the pay lines of salary run % are given is set when the run is created and cannot change', OLD.id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS salary_runs_external_pay_lines_write_once ON public.salary_runs;
CREATE TRIGGER salary_runs_external_pay_lines_write_once
  BEFORE UPDATE OF external_pay_lines
  ON public.salary_runs
  FOR EACH ROW
  EXECUTE FUNCTION public.salary_runs_external_pay_lines_write_once();

NOTIFY pgrst, 'reload schema';
