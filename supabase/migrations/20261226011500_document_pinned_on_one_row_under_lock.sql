-- pg-test: tests/pg/pin-document-on-transaction.pg.test.ts
-- A document is pinned to a bank row in one step, under a lock.
--
-- A document backs one bank row at a time. The application read who held it,
-- took it off that row and pinned it to the new one in separate statements.
-- Two approvals at the same moment both read "nobody" and both pinned the
-- same document. A document sits on one verifikat, so the other verifikat was
-- booked without its underlag (BFL 5 kap 6-7 §§). A document could also be
-- moved off a row whose own approval had pinned it and was about to book it.
--
-- pin_document_on_transaction does the check, the move and the pin in one
-- transaction. It locks the bank rows and then the document, so the second
-- caller waits and then sees what the first one did. The caller decides on
-- what it read (move, copy or refuse) and passes that along; when something
-- else is true by now, nothing is written and the caller decides again:
--
--   'pinned'             done; journal_entry_id is the row's own booking
--   'changed'            another row or verifikat holds the document by now
--   'being_booked'       a row the document would leave is being booked by an
--                        approval under way
--   'transaction_not_found', 'document_not_found'
--
-- No unique index on transactions.document_id: the rows of one
-- samlingsverifikat share their document, and older rows may share one too.
--
-- Proposals are locked first, then rows, then documents, each in id order.
-- Rows come before documents because that is the order an update of
-- transactions.document_id takes them in, through its trigger
-- (enforce_transactions_document_immutability), so the two never deadlock.
--
-- SECURITY INVOKER: the row policies decide what a signed-in caller reaches,
-- as for the statements this replaces. New function only; nothing that runs
-- today changes.
CREATE FUNCTION public.pin_document_on_transaction(
  p_company_id uuid,
  p_transaction_id uuid,
  p_document_id uuid,
  -- The verifikat the caller read the document on; null for none.
  p_document_entry_id uuid,
  -- The other rows the caller read as holding the document: it leaves them.
  p_leaves_transaction_ids uuid[]
)
RETURNS TABLE (outcome text, journal_entry_id uuid)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, public
AS $function$
DECLARE
  v_leaves uuid[] := array_remove(coalesce(p_leaves_transaction_ids, '{}'), p_transaction_id);
  v_pinned_document_id uuid;
  v_transaction_entry_id uuid;
  v_document_entry_id uuid;
BEGIN
  -- A row the document would leave keeps it while an approval books that row.
  -- An approval starts by claiming its proposal. With the waiting ones locked
  -- it either has claimed by now, and is seen here, or claims after the move
  -- and reads the row without the document. Asked before any bank row is
  -- locked: a booking refuses a row that somebody else holds (NOWAIT).
  IF p_document_entry_id IS NULL AND cardinality(v_leaves) > 0 THEN
    PERFORM 1
       FROM public.pending_operations o
      WHERE o.company_id = p_company_id
        AND o.status = 'pending'
        AND o.operation_type = 'categorize_transaction'
        AND o.params ->> 'transaction_id' = ANY (v_leaves::text[])
      ORDER BY o.id
        FOR NO KEY UPDATE;

    IF EXISTS (
      SELECT 1
        FROM public.pending_operations o
       WHERE o.company_id = p_company_id
         AND o.status = 'committing'
         AND o.operation_type = 'categorize_transaction'
         AND o.params ->> 'transaction_id' = ANY (v_leaves::text[])
    ) THEN
      RETURN QUERY SELECT 'being_booked'::text, NULL::uuid;
      RETURN;
    END IF;
  END IF;

  PERFORM 1
     FROM public.transactions t
    WHERE t.company_id = p_company_id
      AND t.id = ANY (v_leaves || p_transaction_id)
    ORDER BY t.id
      FOR NO KEY UPDATE;

  SELECT t.document_id, t.journal_entry_id
    INTO v_pinned_document_id, v_transaction_entry_id
    FROM public.transactions t
   WHERE t.company_id = p_company_id
     AND t.id = p_transaction_id
     FOR NO KEY UPDATE;
  -- Locked above; asked with the lock again because a row the caller may read
  -- but not change (a viewer) is then no row either.
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'transaction_not_found'::text, NULL::uuid;
    RETURN;
  END IF;

  -- The document, and the one the row lets go of (its trigger locks that one).
  PERFORM 1
     FROM public.document_attachments d
    WHERE d.company_id = p_company_id
      AND d.id IN (p_document_id, v_pinned_document_id)
    ORDER BY d.id
      FOR NO KEY UPDATE;

  SELECT d.journal_entry_id
    INTO v_document_entry_id
    FROM public.document_attachments d
   WHERE d.company_id = p_company_id
     AND d.id = p_document_id;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'document_not_found'::text, NULL::uuid;
    RETURN;
  END IF;

  IF v_document_entry_id IS DISTINCT FROM p_document_entry_id THEN
    RETURN QUERY SELECT 'changed'::text, NULL::uuid;
    RETURN;
  END IF;

  -- On a verifikat already the document leaves no row: every pin on it stays.
  IF v_document_entry_id IS NULL THEN
    -- A row holds it by its own pin, or by the document's inbox item matched
    -- to it: either one puts the document on the row's verifikat.
    IF EXISTS (
      SELECT 1
        FROM public.transactions t
       WHERE t.company_id = p_company_id
         AND t.document_id = p_document_id
         AND t.id <> p_transaction_id
         AND t.id <> ALL (v_leaves)
    ) OR EXISTS (
      SELECT 1
        FROM public.invoice_inbox_items i
       WHERE i.company_id = p_company_id
         AND i.document_id = p_document_id
         AND i.matched_transaction_id <> p_transaction_id
         AND i.matched_transaction_id <> ALL (v_leaves)
         AND i.created_journal_entry_id IS NULL
         AND i.created_supplier_invoice_id IS NULL
    ) OR EXISTS (
      -- A row it would leave is booked by now: the document is that verifikat's.
      SELECT 1
        FROM public.bank_row_anchors a
       WHERE a.company_id = p_company_id
         AND a.transaction_id = ANY (v_leaves)
    ) THEN
      RETURN QUERY SELECT 'changed'::text, NULL::uuid;
      RETURN;
    END IF;

    IF cardinality(v_leaves) > 0 THEN
      UPDATE public.transactions t
         SET document_id = NULL
       WHERE t.company_id = p_company_id
         AND t.id = ANY (v_leaves)
         AND t.document_id = p_document_id;

      UPDATE public.invoice_inbox_items i
         SET matched_transaction_id = NULL
       WHERE i.company_id = p_company_id
         AND i.document_id = p_document_id
         AND i.matched_transaction_id = ANY (v_leaves)
         AND i.created_journal_entry_id IS NULL
         AND i.created_supplier_invoice_id IS NULL;
    END IF;
  END IF;

  UPDATE public.transactions t
     SET document_id = p_document_id
   WHERE t.company_id = p_company_id
     AND t.id = p_transaction_id;

  RETURN QUERY SELECT 'pinned'::text, v_transaction_entry_id;
END;
$function$;

COMMENT ON FUNCTION public.pin_document_on_transaction(uuid, uuid, uuid, uuid, uuid[]) IS
  'Pins a document to a bank row and takes it off the rows named, under a lock. Writes nothing and answers changed or being_booked when what the caller read is no longer true.';

REVOKE ALL ON FUNCTION public.pin_document_on_transaction(uuid, uuid, uuid, uuid, uuid[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.pin_document_on_transaction(uuid, uuid, uuid, uuid, uuid[]) TO authenticated, service_role;

NOTIFY pgrst, 'reload schema';
