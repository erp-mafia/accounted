-- pg-test: tests/pg/link-supplier-invoice-registration-voucher.pg.test.ts
-- "Koppla till verifikat" on a supplier invoice, in one transaction.
--
-- An invoice registered without a verifikat, whose purchase an SIE file already
-- brought into the books, is linked to that verifikat in place of Bokför and
-- takes the verifikat's rows, net, moms and dimensions (a kreditfaktura
-- reverses the rows). The rows are replaced as a set, so the link, the header
-- and the rows are written together or not at all: an invoice linked with its
-- old rows would credit accounts its verifikat never booked.
--
-- src/lib/supplier-invoices/link-booked.ts judges the verifikat and passes what
-- it read off it. What can have changed since is asked again here, with the
-- verifikat's row locked: that it is still posted and no posted storno reverses
-- it (one moved out of a locked year leaves its original posted), with the
-- lines that were read (a radrättelse strikes lines and adds new ones) and the
-- dimensions they had (retag_line_dimensions changes them in place), that no
-- other supplier invoice has taken it (idx_supplier_invoices_registration_je is
-- not unique),
-- and that the invoice is still unbooked, in a status Bokför takes, and the row
-- that was read (updated_at): Byt leverantör moves it to another supplier at the
-- same total, and the verifikat was judged against the one before.
--
-- The lock is FOR UPDATE, which everything that changes the verifikat or takes
-- it meets: a storno, a radrättelse, the undo of an SIE import (it locks the
-- same row before it looks for invoices to release) and the foreign key of an
-- invoice inserted with the verifikat as its registration
-- (registerBookedSupplierInvoice, which looks once more after its insert).
--
-- SECURITY INVOKER: the row policies of supplier_invoices and
-- supplier_invoice_items decide who may write, as for Bokför, and the lock
-- needs the update policy of journal_entries. No journal table is written.
--
-- Returns NULL when linked, else the refusal's code (structured-errors.ts).

CREATE FUNCTION public.link_supplier_invoice_registration_voucher(
  p_company_id uuid,
  p_supplier_invoice_id uuid,
  p_journal_entry_id uuid,
  p_lines jsonb,
  p_updated_at timestamptz,
  p_statuses text[],
  p_subtotal numeric,
  p_vat_amount numeric,
  p_vat_treatment text,
  p_default_dimensions jsonb,
  p_rows jsonb
)
RETURNS text
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path TO ''
AS $$
BEGIN
  PERFORM 1 FROM public.journal_entries
    WHERE id = p_journal_entry_id AND company_id = p_company_id AND status = 'posted'
      FOR UPDATE;
  IF NOT FOUND OR EXISTS (
    SELECT 1 FROM public.journal_entries
     WHERE company_id = p_company_id AND reverses_id = p_journal_entry_id AND status = 'posted'
  ) THEN
    RETURN 'SI_REGISTER_VOUCHER_NOT_POSTED';
  END IF;

  -- p_lines: line id to dimensions. A retag that commits after this read is one
  -- made after the link, which leaves the invoice's rows as they are.
  IF (SELECT pg_catalog.jsonb_object_agg(l.id, l.dimensions) FROM public.journal_entry_lines l WHERE l.journal_entry_id = p_journal_entry_id)
     IS DISTINCT FROM p_lines THEN
    RETURN 'SI_BOOK_CONFLICT';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.supplier_invoices
     WHERE company_id = p_company_id AND registration_journal_entry_id = p_journal_entry_id
  ) THEN
    RETURN 'SI_REGISTER_VOUCHER_TAKEN';
  END IF;

  -- The verifikat's rows carry the buyer's own VAT on a reverse charge, so
  -- nothing assesses it again: reverse_charge is off, as registerBookedSupplierInvoice
  -- stores it.
  UPDATE public.supplier_invoices
     SET registration_journal_entry_id = p_journal_entry_id,
         subtotal = p_subtotal,
         subtotal_sek = p_subtotal,
         vat_amount = p_vat_amount,
         vat_amount_sek = p_vat_amount,
         vat_treatment = p_vat_treatment,
         reverse_charge = false,
         reverse_charge_kind = NULL,
         default_dimensions = p_default_dimensions
   WHERE id = p_supplier_invoice_id
     AND company_id = p_company_id
     AND updated_at = p_updated_at
     AND registration_journal_entry_id IS NULL
     AND status = ANY (p_statuses);
  IF NOT FOUND THEN
    RETURN 'SI_BOOK_CONFLICT';
  END IF;

  DELETE FROM public.supplier_invoice_items WHERE supplier_invoice_id = p_supplier_invoice_id;

  -- The moms is a row of its own on 264x: no row carries moms of its own.
  INSERT INTO public.supplier_invoice_items (
    supplier_invoice_id, sort_order, description, quantity, unit, unit_price, line_total,
    account_number, vat_rate, vat_amount, dimensions
  )
  SELECT p_supplier_invoice_id, r.ord - 1, r.item->>'description', 1, 'st',
         (r.item->>'amount')::numeric, (r.item->>'amount')::numeric,
         r.item->>'account_number', 0, 0, COALESCE(r.item->'dimensions', '{}'::jsonb)
    FROM pg_catalog.jsonb_array_elements(p_rows) WITH ORDINALITY AS r(item, ord);

  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.link_supplier_invoice_registration_voucher(uuid, uuid, uuid, jsonb, timestamptz, text[], numeric, numeric, text, jsonb, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.link_supplier_invoice_registration_voucher(uuid, uuid, uuid, jsonb, timestamptz, text[], numeric, numeric, text, jsonb, jsonb) TO authenticated, service_role;

COMMENT ON FUNCTION public.link_supplier_invoice_registration_voucher(uuid, uuid, uuid, jsonb, timestamptz, text[], numeric, numeric, text, jsonb, jsonb) IS
  'Links an unbooked supplier invoice to the posted verifikat that already booked it and replaces its rows, net, moms and dimensions with the verifikat''s, in one transaction. NULL when linked, else a refusal code: SI_REGISTER_VOUCHER_NOT_POSTED, SI_REGISTER_VOUCHER_TAKEN, SI_BOOK_CONFLICT. Writes no journal table. Called by src/lib/supplier-invoices/link-booked.ts, which judges the verifikat.';
