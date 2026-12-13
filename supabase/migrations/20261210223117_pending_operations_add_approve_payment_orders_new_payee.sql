-- pending_operations.operation_type: add approve_payment_orders_new_payee,
-- staged by gnubok_request_payment_approval (operation
-- payment-orders.request-approval, src/lib/operations/payment-orders.ts): an
-- agent proposes that a person approve (attest) draft bank payments to an
-- account nobody confirmed (new, changed, an employee's first salary there).
-- Only a person approves it, in Accounted or with their own BankID through
-- the proposal's link, and approving confirms each account. Nothing reaches
-- the bank: a person still signs with BankID. High risk.
--
-- Same expand pattern as 20261210173917, with the list read from the
-- constraint's current definition, so a type added on another branch is
-- never dropped. The CHECK only grows, so validating it can fail no row. It
-- is validated in 20261210223143, in its own transaction, so the scan of the
-- table runs under SHARE UPDATE EXCLUSIVE and not under this migration's
-- ACCESS EXCLUSIVE lock: the pg-real suite asserts convalidated on this
-- constraint.
--
-- pg-test: covered-by tests/pg/pending-operations-op-type-audit.pg.test.ts

DO $$
DECLARE
  v_types text[];
  v_new text;
BEGIN
  -- pending_operations is written on every staging and approval: fail the
  -- migration job instead of queueing writes behind a long transaction. Set
  -- inside the block, so it holds for the DDL below however the runner
  -- groups the statements of this file.
  PERFORM set_config('lock_timeout', '5s', true);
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
    'approve_payment_orders_new_payee'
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
