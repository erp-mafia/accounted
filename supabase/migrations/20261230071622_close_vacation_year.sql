-- The register half of a semesterårsavslut in one transaction.
--
-- Closing a vacation year writes three things: the closure row with the frozen
-- report, 'closed' on the year's balances, and the next year's balances with
-- the days that roll over. They were three requests. When the second or the
-- third failed, the closure row stood: the year answered "already closed" for
-- good, while the saved days had not been carried to the new year and the
-- adjustment of the vacation liability was never booked.
--
-- Together they are written or not written at all, so a close that failed can
-- be run again. The caller names the closure (p_closure_id), so that it can look
-- for it when the answer was lost on the way back.
--
-- SECURITY INVOKER: row level security and the writer role triggers on both
-- tables judge the caller, as they did for the three requests.

CREATE OR REPLACE FUNCTION public.close_vacation_year(
  p_closure_id          uuid,
  p_company_id          uuid,
  p_vacation_year_start date,
  p_next_year_start     date,
  p_user_id             uuid,
  p_report              jsonb,
  p_next_balances       jsonb
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
BEGIN
  -- UNIQUE (company_id, vacation_year_start) is the replay anchor: a second
  -- close of the year ends here with 23505.
  INSERT INTO public.vacation_year_closures (id, company_id, vacation_year_start, closed_by, report)
  VALUES (p_closure_id, p_company_id, p_vacation_year_start, p_user_id, p_report);

  UPDATE public.employee_vacation_balances
     SET status = 'closed'
   WHERE company_id = p_company_id
     AND vacation_year_start = p_vacation_year_start;

  -- Over a row the new year may have already (seeded by a booked run).
  -- taken_days is recomputed from the booked runs right after, by the caller.
  -- Unpaid days lapse, förskott was a cutover-only grant, and the new year's
  -- saved days start unconsumed.
  INSERT INTO public.employee_vacation_balances (
    company_id, employee_id, vacation_year_start, entitled_days, accrued_days, taken_days,
    saved_days, forced_payout_days, status, unpaid_days, advance_days, saved_days_taken
  )
  SELECT p_company_id, b.employee_id, p_next_year_start, b.entitled_days, 0, 0,
         b.saved_days, b.forced_payout_days, 'open', 0, 0, '{}'::jsonb
    FROM jsonb_to_recordset(p_next_balances)
      AS b(employee_id uuid, entitled_days numeric, saved_days jsonb, forced_payout_days numeric)
  ON CONFLICT (company_id, employee_id, vacation_year_start) DO UPDATE
    SET entitled_days      = EXCLUDED.entitled_days,
        accrued_days       = EXCLUDED.accrued_days,
        taken_days         = EXCLUDED.taken_days,
        saved_days         = EXCLUDED.saved_days,
        forced_payout_days = EXCLUDED.forced_payout_days,
        status             = EXCLUDED.status,
        unpaid_days        = EXCLUDED.unpaid_days,
        advance_days       = EXCLUDED.advance_days,
        saved_days_taken   = EXCLUDED.saved_days_taken;

  RETURN p_closure_id;
END;
$$;

COMMENT ON FUNCTION public.close_vacation_year(uuid, uuid, date, date, uuid, jsonb, jsonb) IS
  'Closes a vacation year in the register: the closure with its frozen report, the year''s balances closed and the next year''s opened with the days that roll over. All or nothing. Books nothing.';

REVOKE ALL ON FUNCTION public.close_vacation_year(uuid, uuid, date, date, uuid, jsonb, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.close_vacation_year(uuid, uuid, date, date, uuid, jsonb, jsonb) TO authenticated, service_role;

NOTIFY pgrst, 'reload schema';
