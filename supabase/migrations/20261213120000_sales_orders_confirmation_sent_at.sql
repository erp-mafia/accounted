-- When a kundorder's order confirmation went to the customer.
--
-- sales_orders.confirmation_sent_at: set by the order confirmation send
-- (src/lib/sales-orders/order-confirmation.ts) once the mail provider has
-- taken the email, and moved forward each time it is sent again. Cleared when
-- the order gets another customer or is reopened after a cancellation: that
-- confirmation was for another customer or another round. The order page shows
-- it. Only the time is stored: the address is the customer card's.
--
-- Nullable and nothing is backfilled: until now no order confirmation could
-- be sent, so NULL (never sent) is true of every existing order.
--
-- No GRANT: a column added to an existing table is covered by that table's
-- grants, and sales_orders has no column-level privileges.

ALTER TABLE public.sales_orders
  ADD COLUMN IF NOT EXISTS confirmation_sent_at timestamptz;

COMMENT ON COLUMN public.sales_orders.confirmation_sent_at IS
  'When the order confirmation was last emailed to the order''s customer; NULL when it was not.';

NOTIFY pgrst, 'reload schema';
