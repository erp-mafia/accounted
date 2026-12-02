-- A company rule for bank lines (a categorize_transaction grant) holds a row
-- whose booking changes the underlag for a momsdeklaration already filed,
-- for a person, as a supplier-invoice rule does since 20261129121517.
--
-- claim_company_grant is restated from its latest definition
-- (20261018100200) with one check added to the bank-line branch, after the
-- other refusals read off the staged row: a staged preview that carries the
-- filed-momsperiod note's periods (filed_vat_periods) answers
-- filed_vat_period, and the operation stays pending with no use claimed.
-- Every other branch, refusal and its order is unchanged; the signature,
-- SECURITY DEFINER, search_path and the grants are restated as they were.
--
-- Before this is applied, such a row books under the rule as it always did,
-- and the agent is told in the answer (the staging's WARNING).
--
-- pg-test: tests/pg/company-grants.pg.test.ts

SELECT set_config('lock_timeout', '5s', true);

CREATE OR REPLACE FUNCTION public.claim_company_grant(p_pending_operation_id uuid, p_api_key_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_op public.pending_operations;
  v_key public.api_keys;
  v_tx public.transactions;
  v_grant public.company_grants;
  v_supplier public.suppliers;
  v_inbox public.invoice_inbox_items;
  v_settings public.company_settings;
  v_company uuid;
  v_counterparty text;
  v_pattern jsonb;
  v_amount numeric;
  v_month_used numeric;
  v_use_id uuid;
  v_tx_id uuid;
  v_supplier_id uuid;
  v_inbox_id uuid;
  v_date date;
  v_reason text;
BEGIN
  -- Cheapest first: a company without an active grant pays one index probe.
  SELECT company_id INTO v_company FROM public.pending_operations WHERE id = p_pending_operation_id;
  IF v_company IS NULL THEN
    RETURN jsonb_build_object('matched', false, 'reason', 'operation_not_found');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.company_grants WHERE company_id = v_company AND revoked_at IS NULL) THEN
    RETURN jsonb_build_object('matched', false, 'reason', 'no_grant');
  END IF;

  SELECT * INTO v_op FROM public.pending_operations WHERE id = p_pending_operation_id FOR UPDATE;
  IF v_op.status IS DISTINCT FROM 'pending' THEN
    RETURN jsonb_build_object('matched', false, 'reason', 'operation_not_pending');
  END IF;
  IF v_op.operation_type IS NULL OR v_op.operation_type NOT IN ('categorize_transaction', 'create_supplier_invoice_from_inbox') THEN
    RETURN jsonb_build_object('matched', false, 'reason', 'operation_type_not_granted');
  END IF;
  IF v_op.batch_id IS NOT NULL THEN
    RETURN jsonb_build_object('matched', false, 'reason', 'batch_staged');
  END IF;
  IF v_op.actor_type IS NULL OR v_op.actor_type NOT IN ('api_key', 'mcp_oauth', 'service_account') THEN
    RETURN jsonb_build_object('matched', false, 'reason', 'not_a_key_credential');
  END IF;
  IF p_api_key_id IS NULL OR v_op.actor_id IS DISTINCT FROM p_api_key_id THEN
    RETURN jsonb_build_object('matched', false, 'reason', 'credential_mismatch');
  END IF;

  -- The kill switch turns every grant off before any grant is read.
  IF EXISTS (SELECT 1 FROM public.company_grant_settings s WHERE s.company_id = v_op.company_id AND s.paused) THEN
    RETURN jsonb_build_object('matched', false, 'reason', 'paused');
  END IF;

  -- The credential, as the database knows it now.
  SELECT * INTO v_key FROM public.api_keys WHERE id = p_api_key_id;
  IF v_key.id IS NULL OR v_key.revoked_at IS NOT NULL THEN
    RETURN jsonb_build_object('matched', false, 'reason', 'credential_revoked');
  END IF;
  IF v_key.user_id IS DISTINCT FROM v_op.user_id THEN
    RETURN jsonb_build_object('matched', false, 'reason', 'credential_mismatch');
  END IF;
  IF v_key.mode IS DISTINCT FROM 'live' THEN
    RETURN jsonb_build_object('matched', false, 'reason', 'credential_not_live');
  END IF;
  IF v_key.service_account_id IS NOT NULL THEN
    IF NOT EXISTS (SELECT 1 FROM public.service_accounts sa
                    WHERE sa.id = v_key.service_account_id AND sa.company_id = v_op.company_id AND sa.revoked_at IS NULL)
       OR NOT public.service_account_is_active(v_key.service_account_id) THEN
      RETURN jsonb_build_object('matched', false, 'reason', 'credential_revoked');
    END IF;
  ELSIF NOT EXISTS (SELECT 1 FROM public.company_members cm
                     WHERE cm.company_id = v_op.company_id AND cm.user_id = v_key.user_id
                       AND cm.role IN ('owner', 'admin', 'member')) THEN
    RETURN jsonb_build_object('matched', false, 'reason', 'credential_not_member');
  END IF;

  IF v_op.operation_type = 'categorize_transaction' THEN
    -- What the agent asked for beyond the plain booking: never unattended.
    IF v_op.params->'allow_duplicate' = 'true'::jsonb THEN
      RETURN jsonb_build_object('matched', false, 'reason', 'allow_duplicate');
    END IF;
    IF coalesce(jsonb_typeof(v_op.params->'vat_amount'), 'null') <> 'null' THEN
      RETURN jsonb_build_object('matched', false, 'reason', 'vat_amount_override');
    END IF;
    IF coalesce(jsonb_typeof(v_op.params->'dimensions'), 'null') <> 'null'
       AND v_op.params->'dimensions' <> '{}'::jsonb THEN
      RETURN jsonb_build_object('matched', false, 'reason', 'dimensions');
    END IF;
    -- A booking that changes the underlag for a momsdeklaration already
    -- filed waits for a person: the staged note names the periods
    -- (preview_data.filed_vat_periods, lib/pending-operations/filed-vat-note.ts).
    IF coalesce(v_op.preview_data ? 'filed_vat_periods', false) THEN
      RETURN jsonb_build_object('matched', false, 'reason', 'filed_vat_period');
    END IF;

    IF coalesce(v_op.params->>'transaction_id', '') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
      RETURN jsonb_build_object('matched', false, 'reason', 'transaction_not_found');
    END IF;
    v_tx_id := (v_op.params->>'transaction_id')::uuid;
    SELECT * INTO v_tx FROM public.transactions WHERE id = v_tx_id AND company_id = v_op.company_id;
    IF v_tx.id IS NULL THEN
      RETURN jsonb_build_object('matched', false, 'reason', 'transaction_not_found');
    END IF;
    IF v_tx.journal_entry_id IS NOT NULL OR v_tx.is_business IS NOT NULL OR coalesce(v_tx.is_ignored, false) THEN
      RETURN jsonb_build_object('matched', false, 'reason', 'transaction_already_booked');
    END IF;
    IF EXISTS (SELECT 1 FROM public.company_grant_uses u
                WHERE u.transaction_id = v_tx.id
                  AND (u.status = 'committed' OR (u.status = 'claimed' AND u.claimed_at > now() - interval '1 hour'))) THEN
      RETURN jsonb_build_object('matched', false, 'reason', 'transaction_already_claimed');
    END IF;

    v_counterparty := public.grant_counterparty_key(v_tx.merchant_name, v_tx.original_description, v_tx.description);
    IF v_counterparty = '' THEN
      RETURN jsonb_build_object('matched', false, 'reason', 'unknown_counterparty');
    END IF;

    v_pattern := public.categorize_operation_pattern(v_op.params, v_op.preview_data, v_tx.amount);
    IF v_pattern IS NULL OR (v_op.preview_data->>'date') IS DISTINCT FROM v_tx.date::text THEN
      RETURN jsonb_build_object('matched', false, 'reason', 'pattern_unreadable');
    END IF;
    v_amount := (v_pattern->>'amount_sek')::numeric;
    v_date := v_tx.date;

    IF NOT public.grant_period_open(v_op.company_id, v_tx.date) THEN
      RETURN jsonb_build_object('matched', false, 'reason', 'period_locked');
    END IF;

    SELECT * INTO v_grant
      FROM public.company_grants
     WHERE company_id = v_op.company_id AND operation_type = 'categorize_transaction'
       AND counterparty_key = v_counterparty AND revoked_at IS NULL AND valid_from <= now()
     FOR UPDATE;
    IF v_grant.id IS NULL THEN
      RETURN jsonb_build_object('matched', false, 'reason', 'no_grant_for_counterparty');
    END IF;

    -- Exact match, field by field. Nothing is inferred, nothing is fuzzy.
    IF v_grant.direction IS DISTINCT FROM v_pattern->>'direction'
       OR v_grant.category IS DISTINCT FROM v_pattern->>'category'
       OR v_grant.vat_treatment IS DISTINCT FROM v_pattern->>'vat_treatment'
       OR v_grant.reverse_charge_kind IS DISTINCT FROM v_pattern->>'reverse_charge_kind'
       OR v_grant.account_number IS DISTINCT FROM v_pattern->>'account_number'
       OR to_jsonb(v_grant.line_accounts) IS DISTINCT FROM v_pattern->'line_accounts' THEN
      RETURN jsonb_build_object('matched', false, 'reason', 'pattern_mismatch', 'grant_id', v_grant.id);
    END IF;
  ELSE
    -- A supplier invoice from the inbox. The rule for the supplier the
    -- operation names comes first: without one nothing below concerns a grant.
    IF coalesce(v_op.params->>'supplier_id', '') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
      RETURN jsonb_build_object('matched', false, 'reason', 'unknown_supplier');
    END IF;
    v_supplier_id := (v_op.params->>'supplier_id')::uuid;
    SELECT * INTO v_grant
      FROM public.company_grants
     WHERE company_id = v_op.company_id AND operation_type = 'create_supplier_invoice_from_inbox'
       AND counterparty_key = 'supplier:' || v_supplier_id::text AND revoked_at IS NULL AND valid_from <= now()
     FOR UPDATE;
    IF v_grant.id IS NULL THEN
      RETURN jsonb_build_object('matched', false, 'reason', 'no_grant_for_counterparty');
    END IF;
    SELECT * INTO v_supplier FROM public.suppliers WHERE id = v_supplier_id AND company_id = v_op.company_id;
    IF v_supplier.id IS NULL THEN
      RETURN jsonb_build_object('matched', false, 'reason', 'unknown_supplier', 'grant_id', v_grant.id);
    END IF;

    -- What the operation asks for beyond a plain registration: never unattended.
    v_reason := public.supplier_invoice_operation_unfit(v_op.params, v_op.preview_data);
    IF v_reason IS NOT NULL THEN
      RETURN jsonb_build_object('matched', false, 'reason', v_reason, 'grant_id', v_grant.id);
    END IF;

    IF coalesce(v_op.params->>'inbox_item_id', '') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
      RETURN jsonb_build_object('matched', false, 'reason', 'inbox_item_not_found', 'grant_id', v_grant.id);
    END IF;
    v_inbox_id := (v_op.params->>'inbox_item_id')::uuid;
    SELECT * INTO v_inbox FROM public.invoice_inbox_items WHERE id = v_inbox_id AND company_id = v_op.company_id;
    IF v_inbox.id IS NULL THEN
      RETURN jsonb_build_object('matched', false, 'reason', 'inbox_item_not_found', 'grant_id', v_grant.id);
    END IF;
    -- The item's own reading (resolveInboxKind, src/lib/documents/inbox-kind.ts):
    -- a credit note never becomes a payable of its own.
    IF v_inbox.extracted_data->>'documentKind' = 'credit_note'
       AND (v_inbox.kind_hint IS NULL OR v_inbox.kind_hint = 'supplier_invoice') THEN
      RETURN jsonb_build_object('matched', false, 'reason', 'credit_note', 'grant_id', v_grant.id);
    END IF;
    IF v_inbox.created_supplier_invoice_id IS NOT NULL THEN
      RETURN jsonb_build_object('matched', false, 'reason', 'inbox_item_already_booked', 'grant_id', v_grant.id);
    END IF;
    IF EXISTS (SELECT 1 FROM public.company_grant_uses u
                WHERE u.inbox_item_id = v_inbox.id
                  AND (u.status = 'committed' OR (u.status = 'claimed' AND u.claimed_at > now() - interval '1 hour'))) THEN
      RETURN jsonb_build_object('matched', false, 'reason', 'inbox_item_already_claimed', 'grant_id', v_grant.id);
    END IF;
    -- The underlag: the item's own document, in the archive.
    IF v_inbox.document_id IS NULL
       OR v_inbox.document_id::text IS DISTINCT FROM lower(v_op.params->>'document_id')
       OR NOT EXISTS (SELECT 1 FROM public.document_attachments d
                       WHERE d.id = v_inbox.document_id AND d.company_id = v_op.company_id) THEN
      RETURN jsonb_build_object('matched', false, 'reason', 'underlag_missing', 'grant_id', v_grant.id);
    END IF;
    IF EXISTS (SELECT 1 FROM public.supplier_invoices si
                WHERE si.company_id = v_op.company_id AND si.supplier_id = v_supplier.id
                  AND si.supplier_invoice_number = v_op.params->>'supplier_invoice_number'
                  AND si.status NOT IN ('credited', 'reversed')) THEN
      RETURN jsonb_build_object('matched', false, 'reason', 'duplicate_invoice_number', 'grant_id', v_grant.id);
    END IF;
    -- Booked when registered (booksInvoicesOnIssue): faktureringsmetoden
    -- without deferred booking, and the approver was shown the verifikat.
    SELECT * INTO v_settings FROM public.company_settings WHERE company_id = v_op.company_id;
    IF coalesce(v_settings.accounting_method, 'accrual') <> 'accrual'
       OR coalesce(v_settings.defer_invoice_booking, false)
       OR v_op.preview_data->'will_post_journal_entry' IS DISTINCT FROM 'true'::jsonb THEN
      RETURN jsonb_build_object('matched', false, 'reason', 'registration_not_booked', 'grant_id', v_grant.id);
    END IF;

    v_pattern := public.supplier_invoice_operation_pattern(v_op.params, v_op.preview_data, v_supplier.supplier_type);
    IF v_pattern IS NULL THEN
      RETURN jsonb_build_object('matched', false, 'reason', 'pattern_unreadable', 'grant_id', v_grant.id);
    END IF;
    v_amount := (v_pattern->>'amount_sek')::numeric;
    v_date := (v_pattern->>'invoice_date')::date;

    IF NOT public.grant_period_open(v_op.company_id, v_date) THEN
      RETURN jsonb_build_object('matched', false, 'reason', 'period_locked', 'grant_id', v_grant.id);
    END IF;

    -- Exact match, field by field. Nothing is inferred, nothing is fuzzy.
    IF v_grant.vat_treatment IS DISTINCT FROM v_pattern->>'vat_treatment'
       OR v_grant.reverse_charge_kind IS DISTINCT FROM v_pattern->>'reverse_charge_kind'
       OR to_jsonb(v_grant.item_lines) IS DISTINCT FROM v_pattern->'item_lines' THEN
      RETURN jsonb_build_object('matched', false, 'reason', 'pattern_mismatch', 'grant_id', v_grant.id);
    END IF;
  END IF;

  IF (v_grant.credential_scope = 'api_key' AND v_grant.credential_id IS DISTINCT FROM v_key.id)
     OR (v_grant.credential_scope = 'service_account' AND v_grant.credential_id IS DISTINCT FROM v_key.service_account_id) THEN
    RETURN jsonb_build_object('matched', false, 'reason', 'credential_not_allowed', 'grant_id', v_grant.id);
  END IF;

  IF v_amount > v_grant.amount_limit_sek THEN
    RETURN jsonb_build_object('matched', false, 'reason', 'above_limit', 'grant_id', v_grant.id,
                              'amount_sek', v_amount, 'limit_sek', v_grant.amount_limit_sek);
  END IF;
  -- The key's own ceiling on what it commits without a person still applies.
  IF v_key.unattended_commit_limit IS NOT NULL AND v_key.unattended_commit_limit > 0
     AND v_amount > v_key.unattended_commit_limit THEN
    RETURN jsonb_build_object('matched', false, 'reason', 'above_unattended_limit', 'grant_id', v_grant.id,
                              'amount_sek', v_amount, 'limit_sek', v_key.unattended_commit_limit);
  END IF;
  IF v_grant.monthly_limit_sek IS NOT NULL THEN
    SELECT coalesce(sum(u.amount_sek), 0) INTO v_month_used
      FROM public.company_grant_uses u
      JOIN public.company_grants g ON g.id = u.grant_id
     WHERE g.company_id = v_grant.company_id AND g.operation_type = v_grant.operation_type
       AND g.counterparty_key = v_grant.counterparty_key
       AND date_trunc('month', u.entry_date) = date_trunc('month', v_date)
       AND (u.status = 'committed' OR (u.status = 'claimed' AND u.claimed_at > now() - interval '1 hour'));
    IF v_month_used + v_amount > v_grant.monthly_limit_sek THEN
      RETURN jsonb_build_object('matched', false, 'reason', 'above_monthly_limit', 'grant_id', v_grant.id,
                                'amount_sek', v_amount, 'used_sek', v_month_used, 'limit_sek', v_grant.monthly_limit_sek);
    END IF;
  END IF;

  INSERT INTO public.company_grant_uses (
    company_id, grant_id, grant_version, pending_operation_id, transaction_id, inbox_item_id, entry_date, amount_sek,
    api_key_id, service_account_id, status
  )
  VALUES (
    v_op.company_id, v_grant.id, v_grant.version, v_op.id, v_tx.id, v_inbox.id, v_date, v_amount,
    v_key.id, v_key.service_account_id, 'claimed'
  )
  RETURNING id INTO v_use_id;

  RETURN jsonb_build_object(
    'matched', true,
    'company_id', v_op.company_id,
    'operation_type', v_op.operation_type,
    'grant_id', v_grant.id,
    'grant_version', v_grant.version,
    'use_id', v_use_id,
    'amount_sek', v_amount,
    'counterparty_label', v_grant.counterparty_label,
    'accepted_at', v_grant.accepted_at
  );
END;
$$;

REVOKE ALL ON FUNCTION public.claim_company_grant(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_company_grant(uuid, uuid) TO service_role;
