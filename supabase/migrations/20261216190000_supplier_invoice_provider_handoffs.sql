-- Supplier invoices handed over to a payment provider, to be paid there.
--
-- A company that has connected a payment provider which takes supplier
-- invoices (payment_feed_connections.accepts) can hand an invoice over
-- instead of putting it in a payment file or a bank payment. A person pays it
-- at the provider. Handing it over books nothing and settles nothing: the
-- payment is booked when the provider's own row for it is matched.
--
-- supplier_invoice_provider_handoffs: one row per hand-over. Its id is the
-- reference the provider holds the invoice under, so a hand-over sent twice
-- is one invoice there, and one that has ended is never used again.
--
--   sending  stored here, not yet confirmed by the provider
--   sent     the provider holds it
--   ending   to be closed at the provider (paid or credited here, or taken
--            back); the invoice stays covered until the provider has answered
--   ended    the provider no longer holds it to be paid
--   refused  the provider did not take it
--
-- One invoice is never paid through two channels. The payment file, the bank
-- payment and the hand-over each decide under the invoice row's lock, which
-- create_payment_orders() and create_supplier_payment_batch() already take
-- FOR UPDATE before they insert:
--
--   * guard_supplier_invoice_handoff_insert takes the same lock and refuses a
--     hand-over of an invoice that is not payable, is debited by the supplier,
--     or is covered by an open bank payment or an open payment file; and one
--     through a connection that is not active, under a share lock on the
--     connection row, so a disconnect and a hand-over never both land;
--   * refuse_payment_for_handed_over_invoice refuses a bank payment or a
--     payment file line for an invoice with an open hand-over;
--   * guard_handed_over_invoice_auto_debit refuses the auto_debit mark on one.
--
-- An invoice that becomes paid, credited or reversed, whichever way, ends its
-- hand-over; one whose amount left changes (a part credit, a part payment) or
-- that is disputed is taken back, since the provider would pay what was sent.
-- end_handoff_when_invoice_changes marks it and makes the connection due, so
-- the next run (every ten minutes) closes or withdraws it at the provider.
--
-- Members read; every write goes through the service role after the route
-- authorised the user. `request` is what was sent, the payee's account
-- included, and is withheld from members.
--
-- Existing rows: none is changed. A connection made before this accepts
-- nothing until it is connected again.
--
-- LOCKS: CREATE TRIGGER holds supplier_invoices, payment_orders and
-- supplier_payment_batch_items against writes for a moment. lock_timeout caps
-- the wait at 5 s: past it the migration fails and runs again, rather than
-- queueing every invoice write behind a long transaction.
--
-- pg-test: tests/pg/supplier-invoice-provider-handoffs.pg.test.ts

SELECT set_config('lock_timeout', '5s', true);

-- 1. What a connected provider takes --------------------------------------------

ALTER TABLE public.payment_feed_connections
  ADD COLUMN accepts text[] NOT NULL DEFAULT '{}'
    CHECK (cardinality(accepts) <= 16);

COMMENT ON COLUMN public.payment_feed_connections.accepts IS
  'What the provider takes from this ledger (PAYMENT_FEED_ACCEPTS in packages/connect-contract), as Connect stated it at the last connect.';

GRANT SELECT (accepts) ON public.payment_feed_connections TO authenticated;

-- Target of the composite foreign key below.
CREATE UNIQUE INDEX uq_payment_feed_connections_id_company
  ON public.payment_feed_connections (id, company_id);

-- 2. The hand-overs ---------------------------------------------------------------

CREATE TABLE public.supplier_invoice_provider_handoffs (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id          uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  connection_id       uuid NOT NULL,
  supplier_invoice_id uuid NOT NULL,
  -- The provider's name as the connection carried it, kept for when the connection has ended.
  provider_name       text NOT NULL CHECK (length(btrim(provider_name)) BETWEEN 1 AND 80),
  amount              numeric NOT NULL CHECK (amount > 0),
  currency            text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  -- The contract's supplier invoice as it is sent, the same on every try.
  request             jsonb NOT NULL CHECK (jsonb_typeof(request) = 'object'),
  status              text NOT NULL DEFAULT 'sending'
                        CHECK (status IN ('sending', 'sent', 'ending', 'ended', 'refused')),
  end_reason          text CHECK (end_reason IN ('settled', 'withdrawn', 'disconnected')),
  -- Why the provider did not take it, or did not let it be taken back (PAYMENT_FEED_INVOICE_REFUSALS).
  refusal             text CHECK (refusal IS NULL OR length(refusal) BETWEEN 1 AND 64),
  created_by          uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at          timestamptz NOT NULL DEFAULT now(),
  sent_at             timestamptz,
  ended_at            timestamptz,
  updated_at          timestamptz NOT NULL DEFAULT now(),
  -- Composite keys: the hand-over, its connection and its invoice are one company's.
  CONSTRAINT fk_supplier_invoice_provider_handoffs_connection
    FOREIGN KEY (connection_id, company_id)
    REFERENCES public.payment_feed_connections (id, company_id) ON DELETE CASCADE,
  -- RESTRICT: the hand-over documents a payment instruction given outside the
  -- ledger. Deleting an invoice checks for one first (deleteSupplierInvoice).
  CONSTRAINT fk_supplier_invoice_provider_handoffs_invoice
    FOREIGN KEY (supplier_invoice_id, company_id)
    REFERENCES public.supplier_invoices (id, company_id) ON DELETE RESTRICT,
  CONSTRAINT supplier_invoice_provider_handoffs_over_iff_ended
    CHECK ((status IN ('ended', 'refused')) = (ended_at IS NOT NULL)),
  CONSTRAINT supplier_invoice_provider_handoffs_ending_has_reason
    CHECK ((status IN ('ending', 'ended')) = (end_reason IS NOT NULL)),
  CONSTRAINT supplier_invoice_provider_handoffs_refused_has_refusal
    CHECK (status <> 'refused' OR refusal IS NOT NULL)
);

COMMENT ON TABLE public.supplier_invoice_provider_handoffs IS
  'Supplier invoices handed over to a connected payment provider to be paid there. Books nothing. An open one (sending, sent, ending) keeps the invoice out of every other payment channel.';

CREATE UNIQUE INDEX supplier_invoice_provider_handoffs_one_open
  ON public.supplier_invoice_provider_handoffs (supplier_invoice_id)
  WHERE status IN ('sending', 'sent', 'ending');

CREATE INDEX supplier_invoice_provider_handoffs_invoice
  ON public.supplier_invoice_provider_handoffs (company_id, supplier_invoice_id);

-- What a run still owes the provider.
CREATE INDEX supplier_invoice_provider_handoffs_owed
  ON public.supplier_invoice_provider_handoffs (connection_id, created_at)
  WHERE status IN ('sending', 'ending');

CREATE TRIGGER set_updated_at_supplier_invoice_provider_handoffs
  BEFORE UPDATE ON public.supplier_invoice_provider_handoffs
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

ALTER TABLE public.supplier_invoice_provider_handoffs ENABLE ROW LEVEL SECURITY;

CREATE POLICY "members read supplier_invoice_provider_handoffs"
  ON public.supplier_invoice_provider_handoffs FOR SELECT
  USING (company_id IN (SELECT public.user_company_ids()));

REVOKE ALL ON TABLE public.supplier_invoice_provider_handoffs FROM PUBLIC, anon, authenticated;
GRANT SELECT (
  id, company_id, connection_id, supplier_invoice_id, provider_name, amount, currency,
  status, end_reason, refusal, created_by, created_at, sent_at, ended_at, updated_at
) ON public.supplier_invoice_provider_handoffs TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.supplier_invoice_provider_handoffs TO service_role;

-- 3. One channel per invoice --------------------------------------------------------

CREATE OR REPLACE FUNCTION public.guard_supplier_invoice_handoff_insert()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_invoice    public.supplier_invoices%ROWTYPE;
  v_connection text;
  v_reason     text;
BEGIN
  -- The invoice first, the lock the payment functions take: whoever waited
  -- reads what the other committed. An invoice change takes the invoice and
  -- then the connection too (end_handoff_when_invoice_changes), so the two
  -- never wait on each other in opposite order.
  SELECT * INTO v_invoice
    FROM public.supplier_invoices si
   WHERE si.id = NEW.supplier_invoice_id AND si.company_id = NEW.company_id
     FOR UPDATE;

  -- Shared with every hand-over through the connection, and waited on by a
  -- disconnect: whichever lands second sees the other.
  SELECT c.status INTO v_connection
    FROM public.payment_feed_connections c
   WHERE c.id = NEW.connection_id AND c.company_id = NEW.company_id
     FOR SHARE;
  IF v_connection IS DISTINCT FROM 'active' THEN
    RAISE EXCEPTION 'SI_HANDOFF_REFUSED'
      USING ERRCODE = 'check_violation',
            DETAIL = jsonb_build_object('reason', 'connection_not_active', 'supplier_invoice_id', NEW.supplier_invoice_id)::text;
  END IF;

  -- Read from the row, not FOUND: the connection's read came after it.
  IF v_invoice.id IS NULL THEN
    v_reason := 'not_found';
  ELSIF v_invoice.is_credit_note
     OR v_invoice.status NOT IN ('registered', 'approved', 'partially_paid', 'overdue')
     OR v_invoice.remaining_amount <= 0 THEN
    v_reason := 'not_payable';
  ELSIF v_invoice.auto_debit THEN
    v_reason := 'auto_debit';
  ELSIF NEW.currency IS DISTINCT FROM v_invoice.currency OR NEW.amount <> round(v_invoice.remaining_amount, 2) THEN
    -- Read before the lock and changed since (a part payment, a part credit):
    -- the provider would be sent what is no longer owed.
    v_reason := 'amount_changed';
  ELSIF EXISTS (
    SELECT 1 FROM public.payment_orders po
     WHERE po.company_id = NEW.company_id
       AND po.supplier_invoice_id = NEW.supplier_invoice_id
       AND (po.status IN ('draft', 'approved', 'submitted', 'awaiting_signature',
                          'awaiting_second_signer', 'accepted')
            OR (po.status = 'executed' AND po.supplier_invoice_payment_id IS NULL))
  ) THEN
    v_reason := 'in_bank_payment';
  ELSIF EXISTS (
    SELECT 1
      FROM public.supplier_payment_batch_items i
      JOIN public.supplier_payment_batches b ON b.id = i.batch_id AND b.company_id = i.company_id
     WHERE i.company_id = NEW.company_id
       AND i.supplier_invoice_id = NEW.supplier_invoice_id
       AND b.status = 'created'
  ) THEN
    v_reason := 'in_payment_file';
  END IF;

  IF v_reason IS NOT NULL THEN
    RAISE EXCEPTION 'SI_HANDOFF_REFUSED'
      USING ERRCODE = 'check_violation',
            DETAIL = jsonb_build_object('reason', v_reason, 'supplier_invoice_id', NEW.supplier_invoice_id)::text;
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.guard_supplier_invoice_handoff_insert() FROM PUBLIC, anon, authenticated, service_role;

CREATE TRIGGER guard_supplier_invoice_handoff_insert
  BEFORE INSERT ON public.supplier_invoice_provider_handoffs
  FOR EACH ROW EXECUTE FUNCTION public.guard_supplier_invoice_handoff_insert();

CREATE OR REPLACE FUNCTION public.refuse_payment_for_handed_over_invoice()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM public.supplier_invoice_provider_handoffs h
     WHERE h.company_id = NEW.company_id
       AND h.supplier_invoice_id = NEW.supplier_invoice_id
       AND h.status IN ('sending', 'sent', 'ending')
  ) THEN
    RAISE EXCEPTION 'supplier invoice % is handed over to a payment provider', NEW.supplier_invoice_id
      USING ERRCODE = 'check_violation',
            HINT = 'Take the invoice back from the payment provider before paying it another way.';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.refuse_payment_for_handed_over_invoice() FROM PUBLIC, anon, authenticated, service_role;

CREATE TRIGGER refuse_payment_order_for_handed_over_invoice
  BEFORE INSERT ON public.payment_orders
  FOR EACH ROW
  WHEN (NEW.supplier_invoice_id IS NOT NULL)
  EXECUTE FUNCTION public.refuse_payment_for_handed_over_invoice();

CREATE TRIGGER refuse_batch_item_for_handed_over_invoice
  BEFORE INSERT ON public.supplier_payment_batch_items
  FOR EACH ROW EXECUTE FUNCTION public.refuse_payment_for_handed_over_invoice();

CREATE OR REPLACE FUNCTION public.guard_handed_over_invoice_auto_debit()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_handoff_id uuid;
BEGIN
  SELECT h.id INTO v_handoff_id
    FROM public.supplier_invoice_provider_handoffs h
   WHERE h.company_id = NEW.company_id
     AND h.supplier_invoice_id = NEW.id
     AND h.status IN ('sending', 'sent', 'ending');
  IF v_handoff_id IS NOT NULL THEN
    -- The message and shape of guard_supplier_invoice_auto_debit, whose refusal the application reads.
    RAISE EXCEPTION 'SI_AUTO_DEBIT_PAYMENT_UNDER_WAY'
      USING ERRCODE = 'check_violation',
            DETAIL = jsonb_build_object('reason', 'payment_provider', 'handoff_id', v_handoff_id,
                                        'supplier_invoice_id', NEW.id)::text,
            HINT = 'A payment provider holds the invoice: take it back before marking the invoice as debited by the supplier.';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.guard_handed_over_invoice_auto_debit() FROM PUBLIC, anon, authenticated, service_role;

CREATE TRIGGER guard_handed_over_invoice_auto_debit
  BEFORE UPDATE OF auto_debit ON public.supplier_invoices
  FOR EACH ROW
  WHEN (NEW.auto_debit AND NOT OLD.auto_debit)
  EXECUTE FUNCTION public.guard_handed_over_invoice_auto_debit();

-- 4. A settled or changed invoice ends its hand-over ------------------------------------------

CREATE OR REPLACE FUNCTION public.end_handoff_when_invoice_changes()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_connection_id uuid;
BEGIN
  IF NEW.status IN ('paid', 'credited', 'reversed') THEN
    -- Nothing left to pay: closed at the provider, a take-back under way included.
    UPDATE public.supplier_invoice_provider_handoffs h
       SET status = 'ending', end_reason = 'settled'
     WHERE h.company_id = NEW.company_id
       AND h.supplier_invoice_id = NEW.id
       AND h.status IN ('sending', 'sent', 'ending')
    RETURNING h.connection_id INTO v_connection_id;
  ELSIF NEW.status = 'disputed' OR NEW.remaining_amount IS DISTINCT FROM OLD.remaining_amount THEN
    -- The provider holds an amount that is no longer what is owed: taken back.
    -- A provider that has begun the payment refuses, and the hand-over stands.
    UPDATE public.supplier_invoice_provider_handoffs h
       SET status = 'ending', end_reason = 'withdrawn', refusal = NULL
     WHERE h.company_id = NEW.company_id
       AND h.supplier_invoice_id = NEW.id
       AND h.status IN ('sending', 'sent')
    RETURNING h.connection_id INTO v_connection_id;
  END IF;
  IF v_connection_id IS NOT NULL THEN
    UPDATE public.payment_feed_connections c
       SET next_run_at = now()
     WHERE c.id = v_connection_id AND c.status = 'active';
  END IF;
  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.end_handoff_when_invoice_changes() FROM PUBLIC, anon, authenticated, service_role;

CREATE TRIGGER end_handoff_when_invoice_changes
  AFTER UPDATE OF status, remaining_amount ON public.supplier_invoices
  FOR EACH ROW
  WHEN (OLD.status IS DISTINCT FROM NEW.status OR OLD.remaining_amount IS DISTINCT FROM NEW.remaining_amount)
  EXECUTE FUNCTION public.end_handoff_when_invoice_changes();

NOTIFY pgrst, 'reload schema';
