-- What a kundorder states about its own VAT.
--
-- An offert, a proforma and an invoice can state their own VAT treatment and
-- the country the goods are transported to (invoices.vat_treatment_override
-- and invoices.delivery_country, 20260927223000). A kundorder could not, so
-- the statement was lost between the offert and the invoice the order
-- produces: the customer's card decided instead, and the card only knows
-- services. Goods sold abroad were booked as services (3305 / 3308, rutor 40
-- and 39) instead of goods (3105 / 3108, rutor 36 and 35).
--
-- sales_orders.vat_statement holds the pair as
--   {"vat_treatment": ..., "delivery_country": ...}
-- in the vocabulary of the two invoice columns, read through
-- src/lib/sales-orders/vat-statement.ts. One value rather than two columns,
-- because an order has three states:
--   NULL         saved before this column existed. Nothing is backfilled; the
--                application reads what the source document states, and an
--                order without one follows the customer's card as before.
--   both null    the customer's card decides.
--   otherwise    the order states it.
--
-- Nullable, no default, no row is changed. The table's row level security
-- covers the column. No GRANT: a column added to an existing table is covered
-- by that table's grants, and sales_orders has no column-level privileges.
--
-- NOT VALID first, then VALIDATE, as for the two invoice columns: the scan
-- then runs without blocking reads or writes.

ALTER TABLE public.sales_orders
  ADD COLUMN IF NOT EXISTS vat_statement jsonb;

ALTER TABLE public.sales_orders
  DROP CONSTRAINT IF EXISTS sales_orders_vat_statement_check;
ALTER TABLE public.sales_orders
  ADD CONSTRAINT sales_orders_vat_statement_check
  CHECK (
    vat_statement IS NULL
    OR (
      jsonb_typeof(vat_statement) = 'object'
      AND vat_statement ?& ARRAY['vat_treatment', 'delivery_country']
      AND (
        jsonb_typeof(vat_statement -> 'vat_treatment') = 'null'
        OR vat_statement ->> 'vat_treatment'
           IN ('standard', 'export', 'reverse_charge', 'reverse_charge_domestic', 'outside_scope')
      )
      AND (
        jsonb_typeof(vat_statement -> 'delivery_country') = 'null'
        OR vat_statement ->> 'delivery_country' ~ '^[A-Z]{2}$'
      )
    )
  ) NOT VALID;
ALTER TABLE public.sales_orders
  VALIDATE CONSTRAINT sales_orders_vat_statement_check;

COMMENT ON COLUMN public.sales_orders.vat_statement IS
  'What the order states about its own VAT, carried from its offert or proforma onto its invoices: {"vat_treatment", "delivery_country"} as invoices.vat_treatment_override and invoices.delivery_country. Both null: the customer''s card decides. NULL: saved before the column existed, the source document says.';

NOTIFY pgrst, 'reload schema';
