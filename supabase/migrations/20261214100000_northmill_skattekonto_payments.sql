-- pg-test: covered-by tests/pg/northmill-skattekonto-payments.pg.test.ts
-- A payment to the skattekonto may leave from a Northmill account, like a
-- supplier payment: create_skattekonto_payment_order takes the server-resolved
-- debtor snapshot, and a snapshot naming a Northmill source binds the order to
-- the Northmill provider. The skattekonto order is also edited in place while
-- nobody has signed it (a same-day addition replaces its account and debtor),
-- so the binding follows the snapshot on that update too: a Northmill source
-- binds an unbound draft, and a draft already bound to Northmill refuses
-- another bank's account (provider is written once). Once approved the frozen
-- source is checked exactly as for a supplier payment.

CREATE OR REPLACE FUNCTION public.bind_native_invoice_provider() RETURNS trigger LANGUAGE plpgsql SET search_path=public AS $$
BEGIN
  IF NEW.purpose NOT IN ('supplier_invoice','skattekonto') THEN RETURN NEW; END IF;
  -- Only a skattekonto draft is re-addressed after creation (the same-day addition).
  IF TG_OP = 'UPDATE' AND NOT (NEW.purpose = 'skattekonto' AND NEW.status = 'draft'
      AND (NEW.debtor_snapshot IS DISTINCT FROM OLD.debtor_snapshot OR NEW.cash_account_id IS DISTINCT FROM OLD.cash_account_id)) THEN
    RETURN NEW;
  END IF;
  IF NEW.debtor_snapshot ? 'northmill' THEN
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
  ELSIF TG_OP = 'UPDATE' AND NEW.provider = 'northmill' THEN
    -- provider is written once (20261010090000): a draft bound to Northmill
    -- cannot move to another bank's account. The service refuses that addition
    -- first (SKATTEKONTO_PAYMENT_ALREADY_IN_PAYMENT, reason other_bank).
    RAISE EXCEPTION 'skattekonto draft is bound to Northmill' USING ERRCODE='check_violation';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.bind_native_invoice_provider() FROM PUBLIC,anon,authenticated;

DROP TRIGGER bind_native_invoice_provider ON public.payment_orders;
CREATE TRIGGER bind_native_invoice_provider BEFORE INSERT OR UPDATE ON public.payment_orders
  FOR EACH ROW EXECUTE FUNCTION public.bind_native_invoice_provider();

CREATE OR REPLACE FUNCTION public.guard_native_invoice_source() RETURNS trigger LANGUAGE plpgsql SET search_path=public AS $$
DECLARE v_source public.cash_accounts%ROWTYPE;
BEGIN
  IF NEW.provider='northmill' AND NEW.purpose IN ('supplier_invoice','skattekonto') AND NEW.status IN ('approved','submitted') AND NEW.status IS DISTINCT FROM OLD.status THEN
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
