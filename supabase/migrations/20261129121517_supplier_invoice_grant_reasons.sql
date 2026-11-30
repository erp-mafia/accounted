-- A company rule (grant) holds two more kinds of staged supplier invoice for
-- a person, and says the right reason for each.
--
-- supplier_invoice_operation_unfit(params, preview) is restated from its
-- latest definition (20261018100100) and keeps every reason it had. What is
-- new is read off the staged preview before the catch-all for an advisory:
--
--   payment_reference_reused  the invoice's payment reference (OCR) is on
--                             one other live invoice of the supplier, or on
--                             one with the same date and amount: it may be
--                             the same invoice again (preview field
--                             payment_reference_reused, staged by
--                             gnubok_create_supplier_invoice_from_inbox from
--                             lib/supplier-invoices/duplicate-lookup.ts)
--   filed_vat_period          the registration changes the underlag for a
--                             momsdeklaration already filed (preview field
--                             filed_vat_periods, lib/pending-operations/
--                             filed-vat-note.ts)
--
-- Both used to answer payment_details, through the compliance_warning their
-- notes are folded into, so the rule held them and named bank details the
-- supplier card lacks. payment_details is now answered first for the fields
-- that are bank details (invoice_account, supplier_payment_details_fill),
-- and still for any other advisory in compliance_warning after the two new
-- reasons, so nothing a rule held before goes through now.
--
-- pg-test: tests/pg/company-grants-supplier-invoices.pg.test.ts

SELECT set_config('lock_timeout', '5s', true);

CREATE OR REPLACE FUNCTION public.supplier_invoice_operation_unfit(p_params jsonb, p_preview jsonb)
RETURNS text
LANGUAGE plpgsql
IMMUTABLE
SET search_path = public
AS $$
DECLARE
  v_items jsonb;
  v_item jsonb;
  -- What gnubok_create_supplier_invoice_from_inbox stages today.
  known_params constant text[] := ARRAY[
    'inbox_item_id', 'supplier_id', 'document_id', 'supplier_invoice_number', 'invoice_date', 'due_date', 'currency',
    'exchange_rate', 'vat_treatment', 'payment_reference', 'subtotal', 'vat_amount', 'total', 'notes', 'items',
    'default_dimensions', 'mode'
  ];
  known_item_fields constant text[] := ARRAY[
    'line_number', 'description', 'quantity', 'unit', 'unit_price', 'line_total', 'account_number', 'vat_rate',
    'vat_amount', 'apply_slp', 'dimensions'
  ];
BEGIN
  IF p_params IS NULL OR jsonb_typeof(p_params) IS DISTINCT FROM 'object' THEN
    RETURN 'pattern_unreadable';
  END IF;
  IF p_params->>'mode' = 'register_booked' THEN
    RETURN 'register_booked';
  END IF;
  IF EXISTS (SELECT 1 FROM jsonb_object_keys(p_params) AS k WHERE NOT (k = ANY (known_params))) THEN
    RETURN 'unsupported_params';
  END IF;
  v_items := CASE WHEN jsonb_typeof(p_params->'items') = 'array' THEN p_params->'items' ELSE '[]'::jsonb END;
  FOR v_item IN SELECT * FROM jsonb_array_elements(v_items) LOOP
    IF jsonb_typeof(v_item) IS DISTINCT FROM 'object' THEN
      RETURN 'pattern_unreadable';
    END IF;
    IF EXISTS (SELECT 1 FROM jsonb_object_keys(v_item) AS k WHERE NOT (k = ANY (known_item_fields))) THEN
      RETURN 'unsupported_params';
    END IF;
  END LOOP;

  IF coalesce(p_params->>'currency', 'SEK') <> 'SEK'
     OR coalesce(jsonb_typeof(p_params->'exchange_rate'), 'null') <> 'null' THEN
    RETURN 'foreign_currency';
  END IF;
  IF (coalesce(jsonb_typeof(p_params->'default_dimensions'), 'null') <> 'null' AND p_params->'default_dimensions' <> '{}'::jsonb)
     OR EXISTS (SELECT 1 FROM jsonb_array_elements(v_items) AS i
                 WHERE coalesce(jsonb_typeof(i->'dimensions'), 'null') <> 'null' AND i->'dimensions' <> '{}'::jsonb) THEN
    RETURN 'dimensions';
  END IF;
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(v_items) AS i WHERE i->'apply_slp' = 'true'::jsonb) THEN
    RETURN 'special_payroll_tax';
  END IF;
  IF (jsonb_typeof(p_params->'total') = 'number' AND (p_params->>'total')::numeric <= 0)
     OR (jsonb_typeof(p_params->'subtotal') = 'number' AND (p_params->>'subtotal')::numeric < 0) THEN
    RETURN 'credit_note';
  END IF;
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(v_items) AS i
              WHERE jsonb_typeof(i->'line_total') = 'number' AND (i->>'line_total')::numeric < 0) THEN
    RETURN 'negative_line';
  END IF;
  IF coalesce(p_preview ?| ARRAY['invoice_account', 'supplier_payment_details_fill'], false) THEN
    RETURN 'payment_details';
  END IF;
  IF coalesce(p_preview ? 'payment_reference_reused', false) THEN
    RETURN 'payment_reference_reused';
  END IF;
  IF coalesce(p_preview ? 'filed_vat_periods', false) THEN
    RETURN 'filed_vat_period';
  END IF;
  IF coalesce(p_preview ? 'compliance_warning', false) THEN
    RETURN 'payment_details';
  END IF;
  IF coalesce(p_preview ?| ARRAY['warning', 'payable_recomputed', 'line_amounts_interpreted_as', 'foreign_vat_in_cost', 'exchange_rate_hint'], false) THEN
    RETURN 'preview_warning';
  END IF;
  IF coalesce(p_params->>'document_id', '') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    RETURN 'underlag_missing';
  END IF;
  RETURN NULL;
END;
$$;
