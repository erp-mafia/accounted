-- pg-test: covered-by tests/pg/northmill-payment-orders.pg.test.ts
-- Payments made directly in Northmill, read into the payment list by a sync.
-- A bank_payment is never sent from here: it starts at the bank, already unsigned or scheduled there.
ALTER TABLE public.payment_orders DROP CONSTRAINT payment_orders_purpose_check;
ALTER TABLE public.payment_orders ADD CONSTRAINT payment_orders_purpose_check
  CHECK (purpose IN ('supplier_invoice', 'skattekonto', 'salary', 'manual', 'account_transfer', 'bank_payment'));
ALTER TABLE public.payment_orders DROP CONSTRAINT payment_orders_payee_source_check;
ALTER TABLE public.payment_orders ADD CONSTRAINT payment_orders_payee_source_check
  CHECK (payee_source IN ('invoice', 'supplier', 'skatteverket', 'employee', 'manual', 'transfer', 'bank'));
ALTER TABLE public.payment_orders ADD CONSTRAINT payment_orders_bank_payment_shape CHECK (
  CASE WHEN purpose = 'bank_payment' THEN
    provider IS NOT DISTINCT FROM 'northmill' AND payee_source = 'bank' AND currency = 'SEK'
    AND supplier_invoice_id IS NULL AND batch_id IS NULL AND provider_payment_id IS NOT NULL
    AND status NOT IN ('draft', 'approved')
  ELSE payee_source <> 'bank' END
);
ALTER TABLE public.payment_orders DROP CONSTRAINT payment_orders_payee_fields_match;
ALTER TABLE public.payment_orders ADD CONSTRAINT payment_orders_payee_fields_match CHECK (
  (payee_type = 'bankgiro' AND payee_bankgiro IS NOT NULL)
  OR (payee_type = 'plusgiro' AND payee_plusgiro IS NOT NULL)
  OR (payee_type = 'bank_account' AND payee_clearing IS NOT NULL AND payee_account IS NOT NULL)
  OR (payee_type = 'iban' AND payee_iban IS NOT NULL)
  OR (payee_type = 'own_account' AND purpose IN ('account_transfer', 'bank_payment'))
);
ALTER TABLE public.payment_orders DROP CONSTRAINT payment_orders_transfer_shape;
ALTER TABLE public.payment_orders ADD CONSTRAINT payment_orders_transfer_shape CHECK (
  CASE WHEN purpose = 'account_transfer' THEN
    provider IS NOT DISTINCT FROM 'northmill' AND payee_source = 'transfer'
    AND supplier_invoice_id IS NULL AND salary_run_id IS NULL AND employee_id IS NULL
    AND currency = 'SEK' AND reference_type = 'message'
    AND coalesce(jsonb_typeof(transfer_snapshot) = 'object', false)
    AND coalesce(transfer_snapshot->>'company_id' = company_id::text, false)
    AND coalesce(transfer_snapshot->'from'->>'cash_account_id' = cash_account_id::text, false)
    AND coalesce((transfer_snapshot->>'amount_ore')::numeric = amount * 100, false)
    AND coalesce((transfer_snapshot->>'execution_date')::date = requested_execution_date, false)
    AND coalesce(transfer_snapshot->>'message' = reference, false)
    AND coalesce(payee_name = CASE WHEN transfer_snapshot->>'kind' = 'internal'
      THEN transfer_snapshot->'to'->>'name' ELSE transfer_snapshot->'recipient'->>'name' END, false)
    AND coalesce(CASE WHEN payee_type = 'bank_account' THEN
      payee_clearing = CASE WHEN transfer_snapshot->>'kind' = 'internal'
        THEN transfer_snapshot->'to'->>'clearing' ELSE transfer_snapshot->'recipient'->>'clearing' END
      AND payee_account = CASE WHEN transfer_snapshot->>'kind' = 'internal'
        THEN transfer_snapshot->'to'->>'account' ELSE transfer_snapshot->'recipient'->>'account' END
    ELSE payee_type = 'own_account' AND transfer_snapshot->>'kind' = 'internal' END, false)
    AND coalesce(debtor_snapshot->'northmill' = transfer_snapshot->'from', false)
    AND coalesce(transfer_snapshot->>'kind' IN ('internal', 'external'), false)
    AND coalesce(CASE WHEN transfer_snapshot->>'kind' = 'internal' THEN
      coalesce(jsonb_typeof(transfer_snapshot->'to') = 'object', false)
      AND coalesce(transfer_snapshot->'to'->>'cash_account_id' <> cash_account_id::text, false)
      AND coalesce(transfer_snapshot->'to'->>'ledger_account' <> transfer_snapshot->'from'->>'ledger_account', false)
      AND payee_type IN ('own_account', 'bank_account')
    ELSE payee_type = 'bank_account' AND transfer_snapshot->'to' = 'null'::jsonb END, false)
  ELSE transfer_snapshot IS NULL AND (payee_type <> 'own_account' OR purpose = 'bank_payment') AND payee_source <> 'transfer' END
);

NOTIFY pgrst, 'reload schema';
