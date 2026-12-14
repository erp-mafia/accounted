-- pg-test: covered-by tests/pg/remove-cash-account.pg.test.ts
-- An invoice that prints the company default is issued with that default pinned, and the
-- issue is refused when the default changed or was removed after the document was rendered
-- (review of 20261214130000).
--
-- The send route renders the PDF before the issue step. A default removed (or switched to
-- another account) between the two left an invoice issued with no stored details while the
-- emailed PDF printed the old account. The route now reads the default once, renders with it
-- and issues with it pinned (payment_cash_account_id and payment_details set in the same
-- status update). This trigger checks the pin under a lock on the default row: the removal
-- locks that row FOR UPDATE before its freeze, so either the issue commits first (and the
-- invoice keeps the details it printed when the account goes: ON DELETE SET NULL on the
-- account, payment_details stay), or the issue waits and then finds the default gone or
-- moved on, and refuses with INVOICE_PAYEE_CHANGED. Nothing is sent then: the route issues
-- before it emails.
--
-- An issue that pins nothing keeps the 20261214130000 behaviour.

CREATE OR REPLACE FUNCTION public.invoice_issue_holds_payee_default()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_default uuid;
BEGIN
  IF NEW.status IS DISTINCT FROM 'draft'
     AND (TG_OP = 'INSERT' OR OLD.status IS NOT DISTINCT FROM 'draft') THEN
    IF NEW.payment_cash_account_id IS NULL AND NEW.payment_details IS NULL THEN
      PERFORM 1
        FROM public.invoice_payee_defaults d
       WHERE d.company_id = NEW.company_id
         AND d.currency = NEW.currency
         FOR KEY SHARE;
    ELSIF TG_OP = 'UPDATE'
          AND NEW.payment_cash_account_id IS NOT NULL
          AND OLD.payment_cash_account_id IS NULL THEN
      -- Pinned by this issue: it must still be the currency's default.
      SELECT d.cash_account_id INTO v_default
        FROM public.invoice_payee_defaults d
       WHERE d.company_id = NEW.company_id
         AND d.currency = NEW.currency
         FOR KEY SHARE;
      IF v_default IS DISTINCT FROM NEW.payment_cash_account_id THEN
        RAISE EXCEPTION 'INVOICE_PAYEE_CHANGED'
          USING ERRCODE = 'P0001',
                DETAIL = 'The default payment account changed or was removed after the invoice was rendered.';
      END IF;
    END IF;
  END IF;
  RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION public.invoice_issue_holds_payee_default() FROM PUBLIC, anon, authenticated;
