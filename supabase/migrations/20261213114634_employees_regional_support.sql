-- Regionalt stöd per employee: the avdrag is for work at a fast driftställe in
-- a stödområde only (lagen (2001:1170) 2 § and 5 § second paragraph), so a company with employees both
-- inside and outside one declares the employees inside.
--
-- Until now company_settings.salary_regional_support (20261026110000) was one
-- answer for every employee: a company with a mixed staff could claim the
-- avdrag for people outside the stödområde, or not at all.
--
-- employees.regional_support: this employee works at a fast driftställe in a
-- stödområde. Read only while the company's setting is on. A salary run
-- calculated with it on freezes the ids of the employees who count into
-- salary_runs.calculation_params, next to the setting, and FK471, FK476, the
-- booked avdrag on 7510 and the avgifter report read that list
-- (src/lib/salary/regional-support.ts). A run calculated before this has no
-- list and keeps counting every employee, as it was booked and declared.
--
-- DEFAULT false: the avdrag is claimed for an employee only once the employer
-- has said so. A company that has the setting on has already said it, for all
-- its employees, so they start ticked and its next run is unchanged.
--
-- The tick decides a booking, so it belongs to the behandlingshistorik (BFL 5
-- kap 11 §, BFNAR 2013:2 p. 9.16) like the rest of the pay basis:
-- audit_employee_pay_basis() is restated from 20261101003400 with one more
-- key. After the UPDATE below on purpose: carrying over the company's own
-- answer is not a change anybody made, and must not be logged as one.
--
-- employees is written by every employee edit: fail the migration job instead
-- of queueing those writes behind a long lock.
--
-- pg-test: tests/pg/employees-regional-support.pg.test.ts

SET lock_timeout = '5s';

ALTER TABLE public.employees
  ADD COLUMN IF NOT EXISTS regional_support boolean NOT NULL DEFAULT false;

COMMENT ON COLUMN public.employees.regional_support IS
  'Regionalt stöd (lag 2001:1170): the employee works at a fast driftställe in a stödområde. Counted in FK471/FK476 when company_settings.salary_regional_support is on.';

UPDATE public.employees e
   SET regional_support = true
  FROM public.company_settings s
 WHERE s.company_id = e.company_id
   AND s.salary_regional_support
   AND NOT e.regional_support;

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
    'tax_table_number', 'tax_column', 'is_sidoinkomst',
    'jamkning_percentage', 'jamkning_valid_from', 'jamkning_valid_to',
    'extra_tax_amount', 'extra_tax_percentage',
    'f_skatt_status', 'f_skatt_verified_at',
    'vacation_rule', 'vacation_days_per_year', 'vacation_days_saved',
    'vacation_pay_rate', 'semestertillagg_rate',
    'housing_benefit_type', 'vaxa_stod_eligible', 'vaxa_stod_start', 'vaxa_stod_end',
    'regional_support',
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
