-- A salary run is approved only with the roster the approval checked.
--
-- The approval (lib/salary/approve-run.ts) reads the run's roster, checks
-- every row (a calculation, a net pay of at least 0, bank details) and then
-- moves the run to approved. The move was an update conditioned on the run's
-- status only. Every write to an input of the calculation clears the rows it
-- reaches (lib/salary/invalidate-calculation.ts), so a clear that landed
-- between the check and the move went unseen: the run was approved with a
-- row whose calculation had just been cleared, and its payout and its
-- verifikat came from figures that no longer matched the inputs.
--
-- approve_salary_run is the move, held to the roster as the approval checked
-- it: the same rows, each still at the updated_at the approval read (the
-- sre_updated_at trigger moves it on every write of the row, a clear
-- included), and every one calculated. It locks the run and then every row
-- of its roster (FOR SHARE): a clear, a calculation's save or a review
-- override still in flight is waited for and then seen, and none lands
-- between the check and the approval's commit. One row back is the approved
-- run. No row means nothing changed: the run is not in p_from_status
-- (another approval won, it was sent back), or its roster is not the one
-- checked. A write that found the run before approval and lands after the
-- commit is the writer's to hold (accounted#5082).
--
-- SECURITY INVOKER: RLS and the writer-role trigger apply to the caller as
-- they did to the update this replaces, and approved_by is the caller's
-- value, as it was there. tests/pg/salary-approval-holds-to-check.pg.test.ts
-- drives it.

CREATE OR REPLACE FUNCTION public.approve_salary_run(
  p_company_id uuid,
  p_salary_run_id uuid,
  p_from_status text,
  p_roster jsonb,
  p_approved_by uuid
)
RETURNS SETOF public.salary_runs
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $function$
DECLARE
  v_run public.salary_runs;
BEGIN
  -- The run, locked for the rest of the call: a second approval waits here
  -- and then finds it moved on.
  PERFORM 1
     FROM public.salary_runs
    WHERE id = p_salary_run_id
      AND company_id = p_company_id
      AND status = p_from_status
      AND status IN ('draft', 'review')
      FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RETURN;
  END IF;

  -- Every row of the roster, locked until the approval commits. The checks
  -- below each read what is committed once the locks are held.
  PERFORM 1
     FROM public.salary_run_employees
    WHERE salary_run_id = p_salary_run_id
      AND company_id = p_company_id
      FOR SHARE;

  -- A row without a calculation, a row the approval did not check or read at
  -- another updated_at, or a row it checked that is gone.
  IF EXISTS (
       SELECT 1
         FROM public.salary_run_employees sre
        WHERE sre.salary_run_id = p_salary_run_id
          AND sre.company_id = p_company_id
          AND (sre.calculation_breakdown IS NULL
               OR NOT EXISTS (
                    SELECT 1
                      FROM jsonb_to_recordset(p_roster) AS checked(id uuid, updated_at timestamptz)
                     WHERE checked.id = sre.id
                       AND checked.updated_at = sre.updated_at)))
     OR (SELECT count(*)
           FROM public.salary_run_employees
          WHERE salary_run_id = p_salary_run_id
            AND company_id = p_company_id)
        <> (SELECT count(DISTINCT checked.id)
              FROM jsonb_to_recordset(p_roster) AS checked(id uuid))
  THEN
    RETURN;
  END IF;

  UPDATE public.salary_runs
     SET status = 'approved',
         approved_by = p_approved_by,
         approved_at = now()
   WHERE id = p_salary_run_id
     AND company_id = p_company_id
     AND status = p_from_status
  RETURNING * INTO v_run;
  IF FOUND THEN
    RETURN NEXT v_run;
  END IF;
END
$function$;

COMMENT ON FUNCTION public.approve_salary_run(uuid, uuid, text, jsonb, uuid) IS
  'Move a salary run from draft or review to approved, only while every roster row is the one the approval checked (p_roster: id and updated_at as read) and calculated. Returns the approved run, or no row when the run is not in p_from_status or its roster changed since the check (lib/salary/approve-run.ts).';

REVOKE ALL ON FUNCTION public.approve_salary_run(uuid, uuid, text, jsonb, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.approve_salary_run(uuid, uuid, text, jsonb, uuid) TO authenticated, service_role;

NOTIFY pgrst, 'reload schema';
