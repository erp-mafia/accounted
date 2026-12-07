-- The buyer's EU VAT number on webshop order rows: the number the buyer gave
-- at the store's checkout, which WooCommerce VAT plugins keep in the order's
-- meta (_billing_vat_number and the like). Stored only when it has an EU
-- member state's prefix and that state's format.
--
-- A customer that Skapa faktura creates from the order gets it when the
-- customer is an EU business whose billing country the prefix names, the
-- goods have an EU destination and VIES confirms the number; the draft then
-- states that destination. The buyer having given the seller its number is a
-- condition for the exempt intra-EU supply (ML 10 kap. 43 § p. 2), and the
-- invoice carries it (ML 17 kap. 24 § p. 4). A matched or chosen customer
-- keeps the card it has.
--
-- WooCommerce order rows only; the other platforms and refund rows read
-- null, and existing rows read null until the sync reads their order again.
--
-- Not a financial field: the freeze trigger does not cover it. The sync
-- refreshes it like the other customer fields, never on a booked, invoiced
-- or manually marked row.

alter table public.webshop_orders
  add column customer_vat_number text;

comment on column public.webshop_orders.customer_vat_number is
  'Buyer''s EU VAT number from the store''s checkout (WooCommerce order meta), well-formed for its prefix; a customer created from the order gets it once VIES confirms it.';

NOTIFY pgrst, 'reload schema';
