-- pg-test: covered-by tests/pg/northmill-payment-bindings.pg.test.ts
-- Private browser bindings contain no authentication, QR or BankID retrieve tokens.
CREATE TABLE public.payment_order_native_bindings (
  payment_order_id uuid PRIMARY KEY,
  company_id uuid NOT NULL REFERENCES public.companies(id),
  user_id uuid NOT NULL REFERENCES auth.users(id),
  session_id uuid NOT NULL,
  expires_at timestamptz NOT NULL,
  input_digest text NOT NULL CHECK (input_digest ~ '^[0-9a-f]{64}$'),
  bound_digest text CHECK (bound_digest ~ '^[0-9a-f]{64}$'),
  native_account_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY(payment_order_id,company_id) REFERENCES public.payment_orders(id,company_id) ON DELETE CASCADE
);
ALTER TABLE public.payment_order_native_bindings ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.payment_order_native_bindings FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.payment_order_native_bindings TO service_role;

CREATE FUNCTION public.bind_northmill_payment_session(
  p_company_id uuid, p_user_id uuid, p_order_id uuid, p_session_id uuid, p_expires_at timestamptz, p_input_digest text
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE v_order public.payment_orders%ROWTYPE; v_old public.payment_order_native_bindings%ROWTYPE;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.company_members WHERE company_id=p_company_id AND user_id=p_user_id AND role IN ('owner','admin','member')) THEN
    RAISE EXCEPTION 'unauthorized: payment session requires a company writer' USING ERRCODE='42501';
  END IF;
  SELECT * INTO v_order FROM public.payment_orders WHERE id=p_order_id AND company_id=p_company_id FOR UPDATE;
  IF NOT FOUND OR v_order.provider IS DISTINCT FROM 'northmill' OR v_order.status NOT IN
    ('approved','submitted','awaiting_signature','awaiting_second_signer','accepted') THEN RETURN false; END IF;
  IF p_expires_at <= now() OR p_expires_at > now()+interval '15 minutes' OR p_input_digest !~ '^[0-9a-f]{64}$' THEN RETURN false; END IF;
  SELECT * INTO v_old FROM public.payment_order_native_bindings WHERE payment_order_id=p_order_id FOR UPDATE;
  IF FOUND AND v_old.expires_at>now() AND (v_old.session_id IS DISTINCT FROM p_session_id OR v_old.user_id IS DISTINCT FROM p_user_id) THEN RETURN false; END IF;
  IF v_old.session_id=p_session_id AND v_old.user_id=p_user_id THEN RETURN v_old.input_digest=p_input_digest; END IF;
  INSERT INTO public.payment_order_native_bindings(payment_order_id,company_id,user_id,session_id,expires_at,input_digest)
    VALUES(p_order_id,p_company_id,p_user_id,p_session_id,p_expires_at,p_input_digest)
    ON CONFLICT(payment_order_id) DO UPDATE SET user_id=excluded.user_id, session_id=excluded.session_id,
      expires_at=excluded.expires_at,input_digest=excluded.input_digest,bound_digest=NULL,native_account_id=NULL;
  RETURN true;
END $$;
REVOKE ALL ON FUNCTION public.bind_northmill_payment_session(uuid,uuid,uuid,uuid,timestamptz,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.bind_northmill_payment_session(uuid,uuid,uuid,uuid,timestamptz,text) TO service_role;

-- The supplier-order RPC already takes a server-resolved debtor snapshot. Keep
-- that native source bound to Northmill at creation, before approval or signing.
CREATE FUNCTION public.bind_native_invoice_provider() RETURNS trigger LANGUAGE plpgsql SET search_path=public AS $$
BEGIN
  IF NEW.purpose='supplier_invoice' AND NEW.debtor_snapshot ? 'northmill' THEN
    IF NEW.debtor_snapshot->'northmill'->>'cash_account_id' IS DISTINCT FROM NEW.cash_account_id::text OR NOT EXISTS (SELECT 1 FROM public.cash_accounts ca JOIN public.chart_of_accounts coa
      ON coa.company_id=ca.company_id AND coa.account_number=ca.ledger_account AND coa.is_active
      WHERE ca.id=NEW.cash_account_id AND ca.company_id=NEW.company_id AND ca.enabled AND ca.kind='bank'
        AND ca.bank_connection_id IS NULL AND lower(coalesce(ca.bank_name,'')) LIKE '%northmill%'
        AND ca.updated_at=(NEW.debtor_snapshot->'northmill'->>'updated_at')::timestamptz
        AND ca.ledger_account=NEW.debtor_snapshot->'northmill'->>'ledger_account') THEN
      RAISE EXCEPTION 'Northmill debtor mapping changed' USING ERRCODE='check_violation';
    END IF;
    IF NEW.currency<>'SEK' OR NEW.payee_type NOT IN ('bankgiro','plusgiro','bank_account') THEN
      RAISE EXCEPTION 'Northmill payment rail unsupported' USING ERRCODE='check_violation';
    END IF;
    NEW.provider := 'northmill';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.bind_native_invoice_provider() FROM PUBLIC,anon,authenticated;
CREATE TRIGGER bind_native_invoice_provider BEFORE INSERT ON public.payment_orders FOR EACH ROW EXECUTE FUNCTION public.bind_native_invoice_provider();

CREATE FUNCTION public.guard_native_invoice_source() RETURNS trigger LANGUAGE plpgsql SET search_path=public AS $$
DECLARE v_source public.cash_accounts%ROWTYPE;
BEGIN
  IF NEW.provider='northmill' AND NEW.purpose='supplier_invoice' AND NEW.status IN ('approved','submitted') AND NEW.status IS DISTINCT FROM OLD.status THEN
    SELECT * INTO v_source FROM public.cash_accounts WHERE id=NEW.cash_account_id AND company_id=NEW.company_id FOR SHARE;
    IF NOT FOUND OR NOT v_source.enabled OR v_source.bank_connection_id IS NOT NULL
      OR lower(coalesce(v_source.bank_name,'')) NOT LIKE '%northmill%'
      OR v_source.updated_at IS DISTINCT FROM (NEW.debtor_snapshot->'northmill'->>'updated_at')::timestamptz
      OR v_source.ledger_account IS DISTINCT FROM NEW.debtor_snapshot->'northmill'->>'ledger_account' THEN
      RAISE EXCEPTION 'Northmill debtor mapping changed' USING ERRCODE='check_violation';
    END IF;
    PERFORM account_number FROM public.chart_of_accounts WHERE company_id=NEW.company_id AND account_number=v_source.ledger_account AND is_active FOR SHARE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Northmill debtor ledger disabled' USING ERRCODE='check_violation'; END IF;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.guard_native_invoice_source() FROM PUBLIC,anon,authenticated;
CREATE TRIGGER guard_native_invoice_source BEFORE UPDATE ON public.payment_orders FOR EACH ROW EXECUTE FUNCTION public.guard_native_invoice_source();

-- Keep the shared per-company feature registry and database key constraint aligned.
ALTER TABLE public.company_features DROP CONSTRAINT company_features_feature_key_check;
ALTER TABLE public.company_features ADD CONSTRAINT company_features_feature_key_check CHECK (feature_key IN (
  'northmill_payments',
  'bolaget',
  'bolaget_registers',
  'company_questions',
  'question_reply_reader',
  'arkiv',
  'arkiv_brain',
  'agents_page',
  'agent_picture',
  'assistant_chat',
  'support_assistant',
  'inkorg_v2',
  'booking_screen',
  'booking_precedent',
  'salary_extra_runs',
  'autogiro',
  'digital_mailbox',
  'google_mail_connect',
  'receipt_hunt',
  'signing',
  'signing_arsredovisning',
  'annual_report_flow',
  'k3_arsredovisning',
  'open_payments',
  'open_payments_cross_border',
  'open_payments_reading',
  'open_payments_uncovered_banks',
  'collections_pilot',
  'inbox_supplier_invoice_proposals',
  'supplier_payment_auto_book'
));

-- A verified native read can recover the logical provider handle after a lost create
-- answer. The worker retains the actual bank transaction ID in its private journal.
CREATE FUNCTION public.recover_northmill_payment_handle(
  p_company_id uuid,p_user_id uuid,p_order_id uuid,p_session_id uuid,p_digest text
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE v_order public.payment_orders%ROWTYPE;
BEGIN
  IF NOT EXISTS(SELECT 1 FROM public.company_members WHERE company_id=p_company_id AND user_id=p_user_id AND role IN ('owner','admin','member')) THEN
    RAISE EXCEPTION 'unauthorized: recovery requires a company writer' USING ERRCODE='42501';
  END IF;
  SELECT * INTO v_order FROM public.payment_orders WHERE id=p_order_id AND company_id=p_company_id FOR UPDATE;
  IF NOT FOUND OR v_order.provider IS DISTINCT FROM 'northmill' OR v_order.status<>'submitted' OR v_order.provider_payment_id IS NOT NULL THEN RETURN false; END IF;
  PERFORM payment_order_id FROM public.payment_order_native_bindings WHERE payment_order_id=p_order_id AND company_id=p_company_id
    AND user_id=p_user_id AND session_id=p_session_id AND bound_digest=p_digest AND native_account_id IS NOT NULL AND expires_at>now() FOR SHARE;
  IF NOT FOUND THEN RETURN false; END IF;
  UPDATE public.payment_orders SET provider_payment_id=id::text,provider_payment_product='northmill-native',
    create_started_at=NULL,outcome_unknown_at=NULL WHERE id=p_order_id;
  INSERT INTO public.payment_order_events(company_id,payment_order_id,batch_id,event_type,actor_user_id,detail)
    VALUES(p_company_id,p_order_id,v_order.batch_id,'status_changed',p_user_id,jsonb_build_object('source','verified_native_recovery'));
  RETURN true;
END $$;
REVOKE ALL ON FUNCTION public.recover_northmill_payment_handle(uuid,uuid,uuid,uuid,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.recover_northmill_payment_handle(uuid,uuid,uuid,uuid,text) TO service_role;
