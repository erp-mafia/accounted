-- pg-test: covered-by tests/pg/northmill-payment-orders.pg.test.ts
-- 20261213235400_payment_orders_expense_payout (upstream) re-created
-- payment_orders_purpose_check with its own list, which lacks the Northmill
-- purposes account_transfer (20261212110000) and bank_payment (20261212130000).
-- This puts the full list back. A database that already holds Northmill orders
-- applies the upstream file with this list in its CHECK, or its VALIDATE fails.
ALTER TABLE public.payment_orders
  DROP CONSTRAINT IF EXISTS payment_orders_purpose_check;
ALTER TABLE public.payment_orders
  ADD CONSTRAINT payment_orders_purpose_check
  CHECK (purpose IN ('supplier_invoice', 'skattekonto', 'salary', 'manual', 'expense_payout', 'account_transfer', 'bank_payment')) NOT VALID;
ALTER TABLE public.payment_orders
  VALIDATE CONSTRAINT payment_orders_purpose_check;
