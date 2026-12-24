-- A number comes from the series of what the document is.
--
-- generate_invoice_number picked the series from p_document_type, which is
-- what the caller read some time earlier, and never looked at the row. A
-- draft saved as a proforma in between got the next number of the invoice
-- series and kept it, the counter had moved on, and the next invoice took the
-- number after: a hole in the invoice series that no invoice explains (ML
-- 17 kap 24 § p. 2: "ett löpnummer baserat på en eller flera serier, som unikt
-- identifierar fakturan"). A proforma made into an invoice took a PF- number
-- the same way.
--
-- 1. The kind the caller read is compared with the row's, under the lock the
--    number is written under. When they differ nothing is used up: PT409
--    INVOICE_CHANGED_DURING_ISSUE, what every issue door answers for a draft
--    that was changed while it was being issued. The function is restated in
--    full from 20261204001700; only the comparison is new.
-- 2. The other order: an edit that read the draft before it was numbered could
--    write another kind afterwards. A numbered row now keeps its kind: PT409
--    INVOICE_UPDATE_DOCUMENT_TYPE_LOCKED, what the editor already answers when
--    it reads the number.
--
-- No row is changed.
--
-- pg-test: tests/pg/invoice-number-series.pg.test.ts

-- ---------------------------------------------------------------------------
-- 1. Issuing
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.generate_invoice_number(
  p_company_id uuid,
  p_invoice_id uuid,
  p_document_type text DEFAULT 'invoice'
)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_existing text;
  v_document_type text;
  v_proforma boolean := COALESCE(p_document_type = 'proforma', false);
  v_prefix text;
  v_counter integer;
  v_next bigint;
  v_highest bigint;
  v_width integer;
  v_final text;
  v_trusted boolean;
BEGIN
  -- Fail-closed authorization gate, unchanged from 20260901100000: without a
  -- membership row only service_role or a direct non-PostgREST connection
  -- with no auth.uid() is trusted.
  v_trusted := auth.uid() IS NULL
    AND (
      COALESCE(auth.role(), '') = 'service_role'
      OR (auth.role() IS NULL AND session_user <> 'authenticator')
    );

  IF NOT v_trusted AND NOT EXISTS (
    SELECT 1 FROM public.company_members
    WHERE user_id = auth.uid() AND company_id = p_company_id
  ) THEN
    RAISE EXCEPTION 'unauthorized: caller is not a member of company %', p_company_id
      USING ERRCODE = '42501';
  END IF;

  SELECT invoice_number, document_type INTO v_existing, v_document_type
  FROM public.invoices
  WHERE id = p_invoice_id AND company_id = p_company_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Invoice % not found in company %', p_invoice_id, p_company_id;
  END IF;

  -- The caller read another kind of document than the row is now: the number
  -- would come from the wrong series. Nothing is written, so nothing is used
  -- up.
  IF v_document_type <> COALESCE(p_document_type, 'invoice') THEN
    RAISE EXCEPTION 'INVOICE_CHANGED_DURING_ISSUE'
      USING ERRCODE = 'PT409';
  END IF;

  IF v_existing IS NOT NULL THEN
    RETURN v_existing;
  END IF;

  -- The settings row is the company's numbering lock: one issuer at a time.
  SELECT
    CASE WHEN v_proforma THEN 'PF-' ELSE COALESCE(cs.invoice_prefix, '') END,
    CASE WHEN v_proforma THEN cs.next_proforma_number ELSE cs.next_invoice_number END
  INTO v_prefix, v_counter
  FROM public.company_settings cs
  WHERE cs.company_id = p_company_id
  FOR UPDATE;

  IF v_counter IS NULL THEN
    RAISE EXCEPTION 'Company settings not found for company %', p_company_id;
  END IF;

  SELECT pos.next_value, pos.highest_value, pos.width INTO v_next, v_highest, v_width
  FROM public.invoice_number_series_position(p_company_id, v_prefix, v_counter, v_proforma) pos;

  -- A higher number already exists: the next one would land inside or under
  -- the series. Nothing is written, so nothing is used up.
  IF v_highest IS NOT NULL AND v_highest > v_next THEN
    RAISE EXCEPTION 'INVOICE_NUMBER_SERIES_BEHIND'
      USING ERRCODE = 'PT409',
            DETAIL = pg_catalog.json_build_object(
              'prefix', v_prefix,
              'next_invoice_number', v_counter,
              'highest_number', v_highest,
              'first_allowed', v_highest + 1,
              'width', v_width
            )::text;
  END IF;

  IF v_next >= 2147483647 THEN
    RAISE EXCEPTION 'Invoice number series of company % is exhausted', p_company_id;
  END IF;

  v_final := v_prefix || LPAD(v_next::text, GREATEST(v_width, length(v_next::text)), '0');

  IF v_proforma THEN
    UPDATE public.company_settings
    SET next_proforma_number = v_next + 1, updated_at = now()
    WHERE company_id = p_company_id;
  ELSE
    UPDATE public.company_settings
    SET next_invoice_number = v_next + 1, updated_at = now()
    WHERE company_id = p_company_id;
  END IF;

  UPDATE public.invoices
  SET invoice_number = v_final
  WHERE id = p_invoice_id AND company_id = p_company_id;

  RETURN v_final;
END;
$function$;

COMMENT ON FUNCTION public.generate_invoice_number(uuid, uuid, text) IS
  'Allocates and persists the next number of the company''s own series (PF- series for proformas): the first value from the counter on that no invoice uses, padded to the width of the series'' highest number (three digits for an empty series). p_document_type is the kind of document the caller read; refuses with PT409 INVOICE_CHANGED_DURING_ISSUE when the row is another kind by now, and with PT409 INVOICE_NUMBER_SERIES_BEHIND when the series already has a higher number, using up nothing either way. Requires the caller to be a member of the company; only a service_role or direct database connection with no auth.uid() is trusted without one. Raises 42501 otherwise. Not callable by anon.';

REVOKE EXECUTE ON FUNCTION public.generate_invoice_number(uuid, uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.generate_invoice_number(uuid, uuid, text)
  TO authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 2. A numbered document keeps its kind
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.refuse_numbered_invoice_type_change()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $function$
BEGIN
  RAISE EXCEPTION 'INVOICE_UPDATE_DOCUMENT_TYPE_LOCKED'
    USING ERRCODE = 'PT409';
END;
$function$;

COMMENT ON FUNCTION public.refuse_numbered_invoice_type_change() IS
  'Trigger function of trg_invoices_numbered_keeps_type: a number belongs to the series of the kind of document it was taken for, so a numbered row keeps its document_type (PT409 INVOICE_UPDATE_DOCUMENT_TYPE_LOCKED).';

REVOKE ALL ON FUNCTION public.refuse_numbered_invoice_type_change() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_invoices_numbered_keeps_type ON public.invoices;
CREATE TRIGGER trg_invoices_numbered_keeps_type
  BEFORE UPDATE OF document_type ON public.invoices
  FOR EACH ROW
  WHEN (OLD.invoice_number IS NOT NULL AND NEW.document_type IS DISTINCT FROM OLD.document_type)
  EXECUTE FUNCTION public.refuse_numbered_invoice_type_change();

NOTIFY pgrst, 'reload schema';
