-- Attest of supplier invoices: take a yes back, send a rejected invoice for
-- attest again, and remember which account a yes was given for.
--
-- Until now an attest could not be undone, an invoice an attester rejected
-- waited on nobody the product could name, and an account changed after the
-- attest left no trace the attester could see.
--
-- 1. supplier_invoice_attestations:
--    - decision 'withdrawn', with withdrawn_at: the yes was given
--      (decided_at) and taken back by the same person. It counts for nothing
--      any more: the ruling (supplier_invoice_attest_ruling) and
--      change_supplier_invoice_supplier read decision = 'approved' and need
--      no change.
--    - resubmitted_at and resubmitted_by on a rejection: who sent the invoice
--      for attest again, and when. The round still starts at the rejection.
--    - accounts: the accounts the cost was on when the yes was given, the
--      largest first. A yes stands when the account is changed later; the
--      attest page and the mail compare the two.
--    The trail stays append only for the service role but for those three
--    columns, each granted by name.
-- 2. supplier_invoice_attest_mail_state.accounts_told: the accounts the
--    attesters were last told about, so a change is told once.
-- 3. withdraw_supplier_invoice_attest: the one way to take a yes back, under
--    the invoice lock every payment door takes first. Refused once the
--    invoice is paid, in part or in full, or a payment of it is under way.
--    What is booked stays booked.
-- 4. audit_supplier_invoice_item_account: a line moved to another account is
--    logged with who and when. A booked invoice's move is already in
--    journal_entry_rattelse_log; an unbooked one's was nowhere.
--
-- pg-test: tests/pg/supplier-invoice-attest-take-back.pg.test.ts

-- 1. The trail ---------------------------------------------------------------------
ALTER TABLE public.supplier_invoice_attestations
  ADD COLUMN withdrawn_at timestamptz,
  ADD COLUMN resubmitted_at timestamptz,
  ADD COLUMN resubmitted_by uuid REFERENCES auth.users(id) ON DELETE RESTRICT,
  ADD COLUMN accounts text[];

ALTER TABLE public.supplier_invoice_attestations
  DROP CONSTRAINT supplier_invoice_attestations_decision_check;
ALTER TABLE public.supplier_invoice_attestations
  ADD CONSTRAINT supplier_invoice_attestations_decision_check
    CHECK (decision IN ('approved', 'rejected', 'withdrawn')),
  ADD CONSTRAINT supplier_invoice_attestations_withdrawn_check
    CHECK ((decision = 'withdrawn') = (withdrawn_at IS NOT NULL)),
  ADD CONSTRAINT supplier_invoice_attestations_resubmitted_check
    CHECK ((resubmitted_at IS NULL) = (resubmitted_by IS NULL) AND (resubmitted_at IS NULL OR decision = 'rejected'));

GRANT UPDATE (accounts, resubmitted_at, resubmitted_by) ON TABLE public.supplier_invoice_attestations TO service_role;

COMMENT ON COLUMN public.supplier_invoice_attestations.withdrawn_at IS
  'When the person took the yes back (decision withdrawn); decided_at stays the day it was given.';
COMMENT ON COLUMN public.supplier_invoice_attestations.resubmitted_at IS
  'On a rejection: when the invoice was sent for attest again. Null: it waits on whoever registered it.';
COMMENT ON COLUMN public.supplier_invoice_attestations.accounts IS
  'The accounts the cost was on when the yes was given, the largest first; null on rows before 20261230190600 and where it could not be read.';

-- 2. What the attesters were told -----------------------------------------------------
ALTER TABLE public.supplier_invoice_attest_mail_state ADD COLUMN accounts_told text[];

COMMENT ON COLUMN public.supplier_invoice_attest_mail_state.accounts_told IS
  'The accounts the attesters were last told the cost moved to after their yes, so one change is told once.';

-- 3. Take a yes back ------------------------------------------------------------------
CREATE FUNCTION public.withdraw_supplier_invoice_attest(
  p_company_id uuid,
  p_invoice_id uuid,
  p_user_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_invoice record;
  v_attestation_id uuid;
  v_status text;
BEGIN
  IF p_user_id IS NULL THEN
    RAISE EXCEPTION 'withdraw_supplier_invoice_attest: p_user_id is required' USING ERRCODE = '22023';
  END IF;
  -- A company the person is no member of has no invoices to them, as under RLS.
  IF NOT EXISTS (SELECT 1 FROM public.company_members m WHERE m.company_id = p_company_id AND m.user_id = p_user_id) THEN
    RETURN jsonb_build_object('ok', false, 'code', 'SI_NOT_FOUND');
  END IF;

  -- The lock: an approval, a payment file and a bank payment take it first
  -- too, so what is read below holds until this commits.
  SELECT si.status, si.approved_at, si.due_date, si.remaining_amount, si.paid_amount, si.is_credit_note,
         si.payment_journal_entry_id, si.bank_entered_at
    INTO v_invoice
    FROM public.supplier_invoices si
   WHERE si.id = p_invoice_id AND si.company_id = p_company_id
     FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'code', 'SI_NOT_FOUND');
  END IF;

  IF v_invoice.status NOT IN ('registered', 'approved', 'overdue')
     OR coalesce(v_invoice.paid_amount, 0) <> 0
     OR v_invoice.payment_journal_entry_id IS NOT NULL
     OR EXISTS (
       SELECT 1 FROM public.supplier_invoice_payments p
        WHERE p.company_id = p_company_id AND p.supplier_invoice_id = p_invoice_id) THEN
    RETURN jsonb_build_object('ok', false, 'code', 'ATTEST_WITHDRAW_PAID', 'current_status', v_invoice.status);
  END IF;
  -- A payment under way, as loadOpenPaymentInstructions reads it: the bank's
  -- tick, a bank payment, a payment file, a hand-over to a payment provider.
  IF v_invoice.bank_entered_at IS NOT NULL
     OR EXISTS (
       SELECT 1 FROM public.payment_orders po
        WHERE po.company_id = p_company_id AND po.supplier_invoice_id = p_invoice_id
          AND (po.status IN ('draft', 'approved', 'submitted', 'awaiting_signature', 'awaiting_second_signer', 'accepted')
               OR (po.status = 'executed' AND po.supplier_invoice_payment_id IS NULL)))
     OR EXISTS (
       SELECT 1 FROM public.supplier_payment_batch_items i
         JOIN public.supplier_payment_batches b ON b.id = i.batch_id AND b.company_id = i.company_id
        WHERE i.company_id = p_company_id AND i.supplier_invoice_id = p_invoice_id AND b.status = 'created')
     OR EXISTS (
       SELECT 1 FROM public.supplier_invoice_provider_handoffs h
        WHERE h.company_id = p_company_id AND h.supplier_invoice_id = p_invoice_id
          AND h.status IN ('sending', 'sent', 'ending')) THEN
    RETURN jsonb_build_object('ok', false, 'code', 'ATTEST_WITHDRAW_PAYMENT_UNDER_WAY');
  END IF;

  -- The person's own yes in the current round: nobody takes back another's.
  UPDATE public.supplier_invoice_attestations t
     SET decision = 'withdrawn', withdrawn_at = clock_timestamp()
   WHERE t.id = (
     SELECT a.id FROM public.supplier_invoice_attestations a
      WHERE a.company_id = p_company_id AND a.supplier_invoice_id = p_invoice_id
        AND a.user_id = p_user_id AND a.decision = 'approved'
        AND a.decided_at > coalesce((
              SELECT max(r.decided_at) FROM public.supplier_invoice_attestations r
               WHERE r.company_id = p_company_id AND r.supplier_invoice_id = p_invoice_id AND r.decision = 'rejected'),
              '-infinity'::timestamptz)
      ORDER BY a.decided_at DESC
      LIMIT 1)
  RETURNING t.id INTO v_attestation_id;
  IF v_attestation_id IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'code', 'ATTEST_NOTHING_TO_WITHDRAW');
  END IF;

  v_status := v_invoice.status;
  IF v_invoice.approved_at IS NOT NULL THEN
    -- resolveUnsettledStatus without the marker: past due stays 'overdue', else 'registered'.
    v_status := CASE
      WHEN NOT coalesce(v_invoice.is_credit_note, false)
       AND v_invoice.remaining_amount > 0.005
       AND v_invoice.due_date < (now() AT TIME ZONE 'Europe/Stockholm')::date THEN 'overdue'
      ELSE 'registered' END;
    UPDATE public.supplier_invoices
       SET status = v_status, approved_at = NULL, approved_by = NULL
     WHERE id = p_invoice_id AND company_id = p_company_id;
  END IF;

  RETURN jsonb_build_object('ok', true, 'attestation_id', v_attestation_id, 'status', v_status);
END;
$$;

REVOKE ALL ON FUNCTION public.withdraw_supplier_invoice_attest(uuid, uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.withdraw_supplier_invoice_attest(uuid, uuid, uuid) TO service_role;

COMMENT ON FUNCTION public.withdraw_supplier_invoice_attest(uuid, uuid, uuid) IS
  'Take back the person''s own yes to a supplier invoice in the current attest round: locks the invoice, refuses one that is paid or whose payment is under way, marks the yes withdrawn and clears approved_at. What is booked stays booked. Service role only: the application names the signed-in person.';

-- 4. A line moved to another account --------------------------------------------------
--
-- write_audit_log() cannot serve this table: a line has no company_id, and an
-- audit row without one is read by nobody. WHO is resolved as it does.
CREATE FUNCTION public.audit_supplier_invoice_item_account()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_company_id uuid;
  v_user_id uuid := auth.uid();
  v_actor_type text := nullif(current_setting('gnubok.actor_type', true), '');
  v_actor_label text := nullif(current_setting('gnubok.actor_label', true), '');
  v_request record;
BEGIN
  SELECT si.company_id INTO v_company_id FROM public.supplier_invoices si WHERE si.id = NEW.supplier_invoice_id;
  IF v_user_id IS NULL THEN
    SELECT r.user_id, r.actor_type, r.actor_label INTO v_request FROM public.service_request_actor() r;
    v_user_id := v_request.user_id;
    IF v_actor_type IS NULL THEN
      v_actor_type := v_request.actor_type;
      v_actor_label := v_request.actor_label;
    END IF;
  END IF;
  INSERT INTO public.audit_log (user_id, company_id, action, table_name, record_id, actor_id, old_state, new_state, description, actor_type, actor_label)
  VALUES (
    v_user_id, v_company_id, 'UPDATE', TG_TABLE_NAME, NEW.id, v_user_id,
    jsonb_build_object('supplier_invoice_id', OLD.supplier_invoice_id, 'account_number', OLD.account_number),
    jsonb_build_object('supplier_invoice_id', NEW.supplier_invoice_id, 'account_number', NEW.account_number),
    'Moved supplier invoice line to another account',
    coalesce(v_actor_type, 'user'), v_actor_label);
  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.audit_supplier_invoice_item_account() FROM PUBLIC, anon, authenticated, service_role;

CREATE TRIGGER audit_supplier_invoice_item_account
  AFTER UPDATE OF account_number ON public.supplier_invoice_items
  FOR EACH ROW
  WHEN (OLD.account_number IS DISTINCT FROM NEW.account_number)
  EXECUTE FUNCTION public.audit_supplier_invoice_item_account();

NOTIFY pgrst, 'reload schema';
