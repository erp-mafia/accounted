-- pending_operations.operation_type: add set_payslip_adjustment, staged by
-- gnubok_set_payslip_adjustment (src/lib/operations/salary-run-adjustment.ts):
-- an agent proposes the salary review step's manual adjustment of one
-- employee's skatteavdrag and arbetsgivaravgifter, with its reason, and a
-- person approves it. The approval writes it through the service the app's
-- review step uses (src/lib/salary/payslip-adjustment.ts). Medium risk: it
-- changes what the run books, declares and pays, before the run is approved.
--
-- Same expand pattern as 20261202150000, with the list read from the
-- constraint's current definition, so a type added on another branch is
-- never dropped. Added NOT VALID here and validated in 20261203233100, in a
-- transaction of its own.
--
-- pg-test: covered-by tests/pg/pending-operations-op-type-audit.pg.test.ts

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
    'set_payslip_adjustment'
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
