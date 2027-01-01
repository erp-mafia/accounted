-- =============================================================================
-- The writer-role guards ask about the row's company before an update as well
-- as after it
--
-- enforce_company_writer_role() and enforce_company_writer_role_via_parent()
-- (20260902093000): a write needs a writing role in the row's company. An
-- update has the row before it and the row after it, and needs a writing role
-- in the company of each. A child table takes its company from the parent named
-- in TG_ARGV: the parent the row had, and the parent it gets.
--
-- When the company is the same before and after, which is almost every update,
-- one lookup runs, as before. Unchanged: server code, cron, migrations and
-- trigger cascades pass, and a row without a company is left to the table's own
-- policies.
-- pg-test: tests/pg/writer-role-guard-update.pg.test.ts
-- =============================================================================

CREATE OR REPLACE FUNCTION public.enforce_company_writer_role()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_before uuid;
  v_after uuid;
  v_refused uuid;
BEGIN
  IF NOT public.jwt_caller_is_end_user() OR pg_trigger_depth() > 1 THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;

  IF TG_OP <> 'INSERT' THEN v_before := OLD.company_id; END IF;
  IF TG_OP <> 'DELETE' THEN v_after := NEW.company_id; END IF;

  IF v_before IS NOT NULL AND NOT public.caller_can_write_company(v_before) THEN
    v_refused := v_before;
  ELSIF v_after IS NOT NULL AND v_after IS DISTINCT FROM v_before
    AND NOT public.caller_can_write_company(v_after) THEN
    v_refused := v_after;
  END IF;

  IF v_refused IS NOT NULL THEN
    RAISE EXCEPTION 'row-level security: no write access to company % for % on %', v_refused, TG_OP, TG_TABLE_NAME
      USING ERRCODE = '42501';
  END IF;

  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$;

-- Child tables: resolve company_id through the parent named in TG_ARGV, for the
-- parent the row had and the parent it gets.
CREATE OR REPLACE FUNCTION public.enforce_company_writer_role_via_parent()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_before uuid;
  v_after uuid;
  v_parent uuid;
  v_company uuid;
BEGIN
  IF NOT public.jwt_caller_is_end_user() OR pg_trigger_depth() > 1 THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;

  IF TG_OP <> 'INSERT' THEN v_before := (to_jsonb(OLD) ->> TG_ARGV[1])::uuid; END IF;
  IF TG_OP <> 'DELETE' THEN v_after := (to_jsonb(NEW) ->> TG_ARGV[1])::uuid; END IF;
  IF v_after = v_before THEN v_after := NULL; END IF;

  FOREACH v_parent IN ARRAY ARRAY[v_before, v_after] LOOP
    CONTINUE WHEN v_parent IS NULL;
    EXECUTE format('SELECT company_id FROM public.%I WHERE id = $1', TG_ARGV[0])
      INTO v_company USING v_parent;
    IF v_company IS NOT NULL AND NOT public.caller_can_write_company(v_company) THEN
      RAISE EXCEPTION 'row-level security: no write access to company % for % on %', v_company, TG_OP, TG_TABLE_NAME
        USING ERRCODE = '42501';
    END IF;
  END LOOP;

  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$;
