-- A payslip line for milersättning names the trips it pays, and hands them
-- back when it goes.
--
-- Lägg till i lönekörning (pushMileageToSalaryRun,
-- lib/mileage/mileage-service.ts) marked the körjournal trips booked onto the
-- run and then inserted the line that pays them. Nothing tied the two:
--   - the line or the employee taken off the draft again left the trips booked
--     on a run that no longer paid them, and no screen could free them;
--   - the draft itself could not be deleted: ON DELETE SET NULL on
--     mileage_trips.salary_run_id is an update of a booked trip, which
--     enforce_booked_mileage_trip_immutability refuses;
--   - a push that stopped between its two writes left the same state.
--
-- Now the line carries the ids. Inserting it claims the trips in the same
-- statement, all of them or none; deleting it, also through its employee or
-- its run, returns them to draft. The revert is the one the immutability
-- trigger allows: a trip without a verifikat, detached from the run in the
-- same update.
--
-- pg-test: tests/pg/mileage-trips-follow-the-pay-line.pg.test.ts.

ALTER TABLE public.salary_line_items ADD COLUMN source_mileage_trip_ids uuid[];

COMMENT ON COLUMN public.salary_line_items.source_mileage_trip_ids IS
  'The körjournal trips the line pays. Claimed when the line is inserted, returned to draft when it is deleted. Not carried to a correction run: the original line keeps them.';

CREATE FUNCTION public.salary_line_claims_mileage_trips()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_claimed integer;
BEGIN
  UPDATE public.mileage_trips t
     SET status = 'booked', salary_run_id = sre.salary_run_id
    FROM public.salary_run_employees sre
   WHERE sre.id = NEW.salary_run_employee_id
     AND t.id = ANY (NEW.source_mileage_trip_ids)
     AND t.company_id = NEW.company_id
     AND t.status = 'draft';
  GET DIAGNOSTICS v_claimed = ROW_COUNT;
  IF v_claimed <> cardinality(NEW.source_mileage_trip_ids) THEN
    RAISE EXCEPTION 'MILEAGE_TRIPS_CHANGED'
      USING ERRCODE = 'PT409',
            DETAIL = 'a trip was booked or deleted since the push read it';
  END IF;
  RETURN NULL;
END;
$function$;

CREATE FUNCTION public.salary_line_releases_mileage_trips()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
BEGIN
  UPDATE public.mileage_trips t
     SET status = 'draft', salary_run_id = NULL
   WHERE t.id = ANY (OLD.source_mileage_trip_ids)
     AND t.company_id = OLD.company_id
     AND t.status = 'booked'
     AND t.journal_entry_id IS NULL;
  RETURN NULL;
END;
$function$;

-- Before the run goes, so ON DELETE SET NULL finds no booked trip to refuse.
-- Also frees trips pushed before the line carried their ids.
CREATE FUNCTION public.salary_run_releases_mileage_trips()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
BEGIN
  UPDATE public.mileage_trips t
     SET status = 'draft', salary_run_id = NULL
   WHERE t.salary_run_id = OLD.id
     AND t.company_id = OLD.company_id
     AND t.status = 'booked'
     AND t.journal_entry_id IS NULL;
  RETURN OLD;
END;
$function$;

-- Postgres checks EXECUTE on a trigger function only at CREATE TRIGGER:
-- nothing calls these directly.
REVOKE ALL ON FUNCTION public.salary_line_claims_mileage_trips() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.salary_line_releases_mileage_trips() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.salary_run_releases_mileage_trips() FROM PUBLIC, anon, authenticated;

CREATE TRIGGER salary_line_claims_mileage_trips
  AFTER INSERT ON public.salary_line_items
  FOR EACH ROW WHEN (NEW.source_mileage_trip_ids IS NOT NULL)
  EXECUTE FUNCTION public.salary_line_claims_mileage_trips();

CREATE TRIGGER salary_line_releases_mileage_trips
  AFTER DELETE ON public.salary_line_items
  FOR EACH ROW WHEN (OLD.source_mileage_trip_ids IS NOT NULL)
  EXECUTE FUNCTION public.salary_line_releases_mileage_trips();

CREATE TRIGGER salary_run_releases_mileage_trips
  BEFORE DELETE ON public.salary_runs
  FOR EACH ROW EXECUTE FUNCTION public.salary_run_releases_mileage_trips();

NOTIFY pgrst, 'reload schema';
