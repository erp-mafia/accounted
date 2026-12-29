-- A1 certificate per employee: somebody who works in Sweden and is insured in
-- another EU/EEA country or Switzerland has no arbetsgivaravgifter and
-- ordinary skatteavdrag (src/lib/salary/foreign-social-insurance.ts).
--
-- Until now every payslip of such an employee was adjusted by hand in every
-- salary run, and nothing said when the certificate had run out.
--
-- employees.foreign_social_insurance_from and _to: the first and last day of
-- the certificate, both or neither, in order. NULL for everybody until somebody
-- enters them, so nobody's pay changes.
--
-- salary_run_employees.avgifter_category gets the value the calculation
-- freezes on a payslip the certificate covers, so the AGI declares the month as
-- it was calculated whatever the dates say later. The new CHECK allows
-- everything the one from 20261220180537 did, so the stored rows cannot break
-- it. NOT VALID skips the scans under this file's locks; 20261229034100
-- validates both in a transaction of its own.
--
-- The dates decide a booking and a declaration, so they belong to the
-- behandlingshistorik (BFL 5 kap 11 §, BFNAR 2013:2 p. 9.16) like the rest of
-- the pay basis: audit_employee_pay_basis() is restated from 20261223150507
-- with two more keys.
--
-- pg-test: tests/pg/employees-foreign-social-insurance.pg.test.ts

SET lock_timeout = '5s';

ALTER TABLE public.employees
  ADD COLUMN IF NOT EXISTS foreign_social_insurance_from date,
  ADD COLUMN IF NOT EXISTS foreign_social_insurance_to date;

ALTER TABLE public.employees
  DROP CONSTRAINT IF EXISTS employees_foreign_social_insurance_dates_check;
ALTER TABLE public.employees
  ADD CONSTRAINT employees_foreign_social_insurance_dates_check
  CHECK (
    (foreign_social_insurance_from IS NULL) = (foreign_social_insurance_to IS NULL)
    AND (foreign_social_insurance_from IS NULL OR foreign_social_insurance_from <= foreign_social_insurance_to)
  )
  NOT VALID;

COMMENT ON COLUMN public.employees.foreign_social_insurance_from IS
  'First day of an A1 certificate from another country. Pay for days it covers: no arbetsgivaravgifter, ordinary skatteavdrag, AGI FK131.';
COMMENT ON COLUMN public.employees.foreign_social_insurance_to IS
  'Last day of the A1 certificate; set together with foreign_social_insurance_from.';

ALTER TABLE public.salary_run_employees
  DROP CONSTRAINT IF EXISTS salary_run_employees_avgifter_category_check;
ALTER TABLE public.salary_run_employees
  ADD CONSTRAINT salary_run_employees_avgifter_category_check
  CHECK (avgifter_category IN ('standard', 'reduced_65plus', 'youth', 'vaxa_stod', 'exempt', 'sports_compensation', 'foreign_social_insurance'))
  NOT VALID;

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
    'foreign_social_insurance_from', 'foreign_social_insurance_to',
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
