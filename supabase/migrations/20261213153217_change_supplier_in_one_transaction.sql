-- Byt leverantör in one transaction, and payment files that name the
-- supplier their payee was worked out for.
--
-- Why
--
-- Moving a supplier invoice to the right supplier
-- (lib/supplier-invoices/change-supplier.ts) was three requests: an update of
-- the invoice guarded on what the checks read, a read again of what the row
-- cannot show (a payment row, an approval, a payment file or bank payment),
-- then the inline rättelse of the registration verifikat's text. Other writes
-- could land between them:
--
--   * a payment fact that committed after the read again stayed on the moved
--     invoice, and nothing undid it;
--   * an approval given while the invoice already stood on the new supplier
--     made the read again put the old supplier back, under that approval;
--   * two moves of one invoice each corrected the verifikat text from what
--     they had read, so the text could name one supplier and the invoice
--     another;
--   * a period lock or lock date that committed between the period check and
--     the update left the supplier changed on an invoice in a locked period.
--
-- And a payment file prepared for the old supplier, with that supplier's
-- account as its payee, could be created after the move:
-- create_supplier_payment_batch never compared the invoice's supplier with
-- the one the payee was worked out for, so the file paid a supplier the
-- invoice no longer had.
--
-- What changes
--
-- 1. change_supplier_invoice_supplier() makes the move one transaction. It
--    locks the invoice row FOR UPDATE and, under that lock:
--      a. compares the invoice with what the application's checks read: the
--         supplier, the status, the paid and remaining amount, the paid date,
--         the payment verifikat, the matched bank row, the attest mark, the
--         bank tick and the booking (else SI_CHANGE_SUPPLIER_CONFLICT). The
--         rules themselves stay in the application
--         (change-supplier-rules.ts), which read that same row;
--      b. reads what the row cannot show: a payment row, an approval in the
--         current attest round, an open payment file, a bank payment that
--         covers the invoice. Every writer of those takes the invoice row
--         first (a FOR UPDATE, an update of the row, or the KEY SHARE lock of
--         its foreign key), so one that committed before this lock is read
--         here, and one that comes later waits for this transaction and finds
--         the invoice moved;
--      c. requires the new supplier to be a live card of the company, and
--         both cards to be of the kinds the checks compared (the kind decides
--         how the moms is booked);
--      d. for a booked invoice: holds the verifikat, its fiscal period and
--         the company's lock date until it commits (a lock, a close or a new
--         lock date waits for the move, or the move waits for it and reads
--         it), requires the verifikat text the new one was worked out from,
--         and asks correct_entry_metadata, whose rules decide (BFL 5 kap 5 §:
--         open, unlocked periods only) and which writes the new text inside
--         the same verifikat with who and when (BFL 5 kap 9 §). It is asked
--         also when the text needs no correction, with no change to make, so
--         the period decides for every booked invoice;
--      e. writes the new supplier. A live invoice of the new supplier under
--         the same number answers SI_CHANGE_SUPPLIER_DUPLICATE_NUMBER.
--    The supplier and the verifikat text commit together or not at all: the
--    move back after a refusal, and the partial state it could leave, are
--    gone.
-- 2. create_supplier_payment_batch() refuses a line whose invoice is not on
--    the supplier the line names (p_items[].supplier_id), under the invoice
--    lock it already takes: code supplier_changed, details the invoice and
--    the supplier it stands on. The application names the supplier on every
--    line from this change on (lib/payments/batch-service.ts). A line that
--    names none is taken as before: that is the code production may still
--    run when this migration lands, and a payment file must keep working
--    for it. The rest of the function is 20260827100000 unchanged.
--
-- Who may call change_supplier_invoice_supplier
--
-- The service role only. Every door (the dashboard route, v1, the approved
-- MCP operation) authenticates the person in the application and calls it
-- through a service-role client, naming the person in p_user_id; the
-- function still requires that person to be a member who keeps the books
-- (owner, admin or member), as correct_entry_metadata does. SECURITY INVOKER:
-- running as the service role it needs no other rights, and nothing in it
-- writes outside what the service role may write itself.
-- correct_entry_metadata keeps its own SECURITY DEFINER and grants.

CREATE FUNCTION public.change_supplier_invoice_supplier(
  p_company_id          uuid,
  p_supplier_invoice_id uuid,
  p_user_id             uuid,
  p_from_supplier_id    uuid,
  p_to_supplier_id      uuid,
  p_expected            jsonb,
  p_old_description     text DEFAULT NULL,
  p_new_description     text DEFAULT NULL,
  p_actor_type          text DEFAULT NULL,
  p_actor_label         text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path TO ''
AS $function$
DECLARE
  v_invoice    record;
  v_card       record;
  v_from_type  text;
  v_entry      record;
  v_batch_id   uuid;
  v_order_id   uuid;
  v_constraint text;
  v_rattelse   jsonb;
  v_corrected  uuid;
BEGIN
  -- The person the service acts for keeps the books in the company.
  IF p_user_id IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.company_members cm
     WHERE cm.company_id = p_company_id
       AND cm.user_id = p_user_id
       AND cm.role IN ('owner', 'admin', 'member')
  ) THEN
    RAISE EXCEPTION 'unauthorized: no write role in company %', p_company_id
      USING ERRCODE = '42501';
  END IF;
  IF p_from_supplier_id IS NULL OR p_to_supplier_id IS NULL
     OR p_from_supplier_id = p_to_supplier_id
     OR jsonb_typeof(p_expected) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'change_supplier_invoice_supplier: two different suppliers and the invoice as read are required'
      USING ERRCODE = '22023';
  END IF;

  -- WHO beside the person, for the audit rows this transaction writes, as
  -- correct_entry_metadata records it for the rättelse.
  IF p_actor_type IS NOT NULL THEN
    PERFORM set_config('gnubok.actor_type', p_actor_type, true);
    PERFORM set_config('gnubok.actor_label', coalesce(p_actor_label, ''), true);
  END IF;

  -- a. The invoice, held until the move commits, as the checks read it.
  SELECT si.supplier_id, si.status, si.paid_amount, si.remaining_amount, si.paid_at,
         si.payment_journal_entry_id, si.transaction_id, si.approved_at, si.bank_entered_at,
         si.registration_journal_entry_id
    INTO v_invoice
    FROM public.supplier_invoices si
   WHERE si.id = p_supplier_invoice_id AND si.company_id = p_company_id
     FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'code', 'SI_NOT_FOUND');
  END IF;

  IF v_invoice.supplier_id IS DISTINCT FROM p_from_supplier_id
     OR v_invoice.status IS DISTINCT FROM (p_expected ->> 'status')
     OR v_invoice.paid_amount IS DISTINCT FROM (p_expected ->> 'paid_amount')::numeric
     OR v_invoice.remaining_amount IS DISTINCT FROM (p_expected ->> 'remaining_amount')::numeric
     OR v_invoice.paid_at IS DISTINCT FROM (p_expected ->> 'paid_at')::timestamptz
     OR v_invoice.payment_journal_entry_id IS DISTINCT FROM (p_expected ->> 'payment_journal_entry_id')::uuid
     OR v_invoice.transaction_id IS DISTINCT FROM (p_expected ->> 'transaction_id')::uuid
     OR v_invoice.approved_at IS DISTINCT FROM (p_expected ->> 'approved_at')::timestamptz
     OR v_invoice.bank_entered_at IS DISTINCT FROM (p_expected ->> 'bank_entered_at')::timestamptz
     OR v_invoice.registration_journal_entry_id IS DISTINCT FROM (p_expected ->> 'registration_journal_entry_id')::uuid
  THEN
    RETURN jsonb_build_object('ok', false, 'code', 'SI_CHANGE_SUPPLIER_CONFLICT',
                              'details', jsonb_build_object('reason', 'race'));
  END IF;

  -- b. What the row cannot show. Each was made out to the old supplier.
  IF EXISTS (
    SELECT 1 FROM public.supplier_invoice_payments p
     WHERE p.company_id = p_company_id AND p.supplier_invoice_id = p_supplier_invoice_id
  ) THEN
    RETURN jsonb_build_object('ok', false, 'code', 'SI_CHANGE_SUPPLIER_NOT_UNPAID',
                              'details', jsonb_build_object('reason', 'payments'));
  END IF;

  -- An approval of the current round: the decisions after the latest
  -- rejection, as supplier_invoice_attest_ruling reads the round. One of two
  -- approvals sets no attest mark, so the mark alone does not tell.
  IF EXISTS (
    SELECT 1 FROM public.supplier_invoice_attestations a
     WHERE a.company_id = p_company_id
       AND a.supplier_invoice_id = p_supplier_invoice_id
       AND a.decision = 'approved'
       AND a.decided_at > coalesce((
             SELECT max(r.decided_at) FROM public.supplier_invoice_attestations r
              WHERE r.company_id = p_company_id
                AND r.supplier_invoice_id = p_supplier_invoice_id
                AND r.decision = 'rejected'), '-infinity'::timestamptz)
  ) THEN
    RETURN jsonb_build_object('ok', false, 'code', 'SI_CHANGE_SUPPLIER_ATTESTED',
                              'details', jsonb_build_object('reason', 'approval_in_round'));
  END IF;

  -- A bank payment that covers the invoice: open, or executed and not yet
  -- matched (the rule of create_payment_orders and of
  -- uq_payment_orders_open_per_supplier_invoice).
  SELECT po.id INTO v_order_id
    FROM public.payment_orders po
   WHERE po.company_id = p_company_id
     AND po.supplier_invoice_id = p_supplier_invoice_id
     AND (po.status IN ('draft', 'approved', 'submitted', 'awaiting_signature',
                        'awaiting_second_signer', 'accepted')
          OR (po.status = 'executed' AND po.supplier_invoice_payment_id IS NULL))
   ORDER BY po.created_at DESC
   LIMIT 1;
  IF v_order_id IS NOT NULL THEN
    RETURN jsonb_build_object('ok', false, 'code', 'SI_CHANGE_SUPPLIER_PAYMENT_UNDER_WAY',
                              'details', jsonb_build_object('reason', 'bank_payment', 'payment_order_id', v_order_id));
  END IF;

  -- A payment file is open while its batch is 'created'.
  SELECT b.id INTO v_batch_id
    FROM public.supplier_payment_batch_items i
    JOIN public.supplier_payment_batches b ON b.id = i.batch_id AND b.company_id = i.company_id
   WHERE i.company_id = p_company_id
     AND i.supplier_invoice_id = p_supplier_invoice_id
     AND b.status = 'created'
   ORDER BY b.created_at DESC
   LIMIT 1;
  IF v_batch_id IS NOT NULL THEN
    RETURN jsonb_build_object('ok', false, 'code', 'SI_CHANGE_SUPPLIER_PAYMENT_UNDER_WAY',
                              'details', jsonb_build_object('reason', 'payment_file', 'batch_id', v_batch_id));
  END IF;

  -- c. The new supplier: a live card of this company. Both cards of the kind
  --    the checks compared (p_expected from_supplier_type, to_supplier_type):
  --    the kind decides how the moms is booked. Both held until the move
  --    commits, so neither changes kind or goes away in between.
  SELECT s.supplier_type, s.archived_at
    INTO v_card
    FROM public.suppliers s
   WHERE s.id = p_to_supplier_id AND s.company_id = p_company_id
     FOR SHARE;
  IF NOT FOUND OR v_card.archived_at IS NOT NULL THEN
    RETURN jsonb_build_object('ok', false, 'code', 'SUPPLIER_NOT_FOUND',
                              'details', jsonb_build_object('supplier_id', p_to_supplier_id));
  END IF;
  SELECT s.supplier_type
    INTO v_from_type
    FROM public.suppliers s
   WHERE s.id = p_from_supplier_id AND s.company_id = p_company_id
     FOR SHARE;
  IF NOT FOUND
     OR v_from_type IS DISTINCT FROM (p_expected ->> 'from_supplier_type')
     OR v_card.supplier_type IS DISTINCT FROM (p_expected ->> 'to_supplier_type')
  THEN
    RETURN jsonb_build_object('ok', false, 'code', 'SI_CHANGE_SUPPLIER_CONFLICT',
                              'details', jsonb_build_object('reason', 'supplier_kind'));
  END IF;

  -- d. A booked invoice: its verifikat, the verifikat's period and the
  --    company's lock date, held until the move commits.
  IF v_invoice.registration_journal_entry_id IS NOT NULL THEN
    SELECT je.id, je.description, je.fiscal_period_id
      INTO v_entry
      FROM public.journal_entries je
     WHERE je.id = v_invoice.registration_journal_entry_id AND je.company_id = p_company_id
       FOR UPDATE;
    IF NOT FOUND THEN
      RETURN jsonb_build_object('ok', false, 'code', 'JOURNAL_ENTRY_NOT_FOUND',
                                'details', jsonb_build_object('journal_entry_id', v_invoice.registration_journal_entry_id));
    END IF;
    PERFORM 1 FROM public.fiscal_periods fp WHERE fp.id = v_entry.fiscal_period_id FOR SHARE;
    PERFORM 1 FROM public.company_settings cs WHERE cs.company_id = p_company_id FOR SHARE;

    -- The text the new one was worked out from, or, with nothing to
    -- correct, the text that was judged to need nothing.
    IF v_entry.description IS DISTINCT FROM p_old_description THEN
      RETURN jsonb_build_object('ok', false, 'code', 'SI_CHANGE_SUPPLIER_CONFLICT',
                                'details', jsonb_build_object('reason', 'verifikat_text'));
    END IF;
  END IF;

  -- e. The supplier. Written before the rättelse, so a refusal here leaves
  --    nothing written; a refused rättelse below raises and takes this write
  --    back with it.
  BEGIN
    UPDATE public.supplier_invoices
       SET supplier_id = p_to_supplier_id
     WHERE id = p_supplier_invoice_id AND company_id = p_company_id;
  EXCEPTION WHEN unique_violation THEN
    GET STACKED DIAGNOSTICS v_constraint = CONSTRAINT_NAME;
    IF v_constraint = 'idx_supplier_invoices_company_supplier_number' THEN
      RETURN jsonb_build_object('ok', false, 'code', 'SI_CHANGE_SUPPLIER_DUPLICATE_NUMBER');
    END IF;
    RAISE;
  END;

  IF v_invoice.registration_journal_entry_id IS NOT NULL THEN
    -- The rättelse's own rules for every booked invoice (a NULL text asks
    -- with no change to make): a closed or locked period, a verifikat behind
    -- the lock date or one already corrected by a storno raises here, and the
    -- whole move with it.
    v_rattelse := public.correct_entry_metadata(
      p_company_id, v_entry.id, p_new_description, NULL::date, p_user_id, p_actor_type, p_actor_label);
    IF coalesce((v_rattelse ->> 'changed')::boolean, false) THEN
      v_corrected := v_entry.id;
    END IF;
  END IF;

  RETURN jsonb_build_object('ok', true, 'corrected_journal_entry_id', v_corrected);
END;
$function$;

REVOKE ALL ON FUNCTION public.change_supplier_invoice_supplier(uuid, uuid, uuid, uuid, uuid, jsonb, text, text, text, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.change_supplier_invoice_supplier(uuid, uuid, uuid, uuid, uuid, jsonb, text, text, text, text)
  TO service_role;

COMMENT ON FUNCTION public.change_supplier_invoice_supplier(uuid, uuid, uuid, uuid, uuid, jsonb, text, text, text, text) IS
  'Byt leverantör in one transaction: locks the supplier invoice, compares it with what the application read (p_expected, p_from_supplier_id), refuses a payment row, an approval of the current attest round, a bank payment or an open payment file, holds a booked invoice''s verifikat, period and lock date, and writes the new supplier together with the verifikat text correct_entry_metadata corrects (p_new_description; NULL asks the rättelse rules with no change). Answers {ok, corrected_journal_entry_id} or {ok: false, code, details}; a refused rättelse raises. Service role only; p_user_id must keep the books in the company.';

-- ---------------------------------------------------------------------------
-- create_supplier_payment_batch: as 20260827100000, plus the supplier check
-- under the invoice lock (step 4).
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.create_supplier_payment_batch(
  p_company_id               uuid,
  p_batch_id                 uuid,
  p_format                   text,
  p_msg_id                   text,
  p_debtor_snapshot          jsonb,
  p_items                    jsonb,
  p_confirm_already_batched  boolean DEFAULT false,
  p_user_id                  uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_jwt_role     text := coalesce(nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role', '');
  v_actor        uuid := COALESCE(p_user_id, auth.uid());
  v_caller_role  text;
  v_ids          uuid[];
  v_missing      jsonb;
  v_moved        jsonb;
  v_not_payable  jsonb;
  v_excessive    jsonb;
  v_already      jsonb;
  v_total        numeric;
  v_count        integer;
  v_batch        public.supplier_payment_batches%ROWTYPE;
BEGIN
  -- 1. Actor + tenant guard.
  IF v_jwt_role IN ('anon', 'authenticated') THEN
    IF NOT public.caller_is_company_member(p_company_id) THEN
      RAISE EXCEPTION 'unauthorized: caller is not a member of company %', p_company_id
        USING ERRCODE = '42501';
    END IF;
    -- A JWT caller can never act as someone else: p_user_id is only for
    -- service-role paths, which authenticate the user application-side.
    v_actor := auth.uid();
  END IF;

  IF v_actor IS NULL THEN
    RAISE EXCEPTION 'unauthorized: no actor' USING ERRCODE = '42501';
  END IF;

  SELECT cm.role INTO v_caller_role
    FROM public.company_members cm
   WHERE cm.company_id = p_company_id AND cm.user_id = v_actor;

  IF v_caller_role IS NULL OR v_caller_role NOT IN ('owner', 'admin', 'member') THEN
    RAISE EXCEPTION 'unauthorized: caller has no write role in company %', p_company_id
      USING ERRCODE = '42501';
  END IF;

  -- 2. Payload shape.
  IF p_batch_id IS NULL OR p_msg_id IS NULL OR p_debtor_snapshot IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'code', 'create_failed', 'details', 'missing header fields');
  END IF;
  IF jsonb_typeof(p_items) IS DISTINCT FROM 'array' OR jsonb_array_length(p_items) = 0 THEN
    RETURN jsonb_build_object('ok', false, 'code', 'create_failed', 'details', 'no items');
  END IF;
  IF p_format NOT IN ('pain001', 'bg_lb') THEN
    RETURN jsonb_build_object('ok', false, 'code', 'create_failed', 'details', 'unsupported format');
  END IF;

  SELECT array_agg((x ->> 'supplier_invoice_id')::uuid)
    INTO v_ids
    FROM jsonb_array_elements(p_items) AS x;

  -- 3. Lock the invoices in id order. Two concurrent creates with overlapping
  --    invoice sets queue on the first shared row instead of deadlocking, and
  --    the loser proceeds only after the winner has committed or rolled back.
  PERFORM si.id
     FROM public.supplier_invoices si
    WHERE si.company_id = p_company_id AND si.id = ANY(v_ids)
    ORDER BY si.id
    FOR UPDATE;

  -- 4. Defense-in-depth rechecks under the lock. TypeScript already evaluated
  --    every invoice; these close the "changed meanwhile" window. The payable
  --    status list must match PAYABLE_SUPPLIER_INVOICE_STATUSES in
  --    lib/payments/batch-eligibility.ts.
  SELECT jsonb_agg(jsonb_build_object('id', x.id, 'reason', 'not_found'))
    INTO v_missing
    FROM unnest(v_ids) AS x(id)
   WHERE NOT EXISTS (
     SELECT 1 FROM public.supplier_invoices si
      WHERE si.id = x.id AND si.company_id = p_company_id
   );
  IF v_missing IS NOT NULL THEN
    RETURN jsonb_build_object('ok', false, 'code', 'ineligible', 'details', v_missing);
  END IF;

  -- The supplier each line's payee was worked out for (supplier_id): an
  -- invoice moved to another supplier since (Byt leverantör,
  -- change_supplier_invoice_supplier) is refused, so payment details prepared
  -- for the old supplier never reach a file. A line that names no supplier
  -- (code from before this check) is taken as before.
  SELECT jsonb_agg(jsonb_build_object('id', si.id, 'supplier_id', si.supplier_id))
    INTO v_moved
    FROM jsonb_array_elements(p_items) AS x
    JOIN public.supplier_invoices si
      ON si.id = (x ->> 'supplier_invoice_id')::uuid AND si.company_id = p_company_id
   WHERE x ? 'supplier_id'
     AND si.supplier_id IS DISTINCT FROM (x ->> 'supplier_id')::uuid;
  IF v_moved IS NOT NULL THEN
    RETURN jsonb_build_object('ok', false, 'code', 'supplier_changed', 'details', v_moved);
  END IF;

  SELECT jsonb_agg(jsonb_build_object(
           'id', si.id,
           'reason', CASE WHEN si.is_credit_note THEN 'credit_note' ELSE 'not_payable' END))
    INTO v_not_payable
    FROM public.supplier_invoices si
   WHERE si.company_id = p_company_id
     AND si.id = ANY(v_ids)
     AND (si.status NOT IN ('registered', 'approved', 'partially_paid', 'overdue')
          OR si.is_credit_note);
  IF v_not_payable IS NOT NULL THEN
    RETURN jsonb_build_object('ok', false, 'code', 'ineligible', 'details', v_not_payable);
  END IF;

  SELECT jsonb_agg(jsonb_build_object('id', si.id))
    INTO v_excessive
    FROM jsonb_array_elements(p_items) AS x
    JOIN public.supplier_invoices si
      ON si.id = (x ->> 'supplier_invoice_id')::uuid AND si.company_id = p_company_id
   WHERE (x ->> 'amount')::numeric > si.remaining_amount + 0.005;
  IF v_excessive IS NOT NULL THEN
    RETURN jsonb_build_object('ok', false, 'code', 'amount_exceeds_remaining', 'details', v_excessive);
  END IF;

  -- 5. The recheck #1503 asks for: active batches, inside the transaction,
  --    after the lock. A creator that waited on step 3 sees the winner's
  --    committed items here (READ COMMITTED: each statement in a VOLATILE
  --    function takes a fresh snapshot).
  IF NOT COALESCE(p_confirm_already_batched, false) THEN
    SELECT jsonb_agg(jsonb_build_object('id', i.supplier_invoice_id, 'batch_id', b.id))
      INTO v_already
      FROM public.supplier_payment_batch_items i
      JOIN public.supplier_payment_batches b
        ON b.id = i.batch_id AND b.company_id = i.company_id
     WHERE i.company_id = p_company_id
       AND b.status = 'created'
       AND i.supplier_invoice_id = ANY(v_ids);
    IF v_already IS NOT NULL THEN
      RETURN jsonb_build_object('ok', false, 'code', 'already_batched', 'details', v_already);
    END IF;
  END IF;

  -- 6. Header + items in this one transaction. Totals come from the items so
  --    header and rows can never disagree; the table CHECKs (amount > 0,
  --    total_amount > 0, item_count > 0, payee_fields_match) and the
  --    uniqueness / composite company FKs still fire and abort the whole call.
  SELECT round(sum((x ->> 'amount')::numeric), 2), count(*)
    INTO v_total, v_count
    FROM jsonb_array_elements(p_items) AS x;

  INSERT INTO public.supplier_payment_batches
    (id, company_id, user_id, format, status, currency, total_amount, item_count, msg_id, debtor_snapshot)
  VALUES
    (p_batch_id, p_company_id, v_actor, p_format, 'created', 'SEK', v_total, v_count, p_msg_id, p_debtor_snapshot)
  RETURNING * INTO v_batch;

  INSERT INTO public.supplier_payment_batch_items
    (batch_id, company_id, supplier_invoice_id, amount, payment_date, payee_type,
     payee_bankgiro, payee_plusgiro, payee_clearing, payee_account, payee_name, payee_city,
     reference_type, reference)
  SELECT p_batch_id, p_company_id, r.supplier_invoice_id, r.amount, r.payment_date, r.payee_type,
         r.payee_bankgiro, r.payee_plusgiro, r.payee_clearing, r.payee_account, r.payee_name, r.payee_city,
         r.reference_type, r.reference
    FROM jsonb_to_recordset(p_items) AS r(
      supplier_invoice_id uuid,
      amount              numeric,
      payment_date        date,
      payee_type          text,
      payee_bankgiro      text,
      payee_plusgiro      text,
      payee_clearing      text,
      payee_account       text,
      payee_name          text,
      payee_city          text,
      reference_type      text,
      reference           text
    );

  RETURN jsonb_build_object('ok', true, 'batch', to_jsonb(v_batch));
END;
$function$;

REVOKE ALL ON FUNCTION public.create_supplier_payment_batch(uuid, uuid, text, text, jsonb, jsonb, boolean, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_supplier_payment_batch(uuid, uuid, text, text, jsonb, jsonb, boolean, uuid) TO authenticated, service_role;

NOTIFY pgrst, 'reload schema';
