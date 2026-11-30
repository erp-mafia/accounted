-- transactions.stripe_managed_payments: the row belongs to a sale Stripe made
-- as the seller to the end customer (Stripe Managed Payments, "Sold through
-- Link"), as the sale's PaymentIntent states it (managed_payments.enabled).
-- Set by the Stripe feed (src/extensions/general/stripe/lib/transaction-sync.ts)
-- on every row of such a sale: the sale, Stripe's fee, the tax Stripe withheld
-- and pays on itself (a row of its own), and a refund of the sale. False on
-- every other row, and on Stripe rows synced before this column existed.
-- Nothing books from it: it is shown to the agent and in the transaction list,
-- so the end customer's country is not taken for the moms of the row.
--
-- insert_bank_transaction, the boundary of the bank feeds, is left as it is:
-- no bank states it, so a bank row keeps the default. The Stripe feed writes
-- it through the plain insert.
--
-- The views over SELECT t.* take the new column by a CREATE OR REPLACE with
-- the definition of 20261128093000 unchanged: the new column comes last, and
-- the views keep their grants (bank-row-anchors.pg asserts the same columns).
--
-- pg-test: covered-by tests/pg/bank-row-anchors.pg.test.ts

-- transactions is written by every feed sync: fail the migration job instead
-- of queueing writes behind a long lock. A constant default is a catalog-only
-- change, no table rewrite.
SELECT set_config('lock_timeout', '5s', true);

ALTER TABLE public.transactions
  ADD COLUMN IF NOT EXISTS stripe_managed_payments boolean NOT NULL DEFAULT false;

COMMENT ON COLUMN public.transactions.stripe_managed_payments IS
  'Stripe feed: a row of a sale Stripe made as the seller to the end customer (Stripe Managed Payments), from the PaymentIntent. Stripe handles the end customer''s VAT; the buyer countries do not decide the row''s moms.';

CREATE OR REPLACE VIEW public.unbooked_bank_rows WITH (security_invoker = true) AS
  SELECT t.*
  FROM public.transactions t
  WHERE t.journal_entry_id IS NULL
    AND NOT EXISTS (
      SELECT 1 FROM public.bank_row_anchors a
      WHERE a.company_id = t.company_id AND a.transaction_id = t.id AND a.via <> 'pointer'
    )
  UNION ALL
  SELECT t.*
  FROM public.journal_entries e
  JOIN public.transactions t ON t.journal_entry_id = e.id AND t.company_id = e.company_id
  WHERE e.status <> 'posted'
    AND NOT EXISTS (
      SELECT 1 FROM public.bank_row_anchors a
      WHERE a.company_id = t.company_id AND a.transaction_id = t.id
    );

CREATE OR REPLACE VIEW public.open_bank_rows WITH (security_invoker = true) AS
  SELECT u.*
  FROM public.unbooked_bank_rows u
  WHERE NOT u.is_ignored
    AND u.is_business IS NOT FALSE;

NOTIFY pgrst, 'reload schema';
