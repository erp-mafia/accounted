-- pg-test: covered-by tests/pg/remove-cash-account.pg.test.ts
CREATE OR REPLACE FUNCTION public.invoice_issue_holds_payee_default()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_default uuid;
BEGIN
  IF NEW.credited_invoice_id IS NOT NULL OR COALESCE(NEW.total, 0) < 0
     OR NEW.document_type IN ('delivery_note', 'proforma', 'quote', 'order_confirmation') THEN
    RETURN NEW;
  END IF;
  IF NEW.status IS DISTINCT FROM 'draft'
     AND (TG_OP = 'INSERT' OR OLD.status IS NOT DISTINCT FROM 'draft') THEN
    IF NEW.payment_cash_account_id IS NULL AND NEW.payment_details IS NULL THEN
      PERFORM 1
        FROM public.invoice_payee_defaults d
       WHERE d.company_id = NEW.company_id
         AND d.currency = NEW.currency
         FOR KEY SHARE NOWAIT;
    ELSIF TG_OP = 'UPDATE' AND NEW.payment_cash_account_id IS NULL
          AND OLD.payment_cash_account_id IS NULL AND OLD.payment_details IS NULL THEN
      -- The send rendered a legacy payee. If a default appeared, retry the
      -- render with it. Otherwise keep the printed details on the invoice.
      PERFORM 1
        FROM public.invoice_payee_defaults d
        JOIN public.cash_accounts a ON a.id = d.cash_account_id AND a.company_id = d.company_id
       WHERE d.company_id = NEW.company_id AND d.currency = NEW.currency
         AND a.enabled AND a.invoice_payee
         FOR KEY SHARE OF d NOWAIT;
      IF FOUND THEN
        RAISE EXCEPTION 'INVOICE_PAYEE_CHANGED' USING ERRCODE = 'P0001';
      END IF;
    ELSIF TG_OP = 'UPDATE'
          AND NEW.payment_cash_account_id IS NOT NULL
          AND OLD.payment_cash_account_id IS NULL THEN
      -- The invoice row is already locked by UPDATE. Refuse rather than
      -- wait if a removal holds the account and may need that invoice row.
      PERFORM 1 FROM public.cash_accounts a
       WHERE a.company_id = NEW.company_id AND a.id = NEW.payment_cash_account_id
       FOR KEY SHARE NOWAIT;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'INVOICE_PAYEE_CHANGED' USING ERRCODE = 'P0001';
      END IF;
      -- Pinned by this issue: it must still be the currency's default.
      SELECT d.cash_account_id INTO v_default
        FROM public.invoice_payee_defaults d
       WHERE d.company_id = NEW.company_id
         AND d.currency = NEW.currency
         FOR KEY SHARE NOWAIT;
      IF v_default IS DISTINCT FROM NEW.payment_cash_account_id THEN
        RAISE EXCEPTION 'INVOICE_PAYEE_CHANGED'
          USING ERRCODE = 'P0001',
                DETAIL = 'The default payment account changed or was removed after the invoice was rendered.';
      END IF;
    END IF;
  END IF;
  RETURN NEW;
EXCEPTION WHEN lock_not_available THEN
  RAISE EXCEPTION 'INVOICE_PAYEE_CHANGED' USING ERRCODE = 'P0001',
    DETAIL = 'The payment account is being changed. Reload the draft before trying again.';
END;
$function$;

REVOKE ALL ON FUNCTION public.invoice_issue_holds_payee_default() FROM PUBLIC, anon, authenticated;
