-- pg-test: covered-by tests/pg/northmill-payment-bindings.pg.test.ts
-- Link both already booked bank legs. This function never writes a journal entry.
ALTER TABLE public.transactions ADD CONSTRAINT transactions_native_company_key UNIQUE(id,company_id);
ALTER TABLE public.payment_orders ADD COLUMN matched_credit_transaction_id uuid;
ALTER TABLE public.payment_orders ADD CONSTRAINT fk_native_credit_company FOREIGN KEY(matched_credit_transaction_id,company_id) REFERENCES public.transactions(id,company_id) ON DELETE RESTRICT;
CREATE UNIQUE INDEX uq_payment_orders_credit ON public.payment_orders(company_id,matched_credit_transaction_id) WHERE matched_credit_transaction_id IS NOT NULL;
ALTER TABLE public.payment_orders ADD CONSTRAINT native_transfer_credit_scope CHECK (
  matched_credit_transaction_id IS NULL OR (purpose='account_transfer' AND status='executed'
    AND transfer_snapshot->>'kind'='internal' AND matched_transaction_id IS NOT NULL AND matched_at IS NOT NULL)
);
CREATE FUNCTION public.settle_northmill_transfer(
  p_company_id uuid,p_user_id uuid,p_order_id uuid,p_debit_id uuid,p_credit_id uuid
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE v_order public.payment_orders%ROWTYPE; v_debit public.transactions%ROWTYPE; v_credit public.transactions%ROWTYPE;
  v_entry public.journal_entries%ROWTYPE; v_from text; v_to text;
BEGIN
  IF NOT EXISTS(SELECT 1 FROM public.company_members WHERE company_id=p_company_id AND user_id=p_user_id AND role IN ('owner','admin','member')) THEN
    RAISE EXCEPTION 'unauthorized: transfer settlement requires a company writer' USING ERRCODE='42501';
  END IF;
  PERFORM id FROM public.transactions WHERE company_id=p_company_id AND id IN(p_debit_id,p_credit_id) ORDER BY id FOR UPDATE;
  SELECT * INTO v_order FROM public.payment_orders WHERE id=p_order_id AND company_id=p_company_id FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok',false,'code','not_found'); END IF;
  IF v_order.matched_transaction_id=p_debit_id AND v_order.matched_credit_transaction_id=p_credit_id THEN RETURN jsonb_build_object('ok',true); END IF;
  IF v_order.provider IS DISTINCT FROM 'northmill' OR v_order.purpose<>'account_transfer' OR v_order.transfer_snapshot->>'kind' IS DISTINCT FROM 'internal'
    OR v_order.status NOT IN ('accepted','executed') OR v_order.signed_at IS NULL OR v_order.provider_payment_id IS NULL
    OR v_order.matched_transaction_id IS NOT NULL OR p_debit_id=p_credit_id THEN
    RETURN jsonb_build_object('ok',false,'code','not_settleable');
  END IF;
  SELECT * INTO v_debit FROM public.transactions WHERE id=p_debit_id AND company_id=p_company_id;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok',false,'code','not_found'); END IF;
  SELECT * INTO v_credit FROM public.transactions WHERE id=p_credit_id AND company_id=p_company_id;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok',false,'code','not_found'); END IF;
  IF v_debit.cash_account_id IS DISTINCT FROM v_order.cash_account_id
    OR v_credit.cash_account_id::text IS DISTINCT FROM v_order.transfer_snapshot->'to'->>'cash_account_id'
    OR v_debit.amount IS DISTINCT FROM -v_order.amount OR v_credit.amount IS DISTINCT FROM v_order.amount
    OR v_debit.date<v_order.requested_execution_date OR v_credit.date<v_order.requested_execution_date
    OR v_debit.currency IS DISTINCT FROM 'SEK' OR v_credit.currency IS DISTINCT FROM 'SEK'
    OR v_debit.is_ignored OR v_credit.is_ignored OR v_debit.supplier_invoice_id IS NOT NULL OR v_credit.supplier_invoice_id IS NOT NULL
    OR v_debit.journal_entry_id IS NULL OR v_debit.journal_entry_id IS DISTINCT FROM v_credit.journal_entry_id
    OR NOT (v_debit.import_source IN ('open_payments','enable_banking') OR left(coalesce(v_debit.import_source,''),4)='csv_')
    OR NOT (v_credit.import_source IN ('open_payments','enable_banking') OR left(coalesce(v_credit.import_source,''),4)='csv_') THEN
    RETURN jsonb_build_object('ok',false,'code','bank_legs_differ');
  END IF;
  SELECT * INTO v_entry FROM public.journal_entries WHERE id=v_debit.journal_entry_id AND company_id=p_company_id AND status='posted' FOR SHARE;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok',false,'code','voucher_required'); END IF;
  v_from:=v_order.transfer_snapshot->'from'->>'ledger_account'; v_to:=v_order.transfer_snapshot->'to'->>'ledger_account';
  IF (SELECT count(*) FROM public.journal_entry_lines WHERE journal_entry_id=v_entry.id AND (debit_amount<>0 OR credit_amount<>0))<>2
    OR NOT EXISTS(SELECT 1 FROM public.journal_entry_lines WHERE journal_entry_id=v_entry.id AND account_number=v_from AND credit_amount=v_order.amount AND debit_amount=0 AND currency='SEK')
    OR NOT EXISTS(SELECT 1 FROM public.journal_entry_lines WHERE journal_entry_id=v_entry.id AND account_number=v_to AND debit_amount=v_order.amount AND credit_amount=0 AND currency='SEK') THEN
    RETURN jsonb_build_object('ok',false,'code','voucher_differs');
  END IF;
  IF EXISTS(SELECT 1 FROM public.payment_orders WHERE company_id=p_company_id AND id<>p_order_id
    AND (matched_transaction_id=p_debit_id OR matched_credit_transaction_id=p_credit_id)) THEN
    RETURN jsonb_build_object('ok',false,'code','already_matched');
  END IF;
  UPDATE public.payment_orders SET status='executed',executed_at=coalesce(executed_at,v_debit.date::timestamptz),
    matched_transaction_id=p_debit_id,matched_credit_transaction_id=p_credit_id,matched_at=now() WHERE id=p_order_id;
  INSERT INTO public.payment_order_events(company_id,payment_order_id,event_type,from_status,to_status,actor_user_id,detail)
    VALUES(p_company_id,p_order_id,'matched',v_order.status,'executed',p_user_id,
      jsonb_build_object('debit_id',p_debit_id,'credit_id',p_credit_id,'journal_entry_id',v_entry.id,'method','both_bank_legs'));
  RETURN jsonb_build_object('ok',true);
END $$;
REVOKE ALL ON FUNCTION public.settle_northmill_transfer(uuid,uuid,uuid,uuid,uuid) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.settle_northmill_transfer(uuid,uuid,uuid,uuid,uuid) TO service_role;

CREATE FUNCTION public.unmatch_native_transfer_bank_leg() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE v_order public.payment_orders%ROWTYPE; v_keep_closed boolean;
BEGIN
  IF TG_OP='UPDATE' AND NEW.journal_entry_id IS NOT DISTINCT FROM OLD.journal_entry_id
    AND NEW.amount IS NOT DISTINCT FROM OLD.amount AND NEW.currency IS NOT DISTINCT FROM OLD.currency
    AND NEW.cash_account_id IS NOT DISTINCT FROM OLD.cash_account_id AND NEW.is_ignored IS NOT DISTINCT FROM OLD.is_ignored
    AND NEW.date IS NOT DISTINCT FROM OLD.date AND NEW.import_source IS NOT DISTINCT FROM OLD.import_source
    AND NEW.supplier_invoice_id IS NOT DISTINCT FROM OLD.supplier_invoice_id AND NEW.company_id IS NOT DISTINCT FROM OLD.company_id THEN RETURN NEW; END IF;
  FOR v_order IN SELECT * FROM public.payment_orders WHERE company_id=OLD.company_id AND purpose='account_transfer'
    AND matched_credit_transaction_id IS NOT NULL AND (matched_transaction_id=OLD.id OR matched_credit_transaction_id=OLD.id) ORDER BY id FOR UPDATE LOOP
    SELECT EXISTS(SELECT 1 FROM public.payment_orders other WHERE other.company_id=v_order.company_id AND other.id<>v_order.id
      AND other.purpose='account_transfer' AND other.status NOT IN ('cancelled','failed','rejected')
      AND (other.status<>'executed' OR other.matched_at IS NULL)
      AND public.northmill_transfer_fingerprint(other.transfer_snapshot)=public.northmill_transfer_fingerprint(v_order.transfer_snapshot)) INTO v_keep_closed;
    UPDATE public.payment_orders SET matched_transaction_id=NULL,matched_credit_transaction_id=NULL,
      matched_at=CASE WHEN v_keep_closed THEN matched_at ELSE NULL END WHERE id=v_order.id;
    INSERT INTO public.payment_order_events(company_id,payment_order_id,event_type,detail)
      VALUES(v_order.company_id,v_order.id,'unmatched',jsonb_build_object('bank_leg_id',OLD.id,'kept_closed',v_keep_closed));
  END LOOP;
  IF TG_OP='DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.unmatch_native_transfer_bank_leg() FROM PUBLIC,anon,authenticated;
CREATE TRIGGER unmatch_native_transfer_bank_leg BEFORE UPDATE OR DELETE ON public.transactions
  FOR EACH ROW EXECUTE FUNCTION public.unmatch_native_transfer_bank_leg();
