-- A webshop order that will never be booked (a test order, an order the
-- customer cancelled) can be hidden (Dölj) from the Orders page.
--
-- Hiding is not a mark: the row is neither booked outside the integration
-- nor voided, it only leaves the to-book set (Att bokföra, the bulk and day
-- bookings, the open-obligation probe) and moves to the Dolda tab, where
-- Visa igen clears it. The row itself is never deleted: the next store sync
-- would fetch it back. The sync's writes name their columns
-- (lib/webshop-orders/ingest.ts) and never these two, so a re-synced hidden
-- order stays hidden.
--
-- Only an open row can be hidden, and a hidden row takes no booking, invoice
-- or mark: the check refuses either while hidden_at is set. Every existing
-- row has hidden_at null, so the check is added NOT VALID (it reads no row
-- under the table lock) and binds every new and changed row at once.
--
-- No RLS change: the member UPDATE policy already covers the write. No grant:
-- columns of an existing table.

SELECT set_config('lock_timeout', '3s', true);

alter table public.webshop_orders
  add column hidden_at timestamptz,
  add column hidden_by uuid references auth.users(id) on delete set null;

alter table public.webshop_orders
  add constraint webshop_orders_hidden_is_open
  check (
    hidden_at is null
    or (
      journal_entry_id is null
      and invoice_id is null
      and manually_booked_at is null
    )
  )
  not valid;

comment on column public.webshop_orders.hidden_at is
  'When a person hid the row from the Orders page (Dölj): it leaves the to-book set without being booked or marked; null = shown. Cleared by Visa igen.';
comment on column public.webshop_orders.hidden_by is
  'User who hid the row.';

NOTIFY pgrst, 'reload schema';
