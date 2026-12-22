-- Removing a bank account leaves every invoice printing what it printed, and no draft printing
-- the removed account.
--
-- remove_cash_account (20261208120000) lets an account that is an invoice payment account go:
-- the invoice default cascades and the invoice reference is set null. Two cases were left:
-- - An issued invoice that chose no account and froze nothing prints the currency default.
--   With the default gone it printed no payment details, and its PDF was refused
--   (INVOICE_SEND_PAYMENT_ACCOUNT_MISSING). Its details are now frozen from the account first.
-- - A draft that chose the account kept the account's frozen details with no account behind
--   them, and the next send printed them without checking. They are now cleared, so the
--   draft takes the default again or asks for an account.
-- Issued invoices that already froze details keep them. Moving a bank to another account
-- (bank_move_carries_payee) is not changed: it moves the default and the details with it.
CREATE OR REPLACE FUNCTION public.remove_cash_account(
  p_company_id uuid,
  p_cash_account_id uuid,
  p_user_id uuid DEFAULT NULL,
  p_dry_run boolean DEFAULT false
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
-- Same budget as undo_bank_file_import: the authenticated role carries an 8s
-- statement_timeout on hosted Supabase, and an account can hold thousands of
-- synced rows.
SET statement_timeout TO '290s'
AS $function$
DECLARE
  v_actor          uuid;
  v_role           text;
  v_row            public.cash_accounts;
  v_dependencies   text[];
  v_transactions   integer := 0;
  v_booked         integer := 0;
  v_ignored        integer := 0;
  v_match_history  integer := 0;
  v_underlag       integer := 0;
  v_obligations    integer := 0;
  v_deleted        integer := 0;
  v_ledger_entries integer := 0;
  v_invoices       integer := 0;
BEGIN
  IF auth.role() = 'service_role' THEN
    v_actor := COALESCE(p_user_id, auth.uid());
  ELSE
    v_actor := auth.uid();
  END IF;

  SELECT cm.role INTO v_role
    FROM public.company_members cm
   WHERE cm.company_id = p_company_id
     AND cm.user_id = v_actor;

  IF v_role IS NULL OR v_role NOT IN ('owner', 'admin') THEN
    RAISE EXCEPTION 'CASH_ACCOUNT_REMOVE_ADMIN_ONLY: only company owners and admins can remove a bank account'
      USING ERRCODE = '42501';
  END IF;

  IF p_dry_run THEN
    SELECT * INTO v_row
      FROM public.cash_accounts
     WHERE company_id = p_company_id AND id = p_cash_account_id;
  ELSE
    PERFORM public.lock_cash_account_company(p_company_id);
    SELECT * INTO v_row
      FROM public.cash_accounts
     WHERE company_id = p_company_id AND id = p_cash_account_id
       FOR UPDATE;
  END IF;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'not_found');
  END IF;

  IF v_row.bank_connection_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.bank_connections b
     WHERE b.company_id = p_company_id
       AND b.id = v_row.bank_connection_id
       AND b.status = 'revoked'
  ) THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'bank_connected');
  END IF;


  -- Lock every row before any anchor predicate reads it (promotion's order).
  IF NOT p_dry_run THEN
    PERFORM 1 FROM public.transactions
     WHERE company_id = p_company_id AND cash_account_id = p_cash_account_id
     ORDER BY id
       FOR UPDATE;
  END IF;

  SELECT
    count(*),
    count(*) FILTER (
      WHERE NOT public.cash_transaction_is_movable(p_company_id, t.id)
         OR EXISTS (SELECT 1 FROM public.supplier_invoices s
                     WHERE s.company_id = p_company_id AND s.transaction_id = t.id)
         -- No ON DELETE action and no index on legacy_transaction_id: an
         -- uncorrelated IN, so the company's orders are read once.
         OR t.id IN (SELECT w.legacy_transaction_id FROM public.webshop_orders w
                      WHERE w.company_id = p_company_id AND w.legacy_transaction_id IS NOT NULL)
    ),
    count(*) FILTER (WHERE t.is_ignored),
    count(*) FILTER (WHERE EXISTS (SELECT 1 FROM public.payment_match_log p WHERE p.transaction_id = t.id)),
    count(*) FILTER (
      WHERE t.document_id IS NOT NULL
         OR t.receipt_id IS NOT NULL
         OR EXISTS (SELECT 1 FROM public.invoice_inbox_items i
                     WHERE i.company_id = p_company_id AND i.matched_transaction_id = t.id)
         OR EXISTS (SELECT 1 FROM public.receipts r WHERE r.matched_transaction_id = t.id)
    )
    INTO v_transactions, v_booked, v_ignored, v_match_history, v_underlag
    FROM public.transactions t
   WHERE t.company_id = p_company_id
     AND t.cash_account_id = p_cash_account_id;

  IF v_booked > 0 THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'booked', 'transactions', v_booked);
  END IF;
  IF v_ignored > 0 THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'ignored', 'transactions', v_ignored);
  END IF;
  IF v_match_history > 0 THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'match_history', 'transactions', v_match_history);
  END IF;

  -- What keeps the row itself alive, once its transactions could go.
  -- Only what outside the bank account holds on to it: reconciliation history and its
  -- underlag, payment orders (ON DELETE RESTRICT). Payee details, the invoice default and
  -- issued invoices let go by themselves (cascade / SET NULL; invoices keep their printed
  -- payment_details).
  v_dependencies := ARRAY(
    SELECT d FROM unnest(COALESCE(public.cash_account_retirement_dependencies(p_company_id, p_cash_account_id), '{}')) d
     WHERE d IN ('reconciliation', 'reconciliation-attachment')
  );
  IF EXISTS (SELECT 1 FROM public.payment_orders o
              WHERE o.company_id = p_company_id AND o.cash_account_id = p_cash_account_id) THEN
    v_dependencies := v_dependencies || 'payment-orders'::text;
  END IF;
  IF cardinality(v_dependencies) > 0 THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'in_use', 'dependencies', to_jsonb(v_dependencies));
  END IF;

  -- What the books keep: verifikat with lines on the ledger account. Never touched here.
  SELECT count(DISTINCT e.id) INTO v_ledger_entries
    FROM public.journal_entry_lines l
    JOIN public.journal_entries e ON e.id = l.journal_entry_id
   WHERE e.company_id = p_company_id
     AND e.status IN ('posted', 'reversed')
     AND l.account_number = v_row.ledger_account;
  SELECT count(*) INTO v_invoices
    FROM public.invoices i
   WHERE i.company_id = p_company_id AND i.payment_cash_account_id = p_cash_account_id;

  IF p_dry_run THEN
    RETURN jsonb_build_object(
      'ok', true,
      'dry_run', true,
      'cash_account_id', v_row.id,
      'ledger_account', v_row.ledger_account,
      'transactions', v_transactions,
      'underlag', v_underlag,
      'ledger_entries', v_ledger_entries,
      'primary', v_row.is_primary,
      'invoice_payee', v_row.invoice_payee,
      'invoices', v_invoices
    );
  END IF;

  UPDATE public.agreement_obligations o
     SET status = 'expected', transaction_id = NULL, matched_basis = NULL, matched_at = NULL
   WHERE o.company_id = p_company_id
     AND o.transaction_id IN (
       SELECT t.id FROM public.transactions t
        WHERE t.company_id = p_company_id AND t.cash_account_id = p_cash_account_id
     );
  GET DIAGNOSTICS v_obligations = ROW_COUNT;

  WITH deleted AS (
    DELETE FROM public.transactions t
     WHERE t.company_id = p_company_id
       AND t.cash_account_id = p_cash_account_id
    RETURNING t.id
  )
  SELECT count(*) INTO v_deleted FROM deleted;

  -- transactions.cash_account_id is ON DELETE SET NULL: a row left behind
  -- would silently move to the primary. Under the locks above none can be.
  IF EXISTS (
    SELECT 1 FROM public.transactions
     WHERE company_id = p_company_id AND cash_account_id = p_cash_account_id
  ) THEN
    RAISE EXCEPTION 'CASH_ACCOUNT_OPERATION_BUSY' USING ERRCODE = 'PT409';
  END IF;

  -- The invoices the account's leaving would change. An issued invoice that prints the
  -- currency default (no account chosen, nothing frozen) prints this account's details: the
  -- default goes with the account (cascade), so they are frozen on the invoice first, as
  -- issue freezes a chosen account's. A draft that chose this account loses the choice
  -- (ON DELETE SET NULL); its frozen details go too, or the next send would print them
  -- unchecked. It takes the default again, or asks for an account.
  UPDATE public.invoices i
     SET payment_details = public.cash_account_payee_json(p_cash_account_id)
    FROM public.invoice_payee_defaults d
   WHERE d.company_id = p_company_id
     AND d.cash_account_id = p_cash_account_id
     AND i.company_id = p_company_id
     AND i.currency = d.currency
     AND i.status IS DISTINCT FROM 'draft'
     AND i.payment_cash_account_id IS NULL
     AND i.payment_details IS NULL
     AND i.document_type = 'invoice'
     AND i.credited_invoice_id IS NULL
     AND COALESCE(i.total, 0) >= 0;

  UPDATE public.invoices i
     SET payment_details = NULL
   WHERE i.company_id = p_company_id
     AND i.payment_cash_account_id = p_cash_account_id
     AND i.status = 'draft'
     AND i.payment_details IS NOT NULL;

  DELETE FROM public.cash_accounts
   WHERE company_id = p_company_id AND id = p_cash_account_id;

  INSERT INTO public.audit_log (
    user_id, company_id, action, table_name, record_id, actor_id,
    old_state, new_state, description
  ) VALUES (
    v_actor, p_company_id, 'DELETE', 'cash_accounts', v_row.id, v_actor,
    jsonb_build_object(
      'id', v_row.id,
      'name', v_row.name,
      'ledger_account', v_row.ledger_account,
      'currency', v_row.currency,
      'source', v_row.source,
      'enabled', v_row.enabled,
      'is_primary', v_row.is_primary,
      'invoice_payee', v_row.invoice_payee,
      'voucher_series', v_row.voucher_series,
      'bank_connection_id', v_row.bank_connection_id,
      'created_at', v_row.created_at
    ),
    jsonb_build_object(
      'name', v_row.name,
      'ledger_account', v_row.ledger_account,
      'deleted_transactions', v_deleted,
      'kept_ledger_entries', v_ledger_entries,
      'released_underlag', v_underlag,
      'released_obligations', v_obligations
    ),
    'Bank account removed with its unbooked transactions; the ledger account and its verifikat are kept'
  );

  RETURN jsonb_build_object(
    'ok', true,
    'dry_run', false,
    'cash_account_id', v_row.id,
    'ledger_account', v_row.ledger_account,
    'deleted_transactions', v_deleted,
    'released_underlag', v_underlag,
    'released_obligations', v_obligations
  );
END;
$function$;

-- Same discipline as undo_bank_file_import: PUBLIC and anon revoked, the
-- session client (scoped by the owner/admin gate) and the service role kept.

REVOKE EXECUTE ON FUNCTION public.remove_cash_account(uuid, uuid, uuid, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.remove_cash_account(uuid, uuid, uuid, boolean) TO authenticated, service_role;

COMMENT ON FUNCTION public.remove_cash_account(uuid, uuid, uuid, boolean) IS
  'Removes a bank account with its unbooked transactions in one transaction; the ledger account and its verifikat are never touched. Refuses with a reason (not_found, bank_connected, booked, ignored, match_history, in_use: reconciliation, reconciliation-attachment, payment-orders). The dry run also reports ledger_entries, primary, invoice_payee and invoices. Underlag stays; its pairing with a removed row is released. Owner/admin; p_user_id is honored only for service_role. Writes one audit_log row.';

NOTIFY pgrst, 'reload schema';
