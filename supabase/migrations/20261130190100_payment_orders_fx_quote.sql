-- Payments abroad (cross-border) under a currency exchange quote.
--
-- A payment order in another currency than the paying account's is sent to
-- the bank under a quote from the payment provider, asked for right before
-- the payment is created at the bank (lib/payments/orders/signing.ts). The
-- quote is kept on the order: what the bank debit will move (fx_total_amount,
-- in the paying account's currency, the provider's fee included), the fee
-- itself, the rate and when it was asked for. The debit match settles the
-- order against fx_total_amount, and the booking puts the fee on the bank
-- fee account and the rest of the difference on the exchange-rate accounts.
--
-- Plain nullable columns: written by the service role while the order is
-- being sent (status submitted), and a new quote replaces an old one when the
-- payment is recreated. The lifecycle trigger's frozen instruction list is
-- unchanged: the quote is the bank's answer, not the instruction a person
-- approved. Table-level grants cover the new columns.

ALTER TABLE public.payment_orders
  ADD COLUMN IF NOT EXISTS fx_quote_id text,
  ADD COLUMN IF NOT EXISTS fx_rate numeric(20, 10),
  ADD COLUMN IF NOT EXISTS fx_fee numeric(14, 2),
  ADD COLUMN IF NOT EXISTS fx_total_amount numeric(14, 2),
  ADD COLUMN IF NOT EXISTS fx_quoted_at timestamptz;

-- A quote is whole or absent.
ALTER TABLE public.payment_orders
  DROP CONSTRAINT IF EXISTS payment_orders_fx_quote_whole;
ALTER TABLE public.payment_orders
  ADD CONSTRAINT payment_orders_fx_quote_whole CHECK (
    (fx_quote_id IS NULL AND fx_rate IS NULL AND fx_fee IS NULL AND fx_total_amount IS NULL AND fx_quoted_at IS NULL)
    OR (fx_quote_id IS NOT NULL AND fx_rate > 0 AND fx_fee >= 0 AND fx_total_amount > 0 AND fx_quoted_at IS NOT NULL)
  );

COMMENT ON COLUMN public.payment_orders.fx_quote_id IS 'The payment provider''s currency exchange quote the payment was created under (cross-border); null for a payment in the paying account''s currency.';
COMMENT ON COLUMN public.payment_orders.fx_rate IS 'The quote''s rate: units of the paying account''s currency per unit of the order''s currency.';
COMMENT ON COLUMN public.payment_orders.fx_fee IS 'The provider''s fee in the quote, in the paying account''s currency.';
COMMENT ON COLUMN public.payment_orders.fx_total_amount IS 'What the bank debit moves under the quote, in the paying account''s currency, the fee included.';
COMMENT ON COLUMN public.payment_orders.fx_quoted_at IS 'When the quote was asked for: the provider voids it unless the payment is signed within an hour.';
