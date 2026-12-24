-- FoU-avdrag (forskningsavdrag) in the monthly salary run: 20 % of the pay of a
-- person who works with research or development, off the arbetsgivaravgifter
-- (lag 2023:747, src/lib/salary/rd-deduction.ts).
--
-- Until now an employer made it by adjusting the avgift by hand in every
-- salary run, which left the AGI without its two boxes (FK470 and FK475).
--
-- employees.rd_deduction: the person works with FoU, so every salary run asks
-- whether the month met 7 §. DEFAULT false: nobody is asked until somebody
-- says so, and the tick alone never makes an avdrag.
--
-- salary_run_employees.rd_month: the employer's answer for the payout month,
-- with who gave it and when. It is what the avdrag rests on, so it is kept on
-- the payslip and copied to a correction of it. NULL = not answered = no
-- avdrag.
--
-- salary_run_employees.rd_month_period: the month the answer is about. A run
-- can move to another payout month, also in the moment an answer is saved, and
-- an answer about December says nothing about January: it counts only while
-- the run is paid out in the month it names.
--
-- All nullable without a default, so no stored row is rewritten, and the
-- CHECKs hold for all of them (NULL).
--
-- The tick decides what a run asks and so what is booked and declared: it
-- belongs to the behandlingshistorik (BFL 5 kap 11 §, BFNAR 2013:2 p. 9.16)
-- like the rest of the pay basis. audit_employee_pay_basis() is restated from
-- 20261220180537 with one more key.
--
-- pg-test: tests/pg/salary-rd-deduction.pg.test.ts

SET lock_timeout = '5s';

ALTER TABLE public.employees
  ADD COLUMN IF NOT EXISTS rd_deduction boolean NOT NULL DEFAULT false;

COMMENT ON COLUMN public.employees.rd_deduction IS
  'Works with research or development: every salary run asks whether the month gives FoU-avdrag (lag 2023:747). The tick alone makes no avdrag.';

ALTER TABLE public.salary_run_employees
  ADD COLUMN IF NOT EXISTS rd_month text
    CONSTRAINT salary_run_employees_rd_month_check
    CHECK (rd_month IN ('hours_met', 'four_months_before', 'not_met')),
  ADD COLUMN IF NOT EXISTS rd_month_period text,
  ADD COLUMN IF NOT EXISTS rd_month_set_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS rd_month_set_at timestamptz;

-- An answer always names its month, and a month without an answer is nothing.
ALTER TABLE public.salary_run_employees
  DROP CONSTRAINT IF EXISTS salary_run_employees_rd_month_period_check,
  ADD CONSTRAINT salary_run_employees_rd_month_period_check
    CHECK ((rd_month IS NULL) = (rd_month_period IS NULL) AND rd_month_period ~ '^[0-9]{4}-(0[1-9]|1[0-2])$');

COMMENT ON COLUMN public.salary_run_employees.rd_month IS
  'The employer''s answer for the payout month, 7 § lag (2023:747): hours_met (at least half the time and 15 hours was FoU), four_months_before (hours met in each of the four months before), not_met. NULL = not answered, no avdrag.';
COMMENT ON COLUMN public.salary_run_employees.rd_month_period IS
  'The payout month (YYYY-MM) the rd_month answer is about. The answer counts only while the run is paid out in it.';
COMMENT ON COLUMN public.salary_run_employees.rd_month_set_by IS 'Who gave the rd_month answer.';
COMMENT ON COLUMN public.salary_run_employees.rd_month_set_at IS 'When the rd_month answer was given.';

CREATE OR REPLACE FUNCTION public.audit_employee_pay_basis()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  -- The pay basis. Keep in step with EMPLOYEE_PAY_FIELDS in
  -- src/lib/reports/behandlingshistorik.ts (a unit test compares them).
  c_pay_keys CONSTANT text[] := ARRAY[
    'employment_type', 'personnel_category', 'employment_start', 'employment_end',
    'employment_degree', 'hours_per_week', 'workdays_per_week',
    'salary_type', 'monthly_salary', 'hourly_rate',
    'tax_table_number', 'tax_column', 'is_sidoinkomst', 'sports_compensation',
    'jamkning_percentage', 'jamkning_valid_from', 'jamkning_valid_to',
    'extra_tax_amount', 'extra_tax_percentage',
    'f_skatt_status', 'f_skatt_verified_at',
    'vacation_rule', 'vacation_days_per_year', 'vacation_days_saved',
    'vacation_pay_rate', 'semestertillagg_rate',
    'housing_benefit_type', 'vaxa_stod_eligible', 'vaxa_stod_start', 'vaxa_stod_end',
    'regional_support', 'rd_deduction',
    'fora_fok_id', 'fora_fok_start_date', 'default_dimensions', 'is_active'];
  -- Whose pay it is: stored with the pay basis, never compared.
  c_identity_keys CONSTANT text[] := ARRAY['first_name', 'last_name'];
  v_old_state   jsonb;
  v_new_state   jsonb;
  v_user_id     uuid;
  v_session     uuid;
  v_actor_type  text;
  v_actor_label text;
  v_request     record;
BEGIN
  -- Same teardown guard as write_audit_log() (20260807130000).
  IF current_setting('gnubok.sandbox_cleanup', true) = 'true' THEN
    RETURN NEW;
  END IF;

  SELECT coalesce(jsonb_object_agg(e.key, e.value), '{}'::jsonb)
    INTO v_new_state
    FROM jsonb_each(to_jsonb(NEW)) e
   WHERE e.key = ANY (c_pay_keys || c_identity_keys);

  IF TG_OP = 'UPDATE' THEN
    SELECT coalesce(jsonb_object_agg(e.key, e.value), '{}'::jsonb)
      INTO v_old_state
      FROM jsonb_each(to_jsonb(OLD)) e
     WHERE e.key = ANY (c_pay_keys || c_identity_keys);
    -- An edit of the address, bank account, e-mail or name only: no pay
    -- basis changed, nothing to log.
    IF (v_old_state - c_identity_keys) = (v_new_state - c_identity_keys) THEN
      RETURN NEW;
    END IF;
  END IF;

  -- WHO, as in write_audit_log (20261031202000): the session's user, else the
  -- person a service-role request acts for, else the row's user_id; the
  -- credential the RPC was handed, else the request's, else 'user'.
  v_user_id := NEW.user_id;
  v_actor_type := nullif(current_setting('gnubok.actor_type', true), '');
  v_actor_label := nullif(current_setting('gnubok.actor_label', true), '');
  v_session := auth.uid();
  IF v_session IS NOT NULL THEN
    v_user_id := v_session;
  ELSE
    SELECT r.user_id, r.actor_type, r.actor_label INTO v_request
      FROM public.service_request_actor() r;
    v_user_id := COALESCE(v_request.user_id, v_user_id);
    IF v_actor_type IS NULL AND v_request.actor_type IS NOT NULL THEN
      v_actor_type := v_request.actor_type;
      v_actor_label := v_request.actor_label;
    END IF;
  END IF;

  INSERT INTO public.audit_log (
    user_id, company_id, action, table_name, record_id, actor_id,
    old_state, new_state, description, actor_type, actor_label
  )
  VALUES (
    v_user_id, NEW.company_id, TG_OP, TG_TABLE_NAME, NEW.id, v_user_id,
    v_old_state, v_new_state,
    CASE TG_OP WHEN 'INSERT' THEN 'Created employee pay basis' ELSE 'Updated employee pay basis' END,
    COALESCE(v_actor_type, 'user'),
    v_actor_label
  );

  RETURN NEW;
END;
$function$;

NOTIFY pgrst, 'reload schema';
