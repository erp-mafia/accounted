-- company_roles: a role entered wrong is corrected or removed.
--
-- 20261029210000 made every role append-only: only the end date (once), the
-- registration date and details could change, and nothing was deleted. A
-- role typed in with the wrong start date, role or person could then only be
-- ended, which kept the wrong row in the history and refused the right one
-- beside it (the same person and role in periods that share a day).
--
-- A role entered by a person or seeded from the registry, with no decision
-- behind it, is the register's own entry: its person, role and dates may be
-- corrected and it may be removed. audit_log (audit_company_roles) keeps what
-- the row said. A role a signed protocol made (decision_id) or ended
-- (details.ended_by_decision_id), and a verklig huvudman (the LRVH record of
-- its assessment), keep the old rule, and the decision that ended a role
-- stays in its details: clearing it would make the row correctable again.
-- isCorrectableRole in src/lib/bolaget/role-rules.ts draws the same line.
--
-- pending_operations.operation_type gains correct_company_role and
-- remove_company_role (gnubok_correct_company_role, gnubok_remove_company_role),
-- the same expand pattern as 20261128001100, added NOT VALID here and validated
-- in 20261202150100 (pending_operations is 138k rows: the scan runs outside the
-- ACCESS EXCLUSIVE lock this file takes).
--
-- pg-test: covered-by tests/pg/bolaget-registers.pg.test.ts

CREATE OR REPLACE FUNCTION public.company_roles_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_correctable boolean;
BEGIN
  v_correctable := OLD.decision_id IS NULL
    AND OLD.role <> 'verklig_huvudman'
    AND OLD.source IN ('person', 'registry_tic')
    AND NOT (OLD.details ? 'ended_by_decision_id');

  IF TG_OP = 'DELETE' THEN
    IF v_correctable OR pg_trigger_depth() > 1 OR current_setting('gnubok.allow_delete', true) = 'true' THEN
      RETURN OLD;
    END IF;
    RAISE EXCEPTION 'COMPANY_ROLE_APPEND_ONLY: a role a protocol made or ended, or a verklig huvudman, is end-dated, never deleted'
      USING ERRCODE = 'check_violation';
  END IF;

  IF NEW.company_id IS DISTINCT FROM OLD.company_id
     OR NEW.decision_id IS DISTINCT FROM OLD.decision_id
     OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'COMPANY_ROLE_APPEND_ONLY: the company, decision and writer of a role never change'
      USING ERRCODE = 'check_violation';
  END IF;

  IF v_correctable THEN
    -- A correction: the person, role and dates may change. The row stays an
    -- entry of the register's own, never an LRVH record.
    IF NEW.role = 'verklig_huvudman' OR NEW.source NOT IN (OLD.source, 'person') THEN
      RAISE EXCEPTION 'COMPANY_ROLE_APPEND_ONLY: a corrected role stays a role entered by a person'
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.party_id IS DISTINCT FROM OLD.party_id
     OR NEW.role IS DISTINCT FROM OLD.role
     OR NEW.valid_from IS DISTINCT FROM OLD.valid_from
     OR NEW.source IS DISTINCT FROM OLD.source THEN
    RAISE EXCEPTION 'COMPANY_ROLE_APPEND_ONLY: only the end date, registration date and details of a role change'
      USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.details ? 'ended_by_decision_id'
     AND (NEW.details -> 'ended_by_decision_id') IS DISTINCT FROM (OLD.details -> 'ended_by_decision_id') THEN
    RAISE EXCEPTION 'COMPANY_ROLE_APPEND_ONLY: the decision that ended a role stays on it'
      USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.valid_to IS NOT NULL AND NEW.valid_to IS DISTINCT FROM OLD.valid_to THEN
    RAISE EXCEPTION 'COMPANY_ROLE_ALREADY_ENDED: the role has already ended'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.company_roles_guard() FROM PUBLIC, anon, authenticated;

COMMENT ON TABLE public.company_roles IS
  'Who held which role in the company and when (ABL 8 kap., LRVH). A role that ends is end-dated and kept. A role entered by a person or seeded from the registry is corrected or removed (audit_log keeps it); one a protocol made or ended, and a verklig huvudman, only end.';

-- The owner removes a role entered by mistake from the page: the user-bound
-- client needs DELETE, held to the company's writers like UPDATE.
GRANT DELETE ON TABLE public.company_roles TO authenticated;
DROP POLICY IF EXISTS "delete own-company company_roles" ON public.company_roles;
CREATE POLICY "delete own-company company_roles"
  ON public.company_roles FOR DELETE USING (
    company_id IN (SELECT public.user_company_ids()) AND public.caller_can_write_company(company_id)
  );

-- pending_operations is written on every staging and approval: fail the
-- migration job instead of queueing writes behind a long transaction.
SELECT set_config('lock_timeout', '5s', true);

DO $$
DECLARE
  v_types text[];
  v_new text;
BEGIN
  SELECT array_agg(DISTINCT m[1] ORDER BY m[1])
    INTO v_types
    FROM pg_constraint c,
         LATERAL regexp_matches(pg_get_constraintdef(c.oid), '''([a-z0-9_]+)''', 'g') AS m
   WHERE c.conrelid = 'public.pending_operations'::regclass
     AND c.conname = 'pending_operations_operation_type_check';
  IF v_types IS NULL OR cardinality(v_types) < 150 THEN
    RAISE EXCEPTION 'pending_operations_operation_type_check: expected the full list, read % values', coalesce(cardinality(v_types), 0);
  END IF;
  FOREACH v_new IN ARRAY ARRAY[
    'correct_company_role', 'remove_company_role'
  ] LOOP
    IF NOT (v_new = ANY (v_types)) THEN
      v_types := v_types || v_new;
    END IF;
  END LOOP;
  ALTER TABLE public.pending_operations DROP CONSTRAINT pending_operations_operation_type_check;
  EXECUTE format(
    'ALTER TABLE public.pending_operations ADD CONSTRAINT pending_operations_operation_type_check CHECK (operation_type IN (%s)) NOT VALID',
    (SELECT string_agg(quote_literal(t), ', ') FROM unnest(v_types) AS t)
  );
END;
$$;

NOTIFY pgrst, 'reload schema';
