-- A partial credit of an invoice with öresavrundning
-- (lib/invoices/partial-credit.ts, creditedOreRounding).
--
-- An invoice of 999,75 asks for 1 000: its issue verifikat puts 1 000 on 1510
-- and the 0,25 on 3740. A credit of some of its rows takes exactly those rows
-- back, so 1510 keeps the öre until whatever settles the rest takes them: a
-- payment, or a credit note.
--
-- 1. invoices.credited_ore_rounding: on that credit note, the
--    öresavrundning it takes back and prints: what a payment before it left.
--    A nullable numeric without a default: catalogue only, no row is
--    rewritten. The index that lets only one credit note of an invoice hold
--    it is in 20261229060010.
--
-- 2. document_carried_sek (20261101120200) counts the invoice's credit notes.
--    It read an invoice's issue verifikat less its payments. With 299,93 of
--    the 1 000 credited it answered 1 000 where 1510 carries 700,07, a gap no
--    settlement door takes for öre, so the payment of the rest cleared 699,82
--    and 0,25 stayed on 1510. The answer without a liability left now says
--    what the ledger holds (ledger_sek), which is how a credit note is read.
--    Nothing else in the function changes.
--
-- pg-test: tests/pg/document-carried-sek.pg.test.ts

SELECT set_config('lock_timeout', '3s', true);

ALTER TABLE public.invoices
  ADD COLUMN IF NOT EXISTS credited_ore_rounding numeric;

COMMENT ON COLUMN public.invoices.credited_ore_rounding IS
  'On the partial credit note that settles the rest of its invoice: the öresavrundning it takes back, signed as its total (-0.25 for 999.75 invoiced as 1 000). NULL when it takes none back, and on every other document. At most one credit note of an invoice holds it (idx_invoices_credited_ore_rounding_once).';

CREATE OR REPLACE FUNCTION public.document_carried_sek(p_company_id uuid, p_side text, p_document_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SET search_path = public
AS $function$
DECLARE
  v_customer boolean := p_side = 'customer';
  v_registration uuid;
  v_paid numeric;
  v_remaining numeric;
  v_rate numeric;
  v_total numeric;
  v_live_registration uuid;
  v_live record;
  v_rows integer;
  v_rows_paid numeric;
  v_unlinked integer;
  v_payment_entries uuid[];
  v_payment_entry uuid;
  v_live_payments uuid[] := ARRAY[]::uuid[];
  v_shared boolean;
  v_carried numeric;
  v_expected numeric;
  v_credit_notes uuid[];
  v_credit_note uuid;
  v_credited numeric;
  v_credit jsonb;
BEGIN
  IF v_customer THEN
    SELECT i.journal_entry_id, COALESCE(i.paid_amount, 0), COALESCE(i.remaining_amount, i.total), i.exchange_rate, i.total
      INTO v_registration, v_paid, v_remaining, v_rate, v_total
    FROM public.invoices i
    WHERE i.id = p_document_id AND i.company_id = p_company_id;
  ELSE
    SELECT si.registration_journal_entry_id, si.paid_amount, COALESCE(si.remaining_amount, si.total), si.exchange_rate
      INTO v_registration, v_paid, v_remaining, v_rate
    FROM public.supplier_invoices si
    WHERE si.id = p_document_id AND si.company_id = p_company_id;
  END IF;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'document_not_found');
  END IF;
  IF v_registration IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'no_registration_voucher');
  END IF;

  SELECT * INTO v_live FROM public.live_journal_entry(p_company_id, v_registration);
  IF v_live.exhausted THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'ledger_history_too_long');
  END IF;
  IF v_live.entry_id IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'registration_voucher_not_live');
  END IF;
  v_live_registration := v_live.entry_id;

  -- A registration shared with another document has no line-level link to each.
  IF v_customer THEN
    v_shared := EXISTS (
      SELECT 1 FROM public.invoices i
      WHERE i.company_id = p_company_id AND i.journal_entry_id = v_registration AND i.id <> p_document_id
    );
  ELSE
    v_shared := EXISTS (
      SELECT 1 FROM public.supplier_invoices si
      WHERE si.company_id = p_company_id AND si.registration_journal_entry_id = v_registration AND si.id <> p_document_id
    );
  END IF;
  IF v_shared THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'registration_voucher_shared');
  END IF;

  IF v_customer THEN
    SELECT count(*), COALESCE(sum(p.amount), 0), count(*) FILTER (WHERE p.journal_entry_id IS NULL),
           COALESCE(array_agg(DISTINCT p.journal_entry_id) FILTER (WHERE p.journal_entry_id IS NOT NULL), ARRAY[]::uuid[])
      INTO v_rows, v_rows_paid, v_unlinked, v_payment_entries
    FROM public.invoice_payments p
    WHERE p.company_id = p_company_id AND p.invoice_id = p_document_id;
  ELSE
    SELECT count(*), COALESCE(sum(p.amount), 0), count(*) FILTER (WHERE p.journal_entry_id IS NULL),
           COALESCE(array_agg(DISTINCT p.journal_entry_id) FILTER (WHERE p.journal_entry_id IS NOT NULL), ARRAY[]::uuid[])
      INTO v_rows, v_rows_paid, v_unlinked, v_payment_entries
    FROM public.supplier_invoice_payments p
    WHERE p.company_id = p_company_id AND p.supplier_invoice_id = p_document_id;
  END IF;
  -- Past any real invoice: a handful of part payments, a storno or two.
  IF v_rows > 50 THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'ledger_history_too_long');
  END IF;
  IF v_unlinked > 0
     OR ABS(ROUND(v_rows_paid, 2) - ROUND(v_paid, 2)) > 0.005
     OR v_registration = ANY (v_payment_entries)
     OR v_live_registration = ANY (v_payment_entries) THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'payment_history_mismatch');
  END IF;

  FOREACH v_payment_entry IN ARRAY v_payment_entries LOOP
    SELECT * INTO v_live FROM public.live_journal_entry(p_company_id, v_payment_entry);
    IF v_live.exhausted THEN
      RETURN jsonb_build_object('ok', false, 'reason', 'ledger_history_too_long');
    END IF;
    IF v_live.entry_id IS NULL THEN
      RETURN jsonb_build_object('ok', false, 'reason', 'payment_voucher_not_posted');
    END IF;
    IF v_live.entry_id = v_live_registration THEN
      RETURN jsonb_build_object('ok', false, 'reason', 'payment_history_mismatch');
    END IF;
    v_live_payments := array_append(v_live_payments, v_live.entry_id);
  END LOOP;

  -- A batch voucher settles several documents with no line-level link to each.
  IF v_customer THEN
    v_shared := EXISTS (
      SELECT 1 FROM public.invoice_payments p
      WHERE p.company_id = p_company_id AND p.journal_entry_id = ANY (v_payment_entries) AND p.invoice_id <> p_document_id
    );
  ELSE
    v_shared := EXISTS (
      SELECT 1 FROM public.supplier_invoice_payments p
      WHERE p.company_id = p_company_id AND p.journal_entry_id = ANY (v_payment_entries) AND p.supplier_invoice_id <> p_document_id
    );
  END IF;
  IF v_shared THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'payment_voucher_shared');
  END IF;

  -- Only vouchers verified in this company above reach the line read. 1513 is
  -- Skatteverket's share of a ROT/RUT invoice, never the customer's to pay.
  SELECT ROUND(COALESCE(SUM(
           CASE WHEN v_customer THEN l.debit_amount - l.credit_amount ELSE l.credit_amount - l.debit_amount END
         ), 0), 2)
    INTO v_carried
  FROM public.journal_entry_lines l
  WHERE l.journal_entry_id = ANY (array_prepend(v_live_registration, v_live_payments))
    AND CASE WHEN v_customer
             THEN l.account_number LIKE '151%' AND l.account_number <> '1513'
             ELSE l.account_number LIKE '244%' END;

  -- A partial credit books its own verifikat on 151x and lowers what the
  -- invoice has open (invoiceOpenAmount, lib/bookkeeping/invoice-open-amount.ts).
  -- When remaining_amount counts the issued credit notes, the invoice carries
  -- what they left: each one's own figure, read by the same rules, is taken
  -- off. When it does not (a credit whose last step has not run, a ROT/RUT
  -- invoice, an imported pair), the invoice reads without them, as before.
  IF v_customer THEN
    SELECT array_agg(c.id ORDER BY c.id), sum(COALESCE(c.paid_amount, 0) - c.total)
      INTO v_credit_notes, v_credited
    FROM public.invoices c
    WHERE c.company_id = p_company_id
      AND c.credited_invoice_id = p_document_id
      AND c.status IN ('sent', 'overdue', 'partially_paid')
      AND c.creation_complete IS NOT FALSE;
    IF v_credit_notes IS NOT NULL
       AND ABS(GREATEST(0, ROUND(v_total - v_paid - v_credited, 2)) - ROUND(v_remaining, 2)) <= 0.005 THEN
      FOREACH v_credit_note IN ARRAY v_credit_notes LOOP
        v_credit := public.document_carried_sek(p_company_id, p_side, v_credit_note);
        -- A credit note carries a credit, or nothing once it is paid back.
        IF v_credit ->> 'reason' IS DISTINCT FROM 'no_liability_left' THEN
          RETURN jsonb_build_object('ok', false, 'reason', COALESCE(v_credit ->> 'reason', 'payment_history_mismatch'));
        END IF;
        v_carried := v_carried + (v_credit ->> 'ledger_sek')::numeric;
      END LOOP;
    END IF;
  END IF;
  IF v_carried <= 0 THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'no_liability_left', 'ledger_sek', v_carried);
  END IF;

  -- The ledger is exact, but only for the debt the document describes: a gap to
  -- its own rate beyond the limit is a rättelse of the debt, not a rate movement.
  IF COALESCE(v_rate, 0) > 0 THEN
    v_expected := ROUND(v_remaining * v_rate, 2);
    IF public.fx_deviation_too_large(v_carried, v_expected) THEN
      RETURN jsonb_build_object('ok', false, 'reason', 'ledger_rate_mismatch',
        'expected_sek', v_expected, 'ledger_sek', v_carried);
    END IF;
  END IF;

  RETURN jsonb_build_object('ok', true, 'sek', v_carried);
END;
$function$;

REVOKE ALL ON FUNCTION public.document_carried_sek(uuid, text, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.document_carried_sek(uuid, text, uuid) TO authenticated, service_role;

COMMENT ON FUNCTION public.document_carried_sek(uuid, text, uuid) IS
  'The SEK a customer or supplier invoice still carries on 151x or 244x, read off its linked vouchers and, for a customer invoice credited in part, those of its credit notes: {ok: true, sek}, or {ok: false, reason} when the links contradict each other or stray from the document''s own rate past the limit. The one definition carriedSek (lib/bookkeeping/ledger-carried-sek.ts) and document_clearing_sek read.';

NOTIFY pgrst, 'reload schema';
