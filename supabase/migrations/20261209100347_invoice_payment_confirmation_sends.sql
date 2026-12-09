-- One row per payment confirmation email sent
-- (POST /api/invoices/[id]/send-payment-confirmation).
--
-- Until now a confirmation left only a log line: the delivery history
-- (invoice_deliveries) has no kind column for it, and a row there would read
-- as the invoice's own sent email. Every plan can now email, and a company
-- without the email_send capability sends a number of emails a month
-- (src/lib/usage/free-email.ts), counted from each send's own log, so the
-- confirmations get theirs.
--
-- Written by the route through the service role after the provider accepted
-- the email; company members read their company's rows. No audit trigger:
-- the row is itself the record of the send.

CREATE TABLE public.invoice_payment_confirmation_sends (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id          uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  invoice_id          uuid NOT NULL REFERENCES public.invoices(id) ON DELETE CASCADE,
  user_id             uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  provider_message_id text,
  sent_at             timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.invoice_payment_confirmation_sends ENABLE ROW LEVEL SECURITY;

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.invoice_payment_confirmation_sends TO service_role;
GRANT SELECT ON TABLE public.invoice_payment_confirmation_sends TO authenticated;

CREATE POLICY "view own-company invoice_payment_confirmation_sends"
  ON public.invoice_payment_confirmation_sends
  FOR SELECT USING (company_id IN (SELECT public.user_company_ids()));

-- The monthly count reads by company and month.
CREATE INDEX idx_invoice_payment_confirmation_sends_company_sent
  ON public.invoice_payment_confirmation_sends (company_id, sent_at);
CREATE INDEX idx_invoice_payment_confirmation_sends_invoice
  ON public.invoice_payment_confirmation_sends (invoice_id);

COMMENT ON TABLE public.invoice_payment_confirmation_sends IS
  'One row per payment confirmation email sent; counted by the free plan''s monthly emails (src/lib/usage/free-email.ts).';

NOTIFY pgrst, 'reload schema';
