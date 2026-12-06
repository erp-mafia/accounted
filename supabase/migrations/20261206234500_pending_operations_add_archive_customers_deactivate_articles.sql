-- pending_operations.operation_type: add archive_customers and
-- deactivate_articles, staged by gnubok_archive_customers (operation
-- customers.archive, src/lib/operations/customers.ts) and
-- gnubok_deactivate_articles (operation articles.deactivate,
-- src/lib/operations/articles.ts): an agent proposes taking one customer
-- card or many off the customer list (lib/customers/archive-many.ts, card by
-- card through the rule of Arkivera on the customer card), or setting one
-- article or many inactive (lib/articles/deactivate-many.ts), and a person
-- approves the whole list at once. Nothing is booked; archive_customers is
-- medium risk like archive_supplier, deactivate_articles low like
-- update_article.
--
-- Same expand pattern as 20261206234000, with the list read from the
-- constraint's current definition, so a type added on another branch is
-- never dropped. The CHECK only grows, so validating it can fail no row. It
-- is validated in 20261206234600, in its own transaction, so the scan of the
-- table runs under SHARE UPDATE EXCLUSIVE and not under this migration's
-- ACCESS EXCLUSIVE lock: the pg-real suite asserts convalidated on this
-- constraint.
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
    'archive_customers',
    'deactivate_articles'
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
