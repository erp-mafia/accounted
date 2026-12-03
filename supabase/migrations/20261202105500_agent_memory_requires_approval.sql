-- A company can ask that what an agent learns about it waits for a person.
--
-- 1. company_settings.agent_memory_requires_approval: off by default, so
--    nothing changes for any company until an owner or admin turns it on
--    (PATCH /api/settings/agent-memory, browser only: an agent never decides
--    how its own memory is reviewed).
-- 2. pending_operations.operation_type gains remember_fact: with the setting
--    on, gnubok_remember_fact writes the fact inactive (no agent is given it)
--    and stages it as a proposal under Att göra › Att godkänna; the approval
--    makes it active (lib/agent-context/save-fact.ts).
--
-- The CHECK uses the expand pattern of 20261128120000, with the list read
-- from the constraint's current definition, so a type added on another
-- branch is never dropped. It only grows, so validating it can fail no row.
--
-- pg-test: covered-by tests/pg/pending-operations-op-type-audit.pg.test.ts

-- Both tables are written on every save and staging: fail the migration job
-- instead of queueing writes behind a long transaction.
SELECT set_config('lock_timeout', '5s', true);

ALTER TABLE public.company_settings
  ADD COLUMN IF NOT EXISTS agent_memory_requires_approval boolean NOT NULL DEFAULT false;

COMMENT ON COLUMN public.company_settings.agent_memory_requires_approval IS
  'When true, a fact an agent saves (gnubok_remember_fact) waits as a remember_fact pending operation for a person''s approval. Set by an owner or admin in the app only.';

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
    'remember_fact'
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

ALTER TABLE public.pending_operations
  VALIDATE CONSTRAINT pending_operations_operation_type_check;

NOTIFY pgrst, 'reload schema';
