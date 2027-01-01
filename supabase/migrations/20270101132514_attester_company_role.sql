-- A company role for people who only attest supplier invoices: 'attester',
-- shown as "Attestant".
-- pg-test: tests/pg/attester-role.pg.test.ts
--
-- WHY
-- ---
-- A manager who approves supplier invoices had to be a viewer or more, and a
-- viewer reads everything: payroll, payslips, salary vouchers in the ledger
-- and net pay in the bank feed. Like 'invoicer' this role starts from
-- nothing. It is given back even less: the app shows it the invoices that
-- wait for its attest, with their underlag, and nothing else.
--
-- WHAT CHANGES
-- ------------
-- 1. company_members.role and company_invitations.role admit 'attester'.
-- 2. The shared membership checks name the roles they admit. They named the
--    ones they left out ("role <> 'invoicer'"), so any new role would have
--    read and written everything until each was found and edited. For the
--    five roles that exist the answer is the same as before.
-- 3. The same turn, from a list of who is left out to a list of who is let
--    in, in the definer functions with a membership check of their own. Six
--    of them left out a viewer only: the two setoffs, the Peppol staging, the
--    dry runs of the two fiscal period functions and the new version of a
--    document. The last was already refused to an invoicer by the write
--    trigger on document_attachments; the function now says so itself.
-- 4. Five definer functions a session can call asked only for a membership
--    row (or for one that is not a viewer's). They keep the roles they
--    served and do not serve this one.
-- 5. supplier_invoice_attest_ruling() counts an attester's attest where the
--    company's policy names the person, as it counts a viewer's: never
--    where no policy governs the invoice. The account merge ranks the role
--    with viewer and invoicer.
-- 6. attester_company_ids(), and two read policies on it: the company row and
--    the caller's own membership row, so the app can resolve the company.
--    No policy on supplier_invoices or document_attachments: the app reads
--    the queue for the role through a company-scoped service client, one
--    invoice at a time, only while it waits for that person.
-- 7. webhooks' read policy names the roles it admits.
-- 8. invoice_deliveries' read policy asks for a role that reads the company
--    or invoices for it, on top of the active company and the sender. It
--    gave a person whose role was changed the mails they had sent before.
--
-- Every function in 2 to 5 is copied in full from its newest definition with
-- the role check as its only edit (the ruling's comment names the role too).
-- CREATE OR REPLACE keeps their grants and comments.
--
-- Not touched: current_active_company_id() and resolve_active_company*()
-- resolve the role's company (the app needs it), and attest_supplier_invoice()
-- asks the ruling. The functions that number, book and relink for a session
-- ask for its membership only, and the write triggers or the bank lock
-- (lock_cash_account_company) refuse this role there; the pg test names them,
-- so one more names its roles.

-- =============================================================================
-- 2. Shared membership checks
-- =============================================================================

CREATE OR REPLACE FUNCTION public.user_company_ids()
 RETURNS SETOF uuid
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  SELECT cm.company_id
  FROM public.company_members cm
  JOIN public.companies c ON c.id = cm.company_id
  WHERE cm.user_id = auth.uid()
    AND cm.role IN ('owner', 'admin', 'member', 'viewer')
    AND c.archived_at IS NULL;
$function$;

CREATE OR REPLACE FUNCTION public.current_user_can_write()
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  SELECT EXISTS (
    SELECT 1 FROM public.company_members cm
    WHERE cm.user_id = auth.uid()
      AND cm.company_id = public.current_active_company_id()
      AND cm.role IN ('owner', 'admin', 'member')
  );
$function$;

CREATE OR REPLACE FUNCTION public.caller_can_write_company(p_company_id uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  -- No archived_at filter here: archived companies are already frozen by the
  -- migration-reset triggers, which must keep producing their own message.
  SELECT p_company_id IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.company_members cm
    WHERE cm.user_id = auth.uid()
      AND cm.company_id = p_company_id
      AND cm.role IN ('owner', 'admin', 'member')
  );
$function$;

-- =============================================================================
-- 3. Definer functions with a membership check of their own that named who is left out
-- =============================================================================

CREATE OR REPLACE FUNCTION public.commit_reviewed_journal_entry(p_company_id uuid, p_entry_id uuid, p_reviewer_id uuid DEFAULT NULL::uuid, p_rubric_version text DEFAULT NULL::text, p_actor_label text DEFAULT NULL::text)
 RETURNS TABLE(voucher_number integer)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_reviewer uuid;
  v_matches jsonb;
  v_amount numeric(14, 2);
  v_limits_set boolean;
  v_limit_found boolean;
  v_limit numeric(14, 2);
BEGIN
  IF public.jwt_caller_is_end_user()
     OR current_setting('role', true) IN ('authenticated', 'anon')
     OR auth.uid() IS NOT NULL THEN
    v_reviewer := auth.uid();
    IF v_reviewer IS NULL
       OR (p_reviewer_id IS NOT NULL AND p_reviewer_id <> v_reviewer)
       OR NOT public.caller_can_write_company(p_company_id) THEN
      RAISE EXCEPTION 'BOOKING_REVIEW_REVIEWER_DENIED' USING ERRCODE = '42501';
    END IF;
  ELSE
    v_reviewer := p_reviewer_id;
    IF v_reviewer IS NULL OR NOT EXISTS (
      SELECT 1 FROM public.company_members cm
       WHERE cm.company_id = p_company_id
         AND cm.user_id = v_reviewer
         AND cm.role IN ('owner', 'admin', 'member')) THEN
      RAISE EXCEPTION 'BOOKING_REVIEW_REVIEWER_DENIED' USING ERRCODE = '42501';
    END IF;
  END IF;

  -- The lock order of commit_journal_entry: the company, then the draft.
  PERFORM public.lock_cash_account_company(p_company_id);
  PERFORM 1 FROM public.journal_entries je
   WHERE je.id = p_entry_id AND je.company_id = p_company_id AND je.status = 'draft'
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Draft journal entry not found: %', p_entry_id;
  END IF;

  v_matches := public.booking_review_entry_matches(p_company_id, p_entry_id);
  IF v_matches <> '[]'::jsonb THEN
    SELECT coalesce(
             CASE WHEN bool_or(p.kind = 'bank_row')
                  THEN sum(p.amount_sek) FILTER (WHERE p.kind = 'bank_row')
                  ELSE max(p.amount_sek)
             END, 0)
      INTO v_amount
      FROM public.booking_review_entry_parties(p_company_id, p_entry_id) AS p;

    v_limits_set := EXISTS (
      SELECT 1 FROM public.company_attest_limits l
       WHERE l.company_id = p_company_id AND l.scope = 'booking_review');
    IF v_limits_set THEN
      SELECT true, l.max_amount_sek INTO v_limit_found, v_limit
        FROM public.company_attest_limits l
       WHERE l.company_id = p_company_id AND l.scope = 'booking_review' AND l.user_id = v_reviewer;
      IF NOT coalesce(v_limit_found, false) OR (v_limit IS NOT NULL AND v_limit < v_amount) THEN
        RAISE EXCEPTION 'BOOKING_REVIEW_LIMIT: % SEK, limit %', v_amount, coalesce(v_limit::text, 'none')
          USING ERRCODE = '42501',
                DETAIL = jsonb_build_object('amount_sek', v_amount, 'limit_sek', v_limit, 'has_limit', coalesce(v_limit_found, false))::text;
      END IF;
    END IF;

    INSERT INTO public.booking_review_stamps AS s
      (journal_entry_id, company_id, reviewed_by, reviewed_at, amount_sek, limit_sek, rules)
    VALUES (p_entry_id, p_company_id, v_reviewer, now(), v_amount, v_limit, v_matches)
    ON CONFLICT (journal_entry_id) DO UPDATE
      SET reviewed_by = EXCLUDED.reviewed_by,
          reviewed_at = EXCLUDED.reviewed_at,
          amount_sek = EXCLUDED.amount_sek,
          limit_sek = EXCLUDED.limit_sek,
          rules = EXCLUDED.rules;
  END IF;

  RETURN QUERY
    SELECT c.voucher_number
      FROM public.commit_journal_entry(p_company_id, p_entry_id, 'user_accept', p_rubric_version, 'user', p_actor_label) AS c;
END;
$function$;

CREATE OR REPLACE FUNCTION public.customer_merge_preview(p_company_id uuid, p_survivor_id uuid, p_merged_ids uuid[], p_user_id uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_caller uuid;
  v_ids uuid[];
  v_found uuid[];
  v_survivor public.customers%ROWTYPE;
  v_card public.customers%ROWTYPE;
  v_survivor_org text;
  v_survivor_vat text;
  v_key text;
  v_merged jsonb := '[]'::jsonb;
  v_invoices int;
  v_orders int;
  v_schedules int;
  v_deadlines int;
  v_sources int;
  v_total_invoices int := 0;
  v_total_orders int := 0;
  v_total_schedules int := 0;
  v_total_deadlines int := 0;
BEGIN
  IF auth.role() = 'service_role' THEN
    v_caller := COALESCE(p_user_id, auth.uid());
  ELSE
    v_caller := auth.uid();
  END IF;
  IF v_caller IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.company_members m
    WHERE m.company_id = p_company_id AND m.user_id = v_caller AND m.role IN ('owner', 'admin', 'member')
  ) THEN
    RETURN jsonb_build_object('ok', false, 'code', 'CUSTOMER_MERGE_FORBIDDEN');
  END IF;

  SELECT COALESCE(array_agg(DISTINCT x ORDER BY x), '{}') INTO v_ids
    FROM unnest(COALESCE(p_merged_ids, '{}')) AS x WHERE x IS NOT NULL;
  IF p_survivor_id IS NULL OR cardinality(v_ids) = 0 OR cardinality(v_ids) > 50 THEN
    RETURN jsonb_build_object('ok', false, 'code', 'VALIDATION_ERROR',
      'details', jsonb_build_object('field', 'merged_customer_ids', 'reason', 'between_1_and_50'));
  END IF;
  IF p_survivor_id = ANY (v_ids) THEN
    RETURN jsonb_build_object('ok', false, 'code', 'VALIDATION_ERROR',
      'details', jsonb_build_object('field', 'merged_customer_ids', 'reason', 'survivor_in_merged'));
  END IF;

  SELECT * INTO v_survivor FROM public.customers
    WHERE id = p_survivor_id AND company_id = p_company_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'code', 'CUSTOMER_NOT_FOUND',
      'details', jsonb_build_object('customer_id', p_survivor_id));
  END IF;
  IF v_survivor.archived_at IS NOT NULL THEN
    RETURN jsonb_build_object('ok', false, 'code', 'CUSTOMER_MERGE_SURVIVOR_ARCHIVED',
      'details', jsonb_build_object('customer_id', p_survivor_id));
  END IF;

  SELECT COALESCE(array_agg(id), '{}') INTO v_found FROM public.customers
    WHERE company_id = p_company_id AND id = ANY (v_ids);
  IF cardinality(v_found) <> cardinality(v_ids) THEN
    RETURN jsonb_build_object('ok', false, 'code', 'CUSTOMER_NOT_FOUND',
      'details', jsonb_build_object('customer_ids',
        (SELECT to_jsonb(array_agg(x)) FROM unnest(v_ids) AS x WHERE NOT (x = ANY (v_found)))));
  END IF;

  -- An org number keys by public.party_org_key (lib/invariants/org-number.ts
  -- partyOrgKey); a VAT number by its letters and digits, upper case.
  v_survivor_org := public.party_org_key(v_survivor.org_number);
  v_survivor_vat := NULLIF(upper(regexp_replace(COALESCE(v_survivor.vat_number, ''), '[^0-9A-Za-z]', '', 'g')), '');

  FOR v_card IN SELECT * FROM public.customers
      WHERE company_id = p_company_id AND id = ANY (v_ids) ORDER BY created_at, id LOOP
    v_key := public.party_org_key(v_card.org_number);
    IF v_survivor_org IS NOT NULL AND v_key IS NOT NULL AND v_key <> v_survivor_org THEN
      RETURN jsonb_build_object('ok', false, 'code', 'CUSTOMER_MERGE_IDENTITY_CONFLICT',
        'details', jsonb_build_object('customer_id', v_card.id, 'field', 'org_number'));
    END IF;
    v_key := NULLIF(upper(regexp_replace(COALESCE(v_card.vat_number, ''), '[^0-9A-Za-z]', '', 'g')), '');
    IF v_survivor_vat IS NOT NULL AND v_key IS NOT NULL AND v_key <> v_survivor_vat THEN
      RETURN jsonb_build_object('ok', false, 'code', 'CUSTOMER_MERGE_IDENTITY_CONFLICT',
        'details', jsonb_build_object('customer_id', v_card.id, 'field', 'vat_number'));
    END IF;

    SELECT count(*) INTO v_invoices FROM public.invoices WHERE company_id = p_company_id AND customer_id = v_card.id;
    SELECT count(*) INTO v_orders FROM public.sales_orders WHERE company_id = p_company_id AND customer_id = v_card.id;
    SELECT count(*) INTO v_schedules FROM public.recurring_invoice_schedules
      WHERE company_id = p_company_id AND customer_id = v_card.id;
    SELECT count(*) INTO v_deadlines FROM public.deadlines WHERE company_id = p_company_id AND customer_id = v_card.id;
    SELECT count(*) INTO v_sources FROM public.migration_source_records
      WHERE company_id = p_company_id AND resource = 'customers' AND target_id = v_card.id;

    v_merged := v_merged || jsonb_build_array(jsonb_build_object(
      'customer_id', v_card.id,
      'name', v_card.name,
      'customer_number', v_card.customer_number,
      'merge_id', NULL,
      'was_archived', v_card.archived_at IS NOT NULL,
      'invoices', v_invoices,
      'sales_orders', v_orders,
      'recurring_invoice_schedules', v_schedules,
      'deadlines', v_deadlines,
      'source_records', v_sources));
    v_total_invoices := v_total_invoices + v_invoices;
    v_total_orders := v_total_orders + v_orders;
    v_total_schedules := v_total_schedules + v_schedules;
    v_total_deadlines := v_total_deadlines + v_deadlines;
  END LOOP;

  RETURN jsonb_build_object(
    'ok', true,
    'dry_run', true,
    'survivor', jsonb_build_object('customer_id', v_survivor.id, 'name', v_survivor.name,
      'customer_number', v_survivor.customer_number),
    'merged', v_merged,
    'totals', jsonb_build_object('invoices', v_total_invoices, 'sales_orders', v_total_orders,
      'recurring_invoice_schedules', v_total_schedules, 'deadlines', v_total_deadlines));
END;
$function$;

CREATE OR REPLACE FUNCTION public.merge_customers(p_company_id uuid, p_survivor_id uuid, p_merged_ids uuid[], p_user_id uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_caller uuid;
  v_check jsonb;
  v_survivor public.customers%ROWTYPE;
  v_card public.customers%ROWTYPE;
  v_invoices uuid[];
  v_orders uuid[];
  v_schedules uuid[];
  v_deadlines uuid[];
  v_sources uuid[];
  v_merge_id uuid;
  v_merged jsonb := '[]'::jsonb;
  v_total_invoices int := 0;
  v_total_orders int := 0;
  v_total_schedules int := 0;
  v_total_deadlines int := 0;
BEGIN
  IF auth.role() = 'service_role' THEN
    v_caller := COALESCE(p_user_id, auth.uid());
  ELSE
    v_caller := auth.uid();
  END IF;
  IF v_caller IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.company_members m
    WHERE m.company_id = p_company_id AND m.user_id = v_caller AND m.role IN ('owner', 'admin', 'member')
  ) THEN
    RETURN jsonb_build_object('ok', false, 'code', 'CUSTOMER_MERGE_FORBIDDEN');
  END IF;

  -- Every card of the merge, locked in id order so two merges never wait on
  -- each other crosswise. FOR UPDATE also holds off an invoice, order or
  -- deadline written against a duplicate while it moves (an FK check takes
  -- FOR KEY SHARE on the card). Then the rules, on the locked rows.
  PERFORM 1 FROM public.customers
    WHERE company_id = p_company_id
      AND (id = p_survivor_id OR id = ANY (COALESCE(p_merged_ids, '{}')))
    ORDER BY id FOR UPDATE;
  v_check := public.customer_merge_preview(p_company_id, p_survivor_id, p_merged_ids, p_user_id);
  IF NOT (v_check->>'ok')::boolean THEN
    RETURN v_check;
  END IF;

  SELECT * INTO v_survivor FROM public.customers WHERE id = p_survivor_id AND company_id = p_company_id;

  FOR v_card IN SELECT c.* FROM public.customers c
      WHERE c.company_id = p_company_id
        AND c.id IN (SELECT (m->>'customer_id')::uuid FROM jsonb_array_elements(v_check->'merged') AS m)
      ORDER BY c.created_at, c.id LOOP
    WITH moved AS (
      UPDATE public.invoices SET customer_id = p_survivor_id
      WHERE company_id = p_company_id AND customer_id = v_card.id RETURNING id)
    SELECT COALESCE(array_agg(id ORDER BY id), '{}') INTO v_invoices FROM moved;
    WITH moved AS (
      UPDATE public.sales_orders SET customer_id = p_survivor_id
      WHERE company_id = p_company_id AND customer_id = v_card.id RETURNING id)
    SELECT COALESCE(array_agg(id ORDER BY id), '{}') INTO v_orders FROM moved;
    WITH moved AS (
      UPDATE public.recurring_invoice_schedules SET customer_id = p_survivor_id
      WHERE company_id = p_company_id AND customer_id = v_card.id RETURNING id)
    SELECT COALESCE(array_agg(id ORDER BY id), '{}') INTO v_schedules FROM moved;
    WITH moved AS (
      UPDATE public.deadlines SET customer_id = p_survivor_id
      WHERE company_id = p_company_id AND customer_id = v_card.id RETURNING id)
    SELECT COALESCE(array_agg(id ORDER BY id), '{}') INTO v_deadlines FROM moved;
    WITH moved AS (
      UPDATE public.migration_source_records SET target_id = p_survivor_id
      WHERE company_id = p_company_id AND resource = 'customers' AND target_id = v_card.id RETURNING id)
    SELECT COALESCE(array_agg(id ORDER BY id), '{}') INTO v_sources FROM moved;
    UPDATE public.customers SET archived_at = COALESCE(archived_at, now())
      WHERE id = v_card.id AND company_id = p_company_id;

    INSERT INTO public.customer_merges (company_id, user_id, survivor_id, merged_id, moved, merged_archived_at)
    VALUES (p_company_id, v_caller, p_survivor_id, v_card.id,
      jsonb_build_object(
        'invoices', to_jsonb(v_invoices),
        'sales_orders', to_jsonb(v_orders),
        'recurring_invoice_schedules', to_jsonb(v_schedules),
        'deadlines', to_jsonb(v_deadlines),
        'migration_source_records', to_jsonb(v_sources)),
      v_card.archived_at)
    RETURNING id INTO v_merge_id;

    v_merged := v_merged || jsonb_build_array(jsonb_build_object(
      'customer_id', v_card.id,
      'name', v_card.name,
      'customer_number', v_card.customer_number,
      'merge_id', v_merge_id,
      'was_archived', v_card.archived_at IS NOT NULL,
      'invoices', cardinality(v_invoices),
      'sales_orders', cardinality(v_orders),
      'recurring_invoice_schedules', cardinality(v_schedules),
      'deadlines', cardinality(v_deadlines),
      'source_records', cardinality(v_sources)));
    v_total_invoices := v_total_invoices + cardinality(v_invoices);
    v_total_orders := v_total_orders + cardinality(v_orders);
    v_total_schedules := v_total_schedules + cardinality(v_schedules);
    v_total_deadlines := v_total_deadlines + cardinality(v_deadlines);
  END LOOP;

  RETURN jsonb_build_object(
    'ok', true,
    'dry_run', false,
    'survivor', jsonb_build_object('customer_id', v_survivor.id, 'name', v_survivor.name,
      'customer_number', v_survivor.customer_number),
    'merged', v_merged,
    'totals', jsonb_build_object('invoices', v_total_invoices, 'sales_orders', v_total_orders,
      'recurring_invoice_schedules', v_total_schedules, 'deadlines', v_total_deadlines));
END;
$function$;

CREATE OR REPLACE FUNCTION public.undo_customer_merge(p_company_id uuid, p_merge_id uuid, p_user_id uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_caller uuid;
  v_m public.customer_merges%ROWTYPE;
  v_invoices int;
  v_orders int;
  v_schedules int;
  v_deadlines int;
  v_sources int;
BEGIN
  IF auth.role() = 'service_role' THEN
    v_caller := COALESCE(p_user_id, auth.uid());
  ELSE
    v_caller := auth.uid();
  END IF;
  IF v_caller IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.company_members m
    WHERE m.company_id = p_company_id AND m.user_id = v_caller AND m.role IN ('owner', 'admin', 'member')
  ) THEN
    RETURN jsonb_build_object('ok', false, 'code', 'CUSTOMER_MERGE_FORBIDDEN');
  END IF;

  SELECT * INTO v_m FROM public.customer_merges
    WHERE id = p_merge_id AND company_id = p_company_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'code', 'CUSTOMER_MERGE_NOT_FOUND',
      'details', jsonb_build_object('merge_id', p_merge_id));
  END IF;
  IF v_m.undone_at IS NOT NULL THEN
    RETURN jsonb_build_object('ok', false, 'code', 'CUSTOMER_MERGE_ALREADY_UNDONE',
      'details', jsonb_build_object('merge_id', p_merge_id));
  END IF;
  IF v_m.created_at < now() - interval '30 days' THEN
    RETURN jsonb_build_object('ok', false, 'code', 'CUSTOMER_MERGE_UNDO_EXPIRED',
      'details', jsonb_build_object('merge_id', p_merge_id));
  END IF;

  PERFORM 1 FROM public.customers
    WHERE company_id = p_company_id AND id IN (v_m.survivor_id, v_m.merged_id)
    ORDER BY id FOR UPDATE;

  IF EXISTS (SELECT 1 FROM public.customer_merges l
             WHERE l.company_id = p_company_id AND l.merged_id = v_m.survivor_id
               AND l.undone_at IS NULL AND l.created_at >= v_m.created_at) THEN
    RETURN jsonb_build_object('ok', false, 'code', 'CUSTOMER_MERGE_UNDO_BLOCKED',
      'details', jsonb_build_object('merge_id', p_merge_id, 'customer_id', v_m.survivor_id));
  END IF;

  -- Only the rows this merge moved, and only while they still name the
  -- survivor: a row moved on since stays where it was put.
  WITH r AS (
    UPDATE public.invoices SET customer_id = v_m.merged_id
    WHERE company_id = p_company_id AND customer_id = v_m.survivor_id
      AND id IN (SELECT (x)::uuid FROM jsonb_array_elements_text(v_m.moved->'invoices') AS x)
    RETURNING 1)
  SELECT count(*) INTO v_invoices FROM r;
  WITH r AS (
    UPDATE public.sales_orders SET customer_id = v_m.merged_id
    WHERE company_id = p_company_id AND customer_id = v_m.survivor_id
      AND id IN (SELECT (x)::uuid FROM jsonb_array_elements_text(v_m.moved->'sales_orders') AS x)
    RETURNING 1)
  SELECT count(*) INTO v_orders FROM r;
  WITH r AS (
    UPDATE public.recurring_invoice_schedules SET customer_id = v_m.merged_id
    WHERE company_id = p_company_id AND customer_id = v_m.survivor_id
      AND id IN (SELECT (x)::uuid FROM jsonb_array_elements_text(v_m.moved->'recurring_invoice_schedules') AS x)
    RETURNING 1)
  SELECT count(*) INTO v_schedules FROM r;
  WITH r AS (
    UPDATE public.deadlines SET customer_id = v_m.merged_id
    WHERE company_id = p_company_id AND customer_id = v_m.survivor_id
      AND id IN (SELECT (x)::uuid FROM jsonb_array_elements_text(v_m.moved->'deadlines') AS x)
    RETURNING 1)
  SELECT count(*) INTO v_deadlines FROM r;
  WITH r AS (
    UPDATE public.migration_source_records SET target_id = v_m.merged_id
    WHERE company_id = p_company_id AND resource = 'customers' AND target_id = v_m.survivor_id
      AND id IN (SELECT (x)::uuid FROM jsonb_array_elements_text(v_m.moved->'migration_source_records') AS x)
    RETURNING 1)
  SELECT count(*) INTO v_sources FROM r;

  UPDATE public.customers SET archived_at = v_m.merged_archived_at
    WHERE id = v_m.merged_id AND company_id = p_company_id;
  UPDATE public.customer_merges SET undone_at = now(), undone_by = v_caller WHERE id = v_m.id;

  RETURN jsonb_build_object(
    'ok', true,
    'merge_id', v_m.id,
    'survivor_customer_id', v_m.survivor_id,
    'restored_customer_id', v_m.merged_id,
    'restored', jsonb_build_object('invoices', v_invoices, 'sales_orders', v_orders,
      'recurring_invoice_schedules', v_schedules, 'deadlines', v_deadlines, 'source_records', v_sources));
END;
$function$;

CREATE OR REPLACE FUNCTION public.undo_register_import(p_company_id uuid, p_run_id uuid, p_user_id uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
 SET statement_timeout TO '290s'
AS $function$
DECLARE
  v_actor      uuid;
  v_run        public.register_import_runs%ROWTYPE;
  v_table      regclass;
  v_present    uuid[];
  v_fk         record;
  v_hits       uuid[];
  v_ref_pairs  jsonb := '[]'::jsonb;
  v_referenced uuid[];
  v_deletable  uuid[];
  v_kept       jsonb := '[]'::jsonb;
  v_deleted    integer := 0;
  v_restored   integer := 0;
  v_entry      jsonb;
  v_row_id     uuid;
  v_cols       text[];
  v_current    jsonb;
  v_updated_ids uuid[];
  v_used_pairs jsonb := '[]'::jsonb;
  v_used_by    jsonb;
  v_result     jsonb;
BEGIN
  -- Actor: p_user_id is honored only for the service role (the server's
  -- cookieless client, auth.uid() NULL); every other caller is pinned to its
  -- own auth.uid(). Same gate as undo_bank_file_import, but any writer may
  -- undo, as any writer may run the import and delete the rows by hand. An
  -- archived company is refused like a non-member: user_company_ids() leaves
  -- it out of every other path, and this one is reachable as a direct RPC.
  IF auth.role() = 'service_role' THEN
    v_actor := COALESCE(p_user_id, auth.uid());
  ELSE
    v_actor := auth.uid();
  END IF;

  IF v_actor IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.company_members cm
      JOIN public.companies c ON c.id = cm.company_id
     WHERE cm.company_id = p_company_id
       AND cm.user_id = v_actor
       AND cm.role IN ('owner', 'admin', 'member')
       AND c.archived_at IS NULL
  ) THEN
    RAISE EXCEPTION 'undo_register_import: no write access to company %', p_company_id
      USING ERRCODE = '42501';
  END IF;

  -- Lock the run: a second undo of the same run waits here and then sees it
  -- undone.
  SELECT * INTO v_run
    FROM public.register_import_runs
   WHERE id = p_run_id
     AND company_id = p_company_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'undo_register_import: run % not found', p_run_id
      USING ERRCODE = 'P0002';
  END IF;

  IF v_run.undone_at IS NOT NULL THEN
    RAISE EXCEPTION 'undo_register_import: run % is already undone', p_run_id
      USING ERRCODE = '55000';
  END IF;

  v_table := CASE v_run.kind
    WHEN 'customers' THEN 'public.customers'::regclass
    WHEN 'suppliers' THEN 'public.suppliers'::regclass
    WHEN 'articles'  THEN 'public.articles'::regclass
  END;

  -- The created rows that still exist, locked: an insert that would start
  -- referencing one (an invoice for the customer) takes a key-share lock on
  -- it and waits for this transaction, so nothing can start using a row
  -- between the check and the delete.
  EXECUTE format(
    'SELECT coalesce(array_agg(id), ''{}'') FROM (
       SELECT id FROM %s WHERE company_id = $1 AND id = ANY($2) ORDER BY id FOR UPDATE
     ) locked',
    v_table
  ) INTO v_present USING p_company_id, v_run.created_ids;

  -- Every foreign key pointing at the register table, read from the
  -- catalog, joined on all of its columns (composite keys included).
  FOR v_fk IN
    SELECT
      (SELECT relname FROM pg_class WHERE oid = c.conrelid) AS referrer,
      c.conrelid::regclass AS referrer_table,
      (SELECT string_agg(format('r.%I = t.%I', ra.attname, ta.attname), ' AND ' ORDER BY k.ord)
         FROM unnest(c.conkey, c.confkey) WITH ORDINALITY AS k(ref_att, tgt_att, ord)
         JOIN pg_attribute ra ON ra.attrelid = c.conrelid AND ra.attnum = k.ref_att
         JOIN pg_attribute ta ON ta.attrelid = c.confrelid AND ta.attnum = k.tgt_att) AS join_cond
    FROM pg_constraint c
    WHERE c.contype = 'f'
      AND c.confrelid = v_table
    ORDER BY 1
  LOOP
    EXECUTE format(
      'SELECT coalesce(array_agg(DISTINCT t.id), ''{}'') FROM %s t JOIN %s r ON %s WHERE t.id = ANY($1)',
      v_table, v_fk.referrer_table, v_fk.join_cond
    ) INTO v_hits USING v_present;

    SELECT v_ref_pairs || coalesce(jsonb_agg(jsonb_build_object('id', h, 'by', v_fk.referrer)), '[]'::jsonb)
      INTO v_ref_pairs
      FROM unnest(v_hits) AS h;
  END LOOP;

  v_referenced := ARRAY(SELECT DISTINCT (e->>'id')::uuid FROM jsonb_array_elements(v_ref_pairs) e);
  v_deletable := ARRAY(SELECT unnest(v_present) EXCEPT SELECT unnest(v_referenced));

  EXECUTE format(
    'SELECT coalesce(jsonb_agg(jsonb_build_object(
        ''id'', t.id,
        ''name'', t.name,
        ''reason'', ''referenced'',
        ''referenced_by'', (SELECT jsonb_agg(DISTINCT e->>''by'') FROM jsonb_array_elements($2) e WHERE (e->>''id'')::uuid = t.id)
      ) ORDER BY t.name, t.id), ''[]''::jsonb)
       FROM %s t WHERE t.id = ANY($1)',
    v_table
  ) INTO v_kept USING v_referenced, v_ref_pairs;

  EXECUTE format(
    'WITH d AS (DELETE FROM %s WHERE company_id = $1 AND id = ANY($2) RETURNING 1) SELECT count(*) FROM d',
    v_table
  ) INTO v_deleted USING p_company_id, v_deletable;

  -- Updated rows: put back the fields the import changed, unless one of
  -- them has changed since or the row has been used since. Locked first, so
  -- nothing new can start pointing at one between the check and the write.
  v_updated_ids := ARRAY(SELECT (e->>'id')::uuid FROM jsonb_array_elements(v_run.updated_rows) e);
  EXECUTE format(
    'SELECT count(*) FROM (SELECT id FROM %s WHERE company_id = $1 AND id = ANY($2) ORDER BY id FOR UPDATE) locked',
    v_table
  ) USING p_company_id, v_updated_ids;

  -- Used since the import: a row pointing at it (any foreign key, as for
  -- the created rows) was written after the run was recorded. updated_at
  -- when the referring table has it (a draft sent after the import counts),
  -- else created_at, else any reference at all.
  FOR v_fk IN
    SELECT
      (SELECT relname FROM pg_class WHERE oid = c.conrelid) AS referrer,
      c.conrelid::regclass AS referrer_table,
      (SELECT string_agg(format('r.%I = t.%I', ra.attname, ta.attname), ' AND ' ORDER BY k.ord)
         FROM unnest(c.conkey, c.confkey) WITH ORDINALITY AS k(ref_att, tgt_att, ord)
         JOIN pg_attribute ra ON ra.attrelid = c.conrelid AND ra.attnum = k.ref_att
         JOIN pg_attribute ta ON ta.attrelid = c.confrelid AND ta.attnum = k.tgt_att) AS join_cond,
      (SELECT a.attname FROM pg_attribute a
        WHERE a.attrelid = c.conrelid AND a.attname IN ('updated_at', 'created_at')
          AND a.attnum > 0 AND NOT a.attisdropped
        ORDER BY a.attname DESC LIMIT 1) AS since_col
    FROM pg_constraint c
    WHERE c.contype = 'f'
      AND c.confrelid = v_table
    ORDER BY 1
  LOOP
    EXECUTE format(
      'SELECT coalesce(array_agg(DISTINCT t.id), ''{}'') FROM %s t JOIN %s r ON %s WHERE t.id = ANY($1) AND %s',
      v_table, v_fk.referrer_table, v_fk.join_cond,
      CASE WHEN v_fk.since_col IS NULL THEN 'true' ELSE format('r.%I > $2', v_fk.since_col) END
    ) INTO v_hits USING v_updated_ids, v_run.created_at;

    SELECT v_used_pairs || coalesce(jsonb_agg(jsonb_build_object('id', h, 'by', v_fk.referrer)), '[]'::jsonb)
      INTO v_used_pairs
      FROM unnest(v_hits) AS h;
  END LOOP;

  -- Each restore runs in its own subtransaction so a value that is now
  -- taken (a unique number reused since) keeps that one row instead of
  -- failing the whole undo.
  FOR v_entry IN SELECT * FROM jsonb_array_elements(v_run.updated_rows) LOOP
    v_row_id := (v_entry->>'id')::uuid;
    v_cols := ARRAY(
      SELECT k
        FROM jsonb_object_keys(coalesce(v_entry->'before', '{}'::jsonb)) AS k
       WHERE k NOT IN ('id', 'company_id', 'user_id', 'created_at', 'updated_at', 'party_id')
         AND EXISTS (
           SELECT 1 FROM pg_attribute a
            WHERE a.attrelid = v_table AND a.attname = k
              AND a.attnum > 0 AND NOT a.attisdropped AND a.attgenerated = ''
         )
       ORDER BY k
    );
    CONTINUE WHEN cardinality(v_cols) = 0;

    EXECUTE format('SELECT to_jsonb(t) FROM %s t WHERE t.id = $1 AND t.company_id = $2 FOR UPDATE', v_table)
      INTO v_current USING v_row_id, p_company_id;
    -- Deleted since the import: nothing left to restore.
    CONTINUE WHEN v_current IS NULL;

    SELECT jsonb_agg(DISTINCT e->>'by') INTO v_used_by
      FROM jsonb_array_elements(v_used_pairs) e
     WHERE (e->>'id')::uuid = v_row_id;
    IF v_used_by IS NOT NULL THEN
      v_kept := v_kept || jsonb_build_array(jsonb_build_object(
        'id', v_row_id, 'name', v_current->>'name', 'reason', 'used_since_import', 'referenced_by', v_used_by));
      CONTINUE;
    END IF;

    IF EXISTS (SELECT 1 FROM unnest(v_cols) AS k WHERE v_current->k IS DISTINCT FROM v_entry->'after'->k) THEN
      v_kept := v_kept || jsonb_build_array(jsonb_build_object(
        'id', v_row_id, 'name', v_current->>'name', 'reason', 'changed_since_import'));
      CONTINUE;
    END IF;

    BEGIN
      EXECUTE format(
        'UPDATE %s t SET %s FROM jsonb_populate_record(NULL::%s, $1) r WHERE t.id = $2 AND t.company_id = $3',
        v_table,
        (SELECT string_agg(format('%I = r.%I', k, k), ', ') FROM unnest(v_cols) AS k),
        v_table
      ) USING v_entry->'before', v_row_id, p_company_id;
      v_restored := v_restored + 1;
    EXCEPTION WHEN unique_violation OR check_violation OR foreign_key_violation OR not_null_violation THEN
      v_kept := v_kept || jsonb_build_array(jsonb_build_object(
        'id', v_row_id, 'name', v_current->>'name', 'reason', 'conflict'));
    END;
  END LOOP;

  v_result := jsonb_build_object('deleted', v_deleted, 'restored', v_restored, 'kept', v_kept);

  UPDATE public.register_import_runs
     SET undone_at = now(), undone_by = v_actor, undo_result = v_result
   WHERE id = p_run_id;

  -- Behandlingshistorik: one summary row per kind of change, named for what
  -- happened (customers carry no per-row audit trigger, so without it the
  -- undo would leave no trace of who removed or restored what). Counts
  -- only: the rows themselves are not copied into the log. When every row
  -- was kept, the only change is the run being marked undone, and that is
  -- what the row says.
  IF v_deleted > 0 THEN
    INSERT INTO public.audit_log (
      user_id, company_id, action, table_name, record_id, actor_id,
      old_state, new_state, description
    ) VALUES (
      v_actor, p_company_id, 'DELETE', v_run.kind, p_run_id, v_actor,
      jsonb_build_object('register_import_run_id', p_run_id, 'created', cardinality(v_run.created_ids)),
      jsonb_build_object('deleted', v_deleted, 'kept', jsonb_array_length(v_kept)),
      'Register import undone: created rows nothing references deleted'
    );
  END IF;
  IF v_restored > 0 THEN
    INSERT INTO public.audit_log (
      user_id, company_id, action, table_name, record_id, actor_id,
      old_state, new_state, description
    ) VALUES (
      v_actor, p_company_id, 'UPDATE', v_run.kind, p_run_id, v_actor,
      jsonb_build_object('register_import_run_id', p_run_id, 'updated', jsonb_array_length(v_run.updated_rows)),
      jsonb_build_object('restored', v_restored, 'kept', jsonb_array_length(v_kept)),
      'Register import undone: fields the import changed restored on updated rows'
    );
  END IF;
  IF v_deleted = 0 AND v_restored = 0 THEN
    INSERT INTO public.audit_log (
      user_id, company_id, action, table_name, record_id, actor_id,
      old_state, new_state, description
    ) VALUES (
      v_actor, p_company_id, 'UPDATE', 'register_import_runs', p_run_id, v_actor,
      jsonb_build_object('register_import_run_id', p_run_id, 'created', cardinality(v_run.created_ids)),
      jsonb_build_object('deleted', 0, 'kept', jsonb_array_length(v_kept)),
      'Register import undone: nothing deleted, every row is in use'
    );
  END IF;

  RETURN v_result;
END;
$function$;

CREATE OR REPLACE FUNCTION public.remove_collection_batch_items(p_operation_id uuid, p_invoice_ids uuid[])
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_actor uuid := auth.uid();
  v_op record;
  v_removed integer := 0;
  v_remaining integer := 0;
  v_total integer := 0;
  v_removed_ids uuid[] := ARRAY[]::uuid[];
BEGIN
  SELECT id, company_id, operation_type, status, params
    INTO v_op
    FROM public.pending_operations
   WHERE id = p_operation_id
   FOR UPDATE;
  IF NOT FOUND OR v_op.operation_type NOT IN ('collections_daily_batch', 'reminder_daily_batch')
     OR v_actor IS NULL
     OR NOT EXISTS (SELECT 1 FROM public.company_members cm WHERE cm.company_id = v_op.company_id AND cm.user_id = v_actor AND cm.role IN ('owner', 'admin', 'member', 'viewer')) THEN
    RAISE EXCEPTION 'COLLECTION_BATCH_NOT_FOUND: no such daily batch' USING ERRCODE = 'P0002';
  END IF;
  IF NOT public.user_is_company_admin(v_op.company_id) THEN
    RAISE EXCEPTION 'COLLECTION_BATCH_ADMIN_ONLY: only an owner or administrator changes the batch' USING ERRCODE = '42501';
  END IF;
  IF v_op.status <> 'pending' THEN
    RAISE EXCEPTION 'COLLECTION_BATCH_NOT_PENDING: the batch is already decided' USING ERRCODE = '55000';
  END IF;

  -- The audit row names only what this call took out: not ids outside the
  -- batch, and not items an earlier call already removed.
  WITH inserted AS (
    INSERT INTO public.collection_batch_removals (company_id, pending_operation_id, invoice_id, kind, removed_by)
    SELECT DISTINCT v_op.company_id, v_op.id, (item ->> 'invoice_id')::uuid, item ->> 'kind', v_actor
      FROM jsonb_array_elements(COALESCE(v_op.params -> 'items', '[]'::jsonb)) AS item
     WHERE (item ->> 'invoice_id')::uuid = ANY (COALESCE(p_invoice_ids, ARRAY[]::uuid[]))
    ON CONFLICT ON CONSTRAINT collection_batch_removals_once DO NOTHING
    RETURNING invoice_id
  )
  SELECT count(*)::integer, COALESCE(array_agg(DISTINCT invoice_id), ARRAY[]::uuid[])
    INTO v_removed, v_removed_ids
    FROM inserted;

  SELECT count(*) INTO v_total
    FROM jsonb_array_elements(COALESCE(v_op.params -> 'items', '[]'::jsonb));
  SELECT count(*) INTO v_remaining
    FROM jsonb_array_elements(COALESCE(v_op.params -> 'items', '[]'::jsonb)) AS item
   WHERE NOT EXISTS (
     SELECT 1 FROM public.collection_batch_removals r
      WHERE r.pending_operation_id = v_op.id
        AND r.invoice_id = (item ->> 'invoice_id')::uuid
        AND r.kind = item ->> 'kind'
   );
  IF v_remaining = 0 AND v_total > 0 THEN
    RAISE EXCEPTION 'COLLECTION_BATCH_EMPTY: at least one item must remain' USING ERRCODE = '22023';
  END IF;

  IF v_removed > 0 THEN
    INSERT INTO public.audit_log
      (user_id, company_id, action, table_name, record_id, actor_id, old_state, new_state, description, actor_type, actor_label)
    VALUES (
      v_actor,
      v_op.company_id,
      'UPDATE',
      'pending_operations',
      v_op.id,
      v_actor,
      jsonb_build_object('operation_type', v_op.operation_type, 'remaining', v_remaining + v_removed),
      jsonb_build_object('operation_type', v_op.operation_type, 'remaining', v_remaining,
        'removed_invoice_ids', to_jsonb(v_removed_ids)),
      'Removed ' || v_removed::text || ' item(s) from a '
        || CASE v_op.operation_type WHEN 'reminder_daily_batch' THEN 'reminder' ELSE 'collections' END || ' batch',
      COALESCE(nullif(current_setting('gnubok.actor_type', true), ''), 'user'),
      nullif(current_setting('gnubok.actor_label', true), '')
    );
  END IF;

  RETURN jsonb_build_object('removed', v_removed, 'remaining', v_remaining);
END;
$function$;

CREATE OR REPLACE FUNCTION public.byra_task_clients_for(p_user_id uuid, p_for_write boolean DEFAULT false)
 RETURNS TABLE(team_id uuid, company_id uuid)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  SELECT tm.team_id, c.id
  FROM public.team_members tm
  JOIN public.teams t
    ON t.id = tm.team_id AND t.kind = 'byra'
  JOIN public.companies c
    ON c.team_id = tm.team_id AND c.archived_at IS NULL
  JOIN public.company_members cm
    ON cm.company_id = c.id AND cm.user_id = tm.user_id
  WHERE tm.user_id = p_user_id
    AND cm.role IN ('owner', 'admin', 'member', 'viewer')
    AND (NOT p_for_write OR cm.role <> 'viewer');
$function$;

CREATE OR REPLACE FUNCTION public.byra_task_rules_guard()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    -- An account's hard delete sets its columns to NULL (ON DELETE SET NULL),
    -- on an ended rule too. Outside a session that alone is let through.
    IF auth.uid() IS NULL
       AND ROW(NEW.team_id, NEW.company_id, NEW.title, NEW.note, NEW.cadence, NEW.weekday, NEW.month_day, NEW.month,
               NEW.starts_on, NEW.ended_on, NEW.created_at)
           IS NOT DISTINCT FROM
           ROW(OLD.team_id, OLD.company_id, OLD.title, OLD.note, OLD.cadence, OLD.weekday, OLD.month_day, OLD.month,
               OLD.starts_on, OLD.ended_on, OLD.created_at)
       AND (NEW.created_by IS NULL OR NEW.created_by IS NOT DISTINCT FROM OLD.created_by)
       AND (NEW.assignee_user_id IS NULL OR NEW.assignee_user_id IS NOT DISTINCT FROM OLD.assignee_user_id) THEN
      RETURN NEW;
    END IF;
    IF OLD.ended_on IS NOT NULL THEN
      RAISE EXCEPTION 'byra_task_rules: an ended rule takes no change'
        USING ERRCODE = '22023';
    END IF;
    IF NEW.team_id IS DISTINCT FROM OLD.team_id
       OR NEW.company_id IS DISTINCT FROM OLD.company_id
       OR NEW.cadence IS DISTINCT FROM OLD.cadence
       OR NEW.weekday IS DISTINCT FROM OLD.weekday
       OR NEW.month_day IS DISTINCT FROM OLD.month_day
       OR NEW.month IS DISTINCT FROM OLD.month
       OR NEW.starts_on IS DISTINCT FROM OLD.starts_on
       OR NEW.created_by IS DISTINCT FROM OLD.created_by
       OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
      RAISE EXCEPTION 'byra_task_rules: the team, client, schedule and start of a rule never change; a new schedule is a new rule'
        USING ERRCODE = '22023';
    END IF;
    -- A rule ends on the day it is ended, whatever date the writer sent.
    IF NEW.ended_on IS NOT NULL THEN
      NEW.ended_on := GREATEST(public.stockholm_today(), NEW.starts_on);
    END IF;
    NEW.updated_at := now();
  ELSE
    IF auth.uid() IS NOT NULL THEN
      IF NOT EXISTS (
        SELECT 1 FROM public.byra_task_clients(true) r
        WHERE r.team_id = NEW.team_id AND r.company_id = NEW.company_id
      ) THEN
        RAISE EXCEPTION 'new row violates row-level security policy for table "byra_task_rules"'
          USING ERRCODE = '42501';
      END IF;
      -- Written from a session: it starts today, in force, created by the caller.
      NEW.starts_on := public.stockholm_today();
      NEW.ended_on := NULL;
      NEW.created_by := auth.uid();
    END IF;
    IF NOT EXISTS (
      SELECT 1
      FROM public.companies c
      JOIN public.teams t ON t.id = c.team_id AND t.kind = 'byra'
      WHERE c.id = NEW.company_id
        AND c.team_id = NEW.team_id
        AND c.archived_at IS NULL
    ) THEN
      RAISE EXCEPTION 'byra_task_rules: the company is not a client of this byrå team'
        USING ERRCODE = '22023';
    END IF;
    NEW.created_at := now();
    NEW.updated_at := now();
  END IF;

  IF NEW.assignee_user_id IS NOT NULL
     AND (TG_OP = 'INSERT' OR NEW.assignee_user_id IS DISTINCT FROM OLD.assignee_user_id)
     AND NOT EXISTS (
       SELECT 1
       FROM public.team_members tm
       JOIN public.company_members cm
         ON cm.user_id = tm.user_id AND cm.company_id = NEW.company_id AND cm.role IN ('owner', 'admin', 'member')
       WHERE tm.team_id = NEW.team_id
         AND tm.user_id = NEW.assignee_user_id
     ) THEN
    RAISE EXCEPTION 'byra_task_rules: the owner is not a member of the team who can write for this client'
      USING ERRCODE = '22023';
  END IF;

  RETURN NEW;
END;
$function$;

CREATE OR REPLACE FUNCTION public.link_spend_item_to_entry(p_company_id uuid, p_item_id uuid, p_entry_id uuid, p_user_id uuid, p_expected_raw_sha256 text, p_current_entry_id uuid, p_link_basis text, p_link_evidence jsonb)
 RETURNS TABLE(outcome text, released_entry_id uuid, storno_entry_id uuid)
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_item_id uuid;
  v_raw_sha256 text;
  v_current uuid;
  v_booked_at timestamptz;
  v_booked_by uuid;
  v_recorded uuid[];
  v_root uuid;
  v_verdict text;
  v_live uuid;
  v_released uuid;
  v_storno uuid;
  v_released_ids uuid[];
  v_now_recorded uuid[];
  v_label text;
  v_actor_type text;
  v_actor_label text;
BEGIN
  IF p_entry_id IS NULL THEN
    RAISE EXCEPTION 'link_spend_item_to_entry: name the verifikat' USING ERRCODE = '22004';
  END IF;
  -- The doors establish a writing member; held here too, as the server writes.
  IF p_user_id IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.company_members cm
     WHERE cm.company_id = p_company_id
       AND cm.user_id = p_user_id
       AND cm.role IN ('owner', 'admin', 'member')
  ) THEN
    RAISE EXCEPTION 'link_spend_item_to_entry: the person may not write in the company' USING ERRCODE = '42501';
  END IF;

  SELECT i.id, i.raw_sha256, i.journal_entry_id, i.booked_at, i.booked_by, i.released_entry_ids
    INTO v_item_id, v_raw_sha256, v_current, v_booked_at, v_booked_by, v_recorded
    FROM public.spend_items i
   WHERE i.id = p_item_id AND i.company_id = p_company_id
     FOR UPDATE;
  IF v_item_id IS NULL THEN
    RETURN QUERY SELECT 'item_not_found'::text, NULL::uuid, NULL::uuid;
    RETURN;
  END IF;
  -- The expense the person saw: the same version, linked the same way.
  IF (p_expected_raw_sha256 IS NOT NULL AND v_raw_sha256 IS DISTINCT FROM p_expected_raw_sha256)
     OR v_current IS DISTINCT FROM p_current_entry_id THEN
    RETURN QUERY SELECT 'changed'::text, NULL::uuid, NULL::uuid;
    RETURN;
  END IF;

  -- Links into one rättelse chain take turns: the chain's first verifikat is
  -- held for this transaction, so two expenses never both read it as free.
  SELECT r.root_id INTO v_root FROM public.spend_item_link_chain_root(p_company_id, p_entry_id) r;
  PERFORM 1
     FROM public.journal_entries je
    WHERE je.company_id = p_company_id
      AND je.id = v_root
      FOR NO KEY UPDATE;
  -- Every verifikat that books or booked the expense, and the one it is
  -- linked to, hold still until this commits: none is reversed, and no
  -- storno is deleted, between the rules and the write.
  PERFORM 1
     FROM public.journal_entries je
    WHERE je.company_id = p_company_id
      AND (je.id IN (p_entry_id, v_current)
           OR je.id = ANY (v_recorded)
           OR (je.source_type = 'spend_item' AND je.source_id = p_item_id))
      FOR SHARE;

  SELECT v.verdict, v.current_entry_id, v.released_entry_id, v.storno_entry_id, v.released_entry_ids
    INTO v_verdict, v_live, v_released, v_storno, v_released_ids
    FROM public.spend_item_link_verdict(p_company_id, p_item_id, p_entry_id) v;
  IF v_verdict IS DISTINCT FROM 'ok' THEN
    RETURN QUERY SELECT coalesce(v_verdict, 'item_not_found'), NULL::uuid, NULL::uuid;
    RETURN;
  END IF;

  -- Every verifikat a plain storno released stays recorded once the link
  -- moves off it: the ones recorded before, then the new ones.
  v_now_recorded := v_recorded || ARRAY(
    SELECT r.id
      FROM unnest(coalesce(v_released_ids, '{}'::uuid[])) WITH ORDINALITY AS r(id, n)
     WHERE r.id <> ALL (v_recorded)
     ORDER BY r.n
  );

  BEGIN
    -- The claim a failed booking left on a cancelled draft goes first.
    IF v_current IS NOT NULL AND v_live IS NULL THEN
      UPDATE public.spend_items SET journal_entry_id = NULL WHERE id = p_item_id;
    END IF;
    -- spend_items_freeze_booked lets a released link move, and the releases
    -- be recorded, for this update only.
    PERFORM set_config('gnubok.spend_item_link', p_item_id::text, true);
    UPDATE public.spend_items
       SET journal_entry_id = p_entry_id,
           booked_at = now(),
           booked_by = p_user_id,
           released_entry_ids = v_now_recorded
     WHERE id = p_item_id;
    PERFORM set_config('gnubok.spend_item_link', '', true);
  EXCEPTION WHEN unique_violation THEN
    PERFORM set_config('gnubok.spend_item_link', '', true);
    RETURN QUERY SELECT 'entry_taken'::text, NULL::uuid, NULL::uuid;
    RETURN;
  END;

  SELECT coalesce(je.voucher_series, '') || je.voucher_number::text
    INTO v_label
    FROM public.journal_entries je
   WHERE je.id = p_entry_id;

  -- WHO, as write_audit_log names it (20261031202000): the person, and the
  -- credential a service-role request acts through (an API key, the MCP
  -- server, a service account), else 'user'.
  SELECT r.actor_type, r.actor_label INTO v_actor_type, v_actor_label
    FROM public.service_request_actor() r;

  INSERT INTO public.audit_log
    (user_id, company_id, action, table_name, record_id, actor_id, old_state, new_state, description, actor_type, actor_label)
  VALUES (
    p_user_id,
    p_company_id,
    'UPDATE',
    'spend_items',
    p_item_id,
    p_user_id,
    jsonb_build_object(
      'journal_entry_id', v_current,
      'booked_at', v_booked_at,
      'booked_by', v_booked_by,
      'released_entry_ids', to_jsonb(v_recorded)
    ),
    jsonb_build_object(
      'journal_entry_id', p_entry_id,
      'booked_by', p_user_id,
      'link_basis', p_link_basis,
      'link_evidence', p_link_evidence,
      'released_entry_id', v_released,
      'storno_entry_id', v_storno,
      'released_entry_ids', to_jsonb(v_now_recorded)
    ),
    'Linked card expense ' || p_item_id || ' to verifikat ' || coalesce(v_label, p_entry_id::text) || ', booked by hand'
      || CASE WHEN v_released IS NOT NULL THEN ' after a storno of ' || v_released ELSE '' END,
    coalesce(v_actor_type, 'user'),
    CASE WHEN v_actor_type IS NULL THEN NULL ELSE v_actor_label END
  );

  RETURN QUERY SELECT 'linked'::text, v_released, v_storno;
END;
$function$;

CREATE OR REPLACE FUNCTION public.merge_user_accounts(p_token_hash text, p_into uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_req public.account_merges%ROWTYPE;
  v_state text;
  v_from uuid;
  r record;
  n int;
  v_companies int := 0;
  v_teams int := 0;
  v_employee_logins int := 0;
  v_skatteverket int := 0;
  v_mailboxes int := 0;
  v_whatsapp int := 0;
  v_attest int := 0;
  v_task_rules int := 0;
  v_conversations int := 0;
  v_agent_keys int := 0;
  v_outcome jsonb;
  auth_table text;
BEGIN
  SELECT * INTO v_req FROM public.account_merges WHERE token_hash = p_token_hash FOR UPDATE;
  IF v_req.id IS NULL THEN
    RAISE EXCEPTION 'merge_user_accounts: no such request' USING ERRCODE = 'P0002', DETAIL = 'not_found';
  END IF;

  SELECT s.state INTO v_state FROM public.account_merge_request_state(p_token_hash, p_into) s;
  IF v_state = 'wrong_account' THEN
    RAISE EXCEPTION 'merge_user_accounts: the request belongs to another login'
      USING ERRCODE = '42501', DETAIL = 'wrong_account';
  ELSIF v_state IS DISTINCT FROM 'ready' THEN
    RAISE EXCEPTION 'merge_user_accounts: the request cannot be merged (%)', v_state
      USING ERRCODE = '22023', DETAIL = v_state;
  END IF;

  v_from := v_req.from_user_id;

  -- 0. A limited admin whose other login is a member of the same team: the
  --    member's team-sourced rows that give more than the admin has on that
  --    client go before anything is copied. Kept, step 1 would hand them to
  --    the admin, or the role sync in step 2 make the member an admin there.
  --    A membership added directly on a client stays. The team rows are held
  --    first, so a limit set meanwhile waits for the merge.
  PERFORM 1 FROM public.team_members WHERE user_id IN (v_from, p_into) ORDER BY id FOR UPDATE;

  DELETE FROM public.company_members cm
   USING public.companies c, public.team_members weaker, public.team_members stronger
   WHERE c.id = cm.company_id
     AND weaker.team_id = c.team_id
     AND stronger.team_id = c.team_id
     AND ((weaker.user_id = v_from AND stronger.user_id = p_into)
       OR (weaker.user_id = p_into AND stronger.user_id = v_from))
     AND weaker.role = 'member'
     AND stronger.role = 'admin'
     AND NOT stronger.all_companies
     AND cm.user_id = weaker.user_id
     AND cm.source = 'team'
     AND NOT EXISTS (
       SELECT 1 FROM public.company_members reached
        WHERE reached.company_id = cm.company_id
          AND reached.user_id = stronger.user_id
          AND public.account_merge_company_role_rank(reached.role) >= public.account_merge_company_role_rank(cm.role)
     );

  -- 1. Company memberships, copied first: a team membership removed below
  --    takes its team-sourced company rows with it.
  FOR r IN SELECT * FROM public.company_members WHERE user_id = v_from LOOP
    -- The stronger role, and direct when either membership was: a direct
    -- membership outlives the team it came with, so it is never made one
    -- that leaves with the team.
    UPDATE public.company_members mine
       SET role = CASE
                    WHEN public.account_merge_company_role_rank(r.role) > public.account_merge_company_role_rank(mine.role)
                      THEN r.role
                    ELSE mine.role
                  END,
           source = CASE WHEN mine.source = 'direct' OR r.source = 'direct' THEN 'direct' ELSE 'team' END
     WHERE mine.company_id = r.company_id
       AND mine.user_id = p_into
       AND (
         public.account_merge_company_role_rank(r.role) > public.account_merge_company_role_rank(mine.role)
         OR (mine.source = 'team' AND r.source = 'direct')
       );
    IF NOT EXISTS (
      SELECT 1 FROM public.company_members mine WHERE mine.company_id = r.company_id AND mine.user_id = p_into
    ) THEN
      INSERT INTO public.company_members (company_id, user_id, role, invited_by, joined_at, source)
      VALUES (r.company_id, p_into, r.role, r.invited_by, r.joined_at, r.source);
      v_companies := v_companies + 1;
    END IF;
  END LOOP;

  -- 2. Team memberships: the stronger team role with its own reach, and every
  -- company if either had it in the same role. A limited admin's other login
  -- does not make them an admin of every company.
  FOR r IN SELECT * FROM public.team_members WHERE user_id = v_from LOOP
    IF EXISTS (SELECT 1 FROM public.team_members mine WHERE mine.team_id = r.team_id AND mine.user_id = p_into) THEN
      UPDATE public.team_members mine
         SET role = CASE
                      WHEN r.role = 'owner' OR mine.role = 'owner' THEN 'owner'
                      WHEN r.role = 'admin' OR mine.role = 'admin' THEN 'admin'
                      ELSE mine.role
                    END,
             all_companies = CASE
                      WHEN r.role = mine.role THEN mine.all_companies OR r.all_companies
                      WHEN r.role = 'owner' OR (r.role = 'admin' AND mine.role = 'member') THEN r.all_companies
                      ELSE mine.all_companies
                    END
       WHERE mine.team_id = r.team_id AND mine.user_id = p_into;
    ELSE
      INSERT INTO public.team_members (team_id, user_id, role, all_companies, joined_at)
      VALUES (r.team_id, p_into, r.role, r.all_companies, r.joined_at);
      v_teams := v_teams + 1;
    END IF;
  END LOOP;
  DELETE FROM public.team_members WHERE user_id = v_from;
  DELETE FROM public.company_members WHERE user_id = v_from;

  -- 3. The person's own connections.
  -- An employee login: the survivor's own for the same company wins.
  UPDATE public.employee_logins b
     SET revoked_at = now(), revoked_by = p_into
   WHERE b.user_id = v_from AND b.revoked_at IS NULL
     AND EXISTS (
       SELECT 1 FROM public.employee_logins mine
        WHERE mine.company_id = b.company_id AND mine.user_id = p_into AND mine.revoked_at IS NULL
     );
  UPDATE public.employee_logins SET user_id = p_into
   WHERE user_id = v_from AND revoked_at IS NULL;
  GET DIAGNOSTICS v_employee_logins = ROW_COUNT;

  -- Skatteverket tokens: one per login and company; the survivor's wins.
  UPDATE public.skatteverket_tokens b SET user_id = p_into
   WHERE b.user_id = v_from
     AND NOT EXISTS (
       SELECT 1 FROM public.skatteverket_tokens mine
        WHERE mine.user_id = p_into AND mine.company_id IS NOT DISTINCT FROM b.company_id
     );
  GET DIAGNOSTICS v_skatteverket = ROW_COUNT;
  DELETE FROM public.skatteverket_tokens WHERE user_id = v_from;

  UPDATE public.mail_connections SET connected_by = p_into WHERE connected_by = v_from;
  GET DIAGNOSTICS v_mailboxes = ROW_COUNT;

  -- The WhatsApp link: one live link per login; the survivor's wins.
  IF EXISTS (SELECT 1 FROM public.whatsapp_phone_links WHERE user_id = p_into AND revoked_at IS NULL) THEN
    UPDATE public.whatsapp_phone_links SET revoked_at = now()
     WHERE user_id = v_from AND revoked_at IS NULL;
  ELSE
    UPDATE public.whatsapp_phone_links SET user_id = p_into
     WHERE user_id = v_from AND revoked_at IS NULL;
    GET DIAGNOSTICS v_whatsapp = ROW_COUNT;
  END IF;
  DELETE FROM public.whatsapp_link_codes WHERE user_id = v_from;

  -- The remembered payment signer: one per login; the survivor's wins.
  IF EXISTS (SELECT 1 FROM public.payment_signers WHERE user_id = p_into) THEN
    DELETE FROM public.payment_signers WHERE user_id = v_from;
  ELSE
    UPDATE public.payment_signers SET user_id = p_into WHERE user_id = v_from;
  END IF;

  -- Attest limits (one per login, company and scope; the survivor's wins) and
  -- substitutes (a person never substitutes for themselves).
  UPDATE public.company_attest_limits b SET user_id = p_into
   WHERE b.user_id = v_from
     AND NOT EXISTS (
       SELECT 1 FROM public.company_attest_limits mine
        WHERE mine.company_id = b.company_id AND mine.user_id = p_into AND mine.scope = b.scope
     );
  GET DIAGNOSTICS n = ROW_COUNT;
  v_attest := n;
  DELETE FROM public.company_attest_limits WHERE user_id = v_from;
  DELETE FROM public.company_attest_substitutes
   WHERE (user_id = v_from AND substitute_user_id = p_into)
      OR (user_id = p_into AND substitute_user_id = v_from);
  UPDATE public.company_attest_substitutes SET user_id = p_into WHERE user_id = v_from;
  GET DIAGNOSTICS n = ROW_COUNT;
  v_attest := v_attest + n;
  UPDATE public.company_attest_substitutes SET substitute_user_id = p_into WHERE substitute_user_id = v_from;
  GET DIAGNOSTICS n = ROW_COUNT;
  v_attest := v_attest + n;

  -- Task rules in force follow the person where the survivor may own them
  -- (byra_task_rules_guard: a team member who can write for the client); the
  -- rest are left without an owner, which the task list shows. An ended rule
  -- takes no change and keeps its history.
  UPDATE public.byra_task_rules b SET assignee_user_id = p_into
   WHERE b.assignee_user_id = v_from
     AND b.ended_on IS NULL
     AND EXISTS (
       SELECT 1
         FROM public.team_members tm
         JOIN public.company_members cm
           ON cm.user_id = tm.user_id AND cm.company_id = b.company_id AND cm.role IN ('owner', 'admin', 'member')
        WHERE tm.team_id = b.team_id AND tm.user_id = p_into
     );
  GET DIAGNOSTICS v_task_rules = ROW_COUNT;
  UPDATE public.byra_task_rules SET assignee_user_id = NULL
   WHERE assignee_user_id = v_from AND ended_on IS NULL;

  UPDATE public.agent_conversations SET user_id = p_into WHERE user_id = v_from;
  GET DIAGNOSTICS v_conversations = ROW_COUNT;
  UPDATE public.chat_sessions SET user_id = p_into WHERE user_id = v_from;
  GET DIAGNOSTICS n = ROW_COUNT;
  v_conversations := v_conversations + n;
  UPDATE public.chat_messages SET user_id = p_into WHERE user_id = v_from;
  UPDATE public.company_formations SET user_id = p_into WHERE user_id = v_from;

  -- 4. Agent connections stop: their sponsor is fixed.
  UPDATE public.api_keys SET revoked_at = now() WHERE user_id = v_from AND revoked_at IS NULL;
  GET DIAGNOSTICS v_agent_keys = ROW_COUNT;
  UPDATE public.agent_identities SET revoked_at = now()
   WHERE sponsor_user_id = v_from AND revoked_at IS NULL;
  DELETE FROM public.oauth_client_registrations WHERE user_id = v_from;
  DELETE FROM public.oauth_flows WHERE user_id = v_from;
  DELETE FROM public.provider_otc WHERE user_id = v_from;

  -- 5. The other login's own state, and every way to sign in with it.
  DELETE FROM public.user_preferences      WHERE user_id = v_from;
  DELETE FROM public.notification_settings WHERE user_id = v_from;
  DELETE FROM public.notification_log      WHERE user_id = v_from;
  DELETE FROM public.push_subscriptions    WHERE user_id = v_from;
  DELETE FROM public.notice_dismissals     WHERE user_id = v_from;
  DELETE FROM public.email_change_requests WHERE user_id = v_from;
  DELETE FROM public.idempotency_keys      WHERE user_id = v_from;
  DELETE FROM public.mcp_tasks             WHERE user_id = v_from;
  DELETE FROM public.agent_rate_counters   WHERE user_id = v_from;
  DELETE FROM public.sandbox_seed_attempts WHERE user_id = v_from;

  IF to_regclass('auth.refresh_tokens') IS NOT NULL THEN
    EXECUTE 'DELETE FROM auth.refresh_tokens WHERE user_id = $1' USING v_from::text;
  END IF;
  FOREACH auth_table IN ARRAY ARRAY[
    'auth.sessions', 'auth.mfa_factors', 'auth.flow_state', 'auth.one_time_tokens', 'auth.identities'
  ] LOOP
    IF to_regclass(auth_table) IS NOT NULL THEN
      EXECUTE format('DELETE FROM %s WHERE user_id = $1', auth_table) USING v_from;
    END IF;
  END LOOP;

  -- Open invitations the login sent are the surviving one's from here on: a
  -- limit set on the person takes back what they sent, and finds it by sender.
  UPDATE public.team_invitations SET invited_by = p_into WHERE invited_by = v_from AND status = 'pending';
  UPDATE public.company_invitations SET invited_by = p_into WHERE invited_by = v_from AND status = 'pending';

  -- The address is freed, without the team role the signup list promises it
  -- (join_byra_teams_on_confirmed_email); the name stays with the history the
  -- login made.
  UPDATE public.brand_signup_allowlist a SET team_role = NULL
    FROM auth.users u
   WHERE u.id = v_from AND a.email = lower(u.email) AND a.team_role IS NOT NULL;
  UPDATE public.profiles SET email = NULL, updated_at = now() WHERE id = v_from;
  UPDATE auth.users
     SET email             = NULL,
         email_change      = '',
         raw_app_meta_data = coalesce(raw_app_meta_data, '{}'::jsonb) - 'has_password'
   WHERE id = v_from;

  -- 6. The record, and no request left open on either login.
  v_outcome := jsonb_build_object(
    'companies', v_companies,
    'teams', v_teams,
    'employee_logins', v_employee_logins,
    'skatteverket_tokens', v_skatteverket,
    'mailboxes', v_mailboxes,
    'whatsapp', v_whatsapp,
    'attest', v_attest,
    'task_rules', v_task_rules,
    'conversations', v_conversations,
    'agent_keys_revoked', v_agent_keys
  );

  UPDATE public.account_merges
     SET status = 'merged', merged_at = now(), outcome = v_outcome, from_email = NULL
   WHERE id = v_req.id;
  UPDATE public.account_merges
     SET status = 'superseded', from_email = NULL
   WHERE status = 'pending' AND (from_user_id IN (v_from, p_into) OR into_user_id = v_from);

  RETURN v_outcome || jsonb_build_object('from_user_id', v_from, 'from_email', v_req.from_email);
END;
$function$;

CREATE OR REPLACE FUNCTION public.book_counterparty_setoff(p_company_id uuid, p_setoff_id uuid, p_invoice_id uuid, p_supplier_invoice_id uuid, p_amount numeric, p_setoff_date date, p_note text DEFAULT NULL::text, p_user_id uuid DEFAULT NULL::uuid, p_actor_type text DEFAULT NULL::text, p_actor_label text DEFAULT NULL::text, p_event_ids uuid[] DEFAULT NULL::uuid[], p_event_mode text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_caller uuid;
  v_inv RECORD;
  v_si RECORD;
  v_inv_party uuid;
  v_si_party uuid;
  v_inv_remaining numeric;
  v_si_remaining numeric;
  v_ore numeric;
  v_inv_applied numeric;
  v_carried jsonb;            -- document_carried_sek for the customer invoice
  v_booked_ore numeric := 0;  -- öresavrundning its issue verifikat booked (bookedOreRounding)
  v_receivable_cleared numeric; -- what the set-off credits 151x
  v_receivable text;
  v_payable text;
  v_fiscal_period_id uuid;
  v_period_is_closed boolean;
  v_period_locked_at timestamptz;
  v_lock_date date;
  v_series_raw text;
  v_series text := 'A';
  v_entry_id uuid := gen_random_uuid();
  v_voucher_number int;
  v_inv_number text;
  v_si_number text;
  v_counterparty text;
  v_description text;
  v_inv_dims jsonb;
  v_si_dims jsonb;
  v_inv_new_paid numeric;
  v_inv_new_remaining numeric;
  v_inv_new_status text;
  v_si_new_paid numeric;
  v_si_new_remaining numeric;
  v_si_new_status text;
  v_inv_payment_id uuid;
  v_si_payment_id uuid;
  v_paid_at timestamptz;
  v_now timestamptz := now();
  v_today date := (now() AT TIME ZONE 'Europe/Stockholm')::date;
  v_note text := NULLIF(btrim(COALESCE(p_note, '')), '');
BEGIN
  IF auth.role() = 'service_role' THEN
    v_caller := COALESCE(p_user_id, auth.uid());
  ELSE
    v_caller := auth.uid();
  END IF;
  IF v_caller IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.company_members m
    WHERE m.company_id = p_company_id AND m.user_id = v_caller AND m.role IN ('owner', 'admin', 'member', 'invoicer')
  ) THEN
    RETURN jsonb_build_object('ok', false, 'code', 'SETOFF_FORBIDDEN');
  END IF;

  IF p_setoff_id IS NULL OR p_invoice_id IS NULL OR p_supplier_invoice_id IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'code', 'SETOFF_INVALID_REQUEST');
  END IF;
  IF p_amount IS NULL OR p_amount <= 0 OR p_amount <> round(p_amount, 2) THEN
    RETURN jsonb_build_object('ok', false, 'code', 'SETOFF_INVALID_AMOUNT',
      'details', jsonb_build_object('amount', p_amount));
  END IF;
  IF v_note IS NOT NULL AND length(v_note) > 500 THEN
    RETURN jsonb_build_object('ok', false, 'code', 'SETOFF_INVALID_REQUEST',
      'details', jsonb_build_object('field', 'note'));
  END IF;

  -- The invoice first, then the supplier invoice: every caller locks in this order.
  SELECT * INTO v_inv FROM public.invoices
    WHERE id = p_invoice_id AND company_id = p_company_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'code', 'SETOFF_INVOICE_NOT_FOUND',
      'details', jsonb_build_object('invoice_id', p_invoice_id));
  END IF;
  SELECT * INTO v_si FROM public.supplier_invoices
    WHERE id = p_supplier_invoice_id AND company_id = p_company_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'code', 'SETOFF_SUPPLIER_INVOICE_NOT_FOUND',
      'details', jsonb_build_object('supplier_invoice_id', p_supplier_invoice_id));
  END IF;

  IF COALESCE(v_inv.document_type, 'invoice') <> 'invoice' OR v_inv.credited_invoice_id IS NOT NULL THEN
    RETURN jsonb_build_object('ok', false, 'code', 'SETOFF_INVOICE_NOT_ELIGIBLE',
      'details', jsonb_build_object('invoice_id', p_invoice_id, 'document_type', v_inv.document_type));
  END IF;
  IF COALESCE(v_si.is_credit_note, false) THEN
    RETURN jsonb_build_object('ok', false, 'code', 'SETOFF_SUPPLIER_INVOICE_NOT_ELIGIBLE',
      'details', jsonb_build_object('supplier_invoice_id', p_supplier_invoice_id));
  END IF;
  IF v_inv.status NOT IN ('sent', 'overdue', 'partially_paid') THEN
    RETURN jsonb_build_object('ok', false, 'code', 'SETOFF_INVOICE_NOT_OPEN',
      'details', jsonb_build_object('invoice_id', p_invoice_id, 'status', v_inv.status));
  END IF;
  IF v_si.status NOT IN ('registered', 'approved', 'overdue', 'partially_paid') THEN
    RETURN jsonb_build_object('ok', false, 'code', 'SETOFF_SUPPLIER_INVOICE_NOT_OPEN',
      'details', jsonb_build_object('supplier_invoice_id', p_supplier_invoice_id, 'status', v_si.status));
  END IF;
  IF COALESCE(v_inv.currency, 'SEK') <> 'SEK' OR COALESCE(v_si.currency, 'SEK') <> 'SEK' THEN
    RETURN jsonb_build_object('ok', false, 'code', 'SETOFF_CURRENCY_UNSUPPORTED',
      'details', jsonb_build_object('invoice_currency', v_inv.currency, 'supplier_invoice_currency', v_si.currency));
  END IF;
  IF COALESCE(v_inv.deduction_total, 0) > 0 THEN
    RETURN jsonb_build_object('ok', false, 'code', 'SETOFF_DEDUCTION_UNSUPPORTED',
      'details', jsonb_build_object('invoice_id', p_invoice_id));
  END IF;
  IF v_inv.journal_entry_id IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'code', 'SETOFF_INVOICE_NOT_BOOKED',
      'details', jsonb_build_object('side', 'customer', 'invoice_id', p_invoice_id));
  END IF;
  IF v_si.registration_journal_entry_id IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'code', 'SETOFF_INVOICE_NOT_BOOKED',
      'details', jsonb_build_object('side', 'supplier', 'supplier_invoice_id', p_supplier_invoice_id));
  END IF;

  SELECT public.canonical_party_id(c.party_id) INTO v_inv_party
    FROM public.customers c WHERE c.id = v_inv.customer_id AND c.company_id = p_company_id;
  SELECT public.canonical_party_id(s.party_id) INTO v_si_party
    FROM public.suppliers s WHERE s.id = v_si.supplier_id AND s.company_id = p_company_id;
  IF v_inv_party IS NULL OR v_si_party IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'code', 'SETOFF_NO_PARTY',
      'details', jsonb_build_object('customer_party', v_inv_party IS NOT NULL, 'supplier_party', v_si_party IS NOT NULL));
  END IF;
  IF v_inv_party <> v_si_party THEN
    RETURN jsonb_build_object('ok', false, 'code', 'SETOFF_PARTY_MISMATCH');
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.collection_cases cc
    WHERE cc.company_id = p_company_id AND cc.invoice_id = p_invoice_id AND cc.is_open
  ) THEN
    RETURN jsonb_build_object('ok', false, 'code', 'SETOFF_COLLECTION_OPEN',
      'details', jsonb_build_object('invoice_id', p_invoice_id));
  END IF;

  -- A payment the bank may still carry out for the full amount: entered at
  -- the bank, in a payment file not cancelled, or in an open payment order
  -- (isOpenPaymentOrder, lib/payments/orders/status.ts).
  IF v_si.bank_entered_at IS NOT NULL
     OR EXISTS (
       SELECT 1
         FROM public.supplier_payment_batch_items bi
         JOIN public.supplier_payment_batches b ON b.id = bi.batch_id AND b.company_id = bi.company_id
        WHERE bi.company_id = p_company_id
          AND bi.supplier_invoice_id = p_supplier_invoice_id
          AND b.status = 'created'
     )
     OR EXISTS (
       SELECT 1 FROM public.payment_orders po
        WHERE po.company_id = p_company_id
          AND po.supplier_invoice_id = p_supplier_invoice_id
          AND (po.status IN ('draft', 'approved', 'submitted', 'awaiting_signature', 'awaiting_second_signer', 'accepted')
               OR (po.status = 'executed' AND po.supplier_invoice_payment_id IS NULL))
     ) THEN
    RETURN jsonb_build_object('ok', false, 'code', 'SETOFF_PAYMENT_IN_FLIGHT',
      'details', jsonb_build_object('supplier_invoice_id', p_supplier_invoice_id));
  END IF;

  v_inv_remaining := round(COALESCE(v_inv.remaining_amount, v_inv.total), 2);
  v_si_remaining := round(COALESCE(v_si.remaining_amount, v_si.total), 2);
  -- crm#1644: a set-off within a krona of what the customer invoice still
  -- owes settles it in full and 3740 carries the gap (öresavrundning), the
  -- rule of match_batch_allocate and planSetoff (oreSettlementResidual). Both
  -- invoices are SEK here. The supplier side stays exact: its rounding is an
  -- item inside its total.
  v_ore := public.ore_settlement_residual(v_inv_remaining, p_amount);
  v_inv_applied := CASE WHEN v_ore <> 0 THEN v_inv_remaining ELSE p_amount END;
  IF (p_amount > v_inv_remaining AND v_ore = 0) OR p_amount > v_si_remaining THEN
    RETURN jsonb_build_object('ok', false, 'code', 'SETOFF_AMOUNT_EXCEEDS_REMAINING',
      'details', jsonb_build_object('amount', p_amount,
        'invoice_remaining', v_inv_remaining, 'supplier_invoice_remaining', v_si_remaining));
  END IF;
  -- The öresavrundning the invoice's own verifikat already booked (1510 at
  -- the rounded "Att betala", the öre on 3740): the remainder less what 1510
  -- carries, inside the öre band, else 0 (bookedOreRounding over
  -- carriedSekOf, the rule match_batch_allocate reads since 20261119090000).
  -- Read only on a set-off that settles the invoice in full and has öre in
  -- its remainder or its total (hasOreToRound, 20261127121500): the total
  -- too, since a part set-off or payment can leave whole kronor open while
  -- 151x still carries the issue's öre. 151x then gives up what it carries and
  -- 3740 takes only the rest of the öre, so the rounding is not booked twice
  -- and 151x ends at zero; a part set-off clears its own kronor. The invoice
  -- still settles its whole remainder (v_inv_applied).
  IF (v_ore <> 0 OR p_amount = v_inv_remaining)
     AND v_inv_remaining > 0.005
     AND (v_inv_remaining <> trunc(v_inv_remaining)
          OR round(COALESCE(v_inv.total, 0), 2) <> trunc(round(COALESCE(v_inv.total, 0), 2))) THEN
    v_carried := public.document_carried_sek(p_company_id, 'customer', p_invoice_id);
    IF (v_carried ->> 'ok')::boolean THEN
      v_booked_ore := public.ore_settlement_residual(v_inv_remaining, (v_carried ->> 'sek')::numeric);
    END IF;
  END IF;
  v_receivable_cleared := round(v_inv_applied - v_booked_ore, 2);
  v_ore := round(v_ore - v_booked_ore, 2);

  IF p_setoff_date IS NULL OR p_setoff_date > v_today THEN
    RETURN jsonb_build_object('ok', false, 'code', 'SETOFF_DATE_INVALID',
      'details', jsonb_build_object('reason', 'future', 'setoff_date', p_setoff_date));
  END IF;
  IF p_setoff_date < v_inv.invoice_date OR p_setoff_date < v_si.invoice_date THEN
    RETURN jsonb_build_object('ok', false, 'code', 'SETOFF_DATE_INVALID',
      'details', jsonb_build_object('reason', 'before_invoice', 'setoff_date', p_setoff_date));
  END IF;

  SELECT fp.id, fp.is_closed, fp.locked_at INTO v_fiscal_period_id, v_period_is_closed, v_period_locked_at
    FROM public.fiscal_periods fp
   WHERE fp.company_id = p_company_id AND p_setoff_date BETWEEN fp.period_start AND fp.period_end
   ORDER BY fp.period_start DESC LIMIT 1;
  IF v_fiscal_period_id IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'code', 'SETOFF_NO_FISCAL_PERIOD',
      'details', jsonb_build_object('setoff_date', p_setoff_date));
  END IF;
  SELECT cs.bookkeeping_locked_through INTO v_lock_date
    FROM public.company_settings cs WHERE cs.company_id = p_company_id;
  IF v_period_is_closed OR v_period_locked_at IS NOT NULL
     OR (v_lock_date IS NOT NULL AND p_setoff_date <= v_lock_date) THEN
    RETURN jsonb_build_object('ok', false, 'code', 'SETOFF_PERIOD_LOCKED',
      'details', jsonb_build_object('setoff_date', p_setoff_date, 'fiscal_period_id', v_fiscal_period_id,
        'locked_through', v_lock_date));
  END IF;

  SELECT l.account_number INTO v_receivable
    FROM public.journal_entry_lines l
    JOIN public.journal_entries je ON je.id = l.journal_entry_id
   WHERE je.id = v_inv.journal_entry_id
     AND je.company_id = p_company_id
     AND je.status = 'posted'
     AND l.account_number ~ '^151[0-9]$'
     AND l.account_number NOT IN ('1513', '1519')
     AND l.debit_amount > 0
   ORDER BY l.debit_amount DESC, l.account_number
   LIMIT 1;
  IF v_receivable IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'code', 'SETOFF_LEDGER_MISMATCH',
      'details', jsonb_build_object('side', 'customer', 'journal_entry_id', v_inv.journal_entry_id));
  END IF;
  SELECT l.account_number INTO v_payable
    FROM public.journal_entry_lines l
    JOIN public.journal_entries je ON je.id = l.journal_entry_id
   WHERE je.id = v_si.registration_journal_entry_id
     AND je.company_id = p_company_id
     AND je.status = 'posted'
     AND l.account_number ~ '^244[0-9]$'
     AND l.credit_amount > 0
   ORDER BY l.credit_amount DESC, l.account_number
   LIMIT 1;
  IF v_payable IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'code', 'SETOFF_LEDGER_MISMATCH',
      'details', jsonb_build_object('side', 'supplier', 'journal_entry_id', v_si.registration_journal_entry_id));
  END IF;

  -- Voucher series: the company's default for counterparty_setoff, 'A' when
  -- there is no settings row, no key or no single A-Z letter (the rule of
  -- resolveDefaultSeriesForSource, lib/bookkeeping/voucher-series-resolver.ts).
  SELECT cs.default_voucher_series_per_source_type ->> 'counterparty_setoff'
    INTO v_series_raw
    FROM public.company_settings cs
   WHERE cs.company_id = p_company_id;
  IF v_series_raw ~ '^[A-Z]$' THEN
    v_series := v_series_raw;
  END IF;

  -- The numbers shown everywhere: a self-billed sale has no own number, so its
  -- external_invoice_number (invoiceDisplayNumber, lib/invoices/display.ts);
  -- a supplier invoice without a printed number is named by its löpnummer.
  v_inv_number := COALESCE(NULLIF(v_inv.invoice_number, ''), NULLIF(v_inv.external_invoice_number, ''), '');
  v_si_number := COALESCE(NULLIF(v_si.supplier_invoice_number, ''), 'ankomstnr ' || v_si.arrival_number::text);
  SELECT c.name INTO v_counterparty FROM public.customers c WHERE c.id = v_inv.customer_id;
  v_description := left(
    'Kvittning kundfaktura ' || v_inv_number || ' mot leverantörsfaktura ' || v_si_number
      || COALESCE(', ' || NULLIF(v_counterparty, ''), ''),
    500);
  v_inv_dims := public.coerce_dimensions_bag(v_inv.default_dimensions);
  v_si_dims := public.coerce_dimensions_bag(v_si.default_dimensions);

  INSERT INTO public.journal_entries
    (id, user_id, company_id, fiscal_period_id, voucher_number, voucher_series,
     entry_date, description, source_type, source_id, status)
  VALUES
    (v_entry_id, v_caller, p_company_id, v_fiscal_period_id, 0, v_series,
     p_setoff_date, v_description, 'counterparty_setoff', p_setoff_id, 'draft');

  -- The posting port's counterparty.set_off event, linked to the draft
  -- before commit_journal_entry draws its number (20261018210000).
  PERFORM public.link_business_events_to_draft(
    p_company_id, v_entry_id, p_event_ids, 'produced', p_event_mode);

  INSERT INTO public.journal_entry_lines
    (journal_entry_id, account_number, debit_amount, credit_amount, currency,
     sort_order, line_description, dimensions)
  VALUES
    (v_entry_id, v_payable, p_amount, 0, 'SEK', 0,
     left('Leverantörsfaktura ' || v_si_number, 200), v_si_dims),
    (v_entry_id, v_receivable, 0, v_receivable_cleared, 'SEK', 1,
     left('Kundfaktura ' || v_inv_number, 200), v_inv_dims);
  -- Set off less than owed = Dr 3740 (förlust), more = Cr 3740 (vinst), the
  -- customer polarity of oreRoundingLine; 3740 carries no VAT.
  IF v_ore <> 0 THEN
    INSERT INTO public.journal_entry_lines
      (journal_entry_id, account_number, debit_amount, credit_amount, currency,
       sort_order, line_description, dimensions)
    VALUES
      (v_entry_id, '3740', GREATEST(v_ore, 0), GREATEST(-v_ore, 0), 'SEK', 2,
       'Öresavrundning', v_inv_dims);
  END IF;

  -- WHO: the actor the application door passes (commitCounterpartySetoff),
  -- stamped by commit_journal_entry like any other commit.
  SELECT voucher_number INTO v_voucher_number
    FROM public.commit_journal_entry(p_company_id, v_entry_id, NULL, NULL, p_actor_type, p_actor_label);

  v_paid_at := (p_setoff_date::timestamp + interval '12 hours') AT TIME ZONE 'UTC';

  v_inv_new_paid := round(COALESCE(v_inv.paid_amount, 0) + v_inv_applied, 2);
  v_inv_new_remaining := GREATEST(0, round(v_inv_remaining - v_inv_applied, 2));
  v_inv_new_status := CASE WHEN v_inv_new_remaining <= 0 THEN 'paid' ELSE 'partially_paid' END;
  UPDATE public.invoices SET
      status = v_inv_new_status,
      paid_at = CASE WHEN v_inv_new_status = 'paid' THEN v_paid_at ELSE paid_at END,
      paid_amount = v_inv_new_paid,
      remaining_amount = v_inv_new_remaining,
      updated_at = v_now
    WHERE id = p_invoice_id AND company_id = p_company_id;

  INSERT INTO public.invoice_payments
    (user_id, company_id, invoice_id, payment_date, amount, currency, exchange_rate,
     journal_entry_id, transaction_id, source, notes, link_basis, link_evidence)
  VALUES
    (v_caller, p_company_id, p_invoice_id, p_setoff_date, v_inv_applied, 'SEK', v_inv.exchange_rate,
     v_entry_id, NULL, 'setoff', left('Kvittning mot leverantörsfaktura ' || v_si_number, 500),
     public.resolve_link_basis('user_created', p_actor_type), NULL)
  RETURNING id INTO v_inv_payment_id;

  v_si_new_paid := round(COALESCE(v_si.paid_amount, 0) + p_amount, 2);
  v_si_new_remaining := GREATEST(0, round(v_si_remaining - p_amount, 2));
  v_si_new_status := CASE WHEN v_si_new_remaining <= 0 THEN 'paid' ELSE 'partially_paid' END;
  UPDATE public.supplier_invoices SET
      status = v_si_new_status,
      paid_at = CASE WHEN v_si_new_status = 'paid' THEN v_paid_at ELSE paid_at END,
      paid_amount = v_si_new_paid,
      remaining_amount = v_si_new_remaining,
      payment_journal_entry_id = v_entry_id,
      updated_at = v_now
    WHERE id = p_supplier_invoice_id AND company_id = p_company_id;

  INSERT INTO public.supplier_invoice_payments
    (user_id, company_id, supplier_invoice_id, payment_date, amount, currency, exchange_rate,
     journal_entry_id, transaction_id, notes, link_basis, link_evidence)
  VALUES
    (v_caller, p_company_id, p_supplier_invoice_id, p_setoff_date, p_amount, 'SEK', v_si.exchange_rate,
     v_entry_id, NULL, left('Kvittning mot kundfaktura ' || v_inv_number, 500),
     public.resolve_link_basis('user_created', p_actor_type), NULL)
  RETURNING id INTO v_si_payment_id;

  INSERT INTO public.counterparty_setoffs
    (id, company_id, user_id, party_id, invoice_id, supplier_invoice_id, amount, currency,
     setoff_date, journal_entry_id, invoice_payment_id, supplier_invoice_payment_id, note)
  VALUES
    (p_setoff_id, p_company_id, v_caller, v_inv_party, p_invoice_id, p_supplier_invoice_id, p_amount, 'SEK',
     p_setoff_date, v_entry_id, v_inv_payment_id, v_si_payment_id, v_note);

  RETURN jsonb_build_object(
    'ok', true,
    'setoff_id', p_setoff_id,
    'journal_entry_id', v_entry_id,
    'voucher_series', v_series,
    'voucher_number', v_voucher_number,
    'party_id', v_inv_party,
    'amount', p_amount,
    'ore_rounding', v_ore,
    'receivable_account', v_receivable,
    'payable_account', v_payable,
    'invoice', jsonb_build_object(
      'invoice_id', p_invoice_id, 'payment_id', v_inv_payment_id, 'status', v_inv_new_status,
      'paid_amount', v_inv_new_paid, 'remaining_amount', v_inv_new_remaining),
    'supplier_invoice', jsonb_build_object(
      'supplier_invoice_id', p_supplier_invoice_id, 'payment_id', v_si_payment_id, 'status', v_si_new_status,
      'paid_amount', v_si_new_paid, 'remaining_amount', v_si_new_remaining)
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.reverse_counterparty_setoff(p_company_id uuid, p_setoff_id uuid, p_storno_entry_id uuid, p_user_id uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_caller uuid;
  v_row public.counterparty_setoffs%ROWTYPE;
  v_storno RECORD;
  v_inv RECORD;
  v_si RECORD;
  v_inv_applied numeric;
  v_inv_new_paid numeric;
  v_inv_new_remaining numeric;
  v_inv_new_status text;
  v_si_new_paid numeric;
  v_si_new_remaining numeric;
  v_si_new_status text;
  v_today date := (now() AT TIME ZONE 'Europe/Stockholm')::date;
BEGIN
  IF auth.role() = 'service_role' THEN
    v_caller := COALESCE(p_user_id, auth.uid());
  ELSE
    v_caller := auth.uid();
  END IF;
  IF v_caller IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.company_members m
    WHERE m.company_id = p_company_id AND m.user_id = v_caller AND m.role IN ('owner', 'admin', 'member', 'invoicer')
  ) THEN
    RETURN jsonb_build_object('ok', false, 'code', 'SETOFF_FORBIDDEN');
  END IF;

  SELECT * INTO v_row FROM public.counterparty_setoffs
    WHERE id = p_setoff_id AND company_id = p_company_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'code', 'SETOFF_NOT_FOUND');
  END IF;
  IF v_row.status <> 'booked' THEN
    RETURN jsonb_build_object('ok', false, 'code', 'SETOFF_ALREADY_REVERSED');
  END IF;

  SELECT je.id, je.source_type, je.status, je.reverses_id INTO v_storno
    FROM public.journal_entries je
   WHERE je.id = p_storno_entry_id AND je.company_id = p_company_id;
  IF NOT FOUND OR v_storno.source_type <> 'storno' OR v_storno.status <> 'posted'
     OR v_storno.reverses_id IS DISTINCT FROM v_row.journal_entry_id THEN
    RETURN jsonb_build_object('ok', false, 'code', 'SETOFF_STORNO_MISMATCH');
  END IF;

  -- Same lock order as book_counterparty_setoff: the invoice first.
  SELECT * INTO v_inv FROM public.invoices
    WHERE id = v_row.invoice_id AND company_id = p_company_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'code', 'SETOFF_REVERSAL_BLOCKED',
      'details', jsonb_build_object('reason', 'invoice_missing'));
  END IF;
  SELECT * INTO v_si FROM public.supplier_invoices
    WHERE id = v_row.supplier_invoice_id AND company_id = p_company_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'code', 'SETOFF_REVERSAL_BLOCKED',
      'details', jsonb_build_object('reason', 'supplier_invoice_missing'));
  END IF;
  -- What the set-off cleared off the customer invoice: its payment row, which
  -- includes an öresavrundning the set-off absorbed (crm#1644).
  SELECT p.amount INTO v_inv_applied FROM public.invoice_payments p
   WHERE p.id = v_row.invoice_payment_id AND p.company_id = p_company_id;
  v_inv_applied := COALESCE(v_inv_applied, v_row.amount);

  IF v_inv.status IN ('written_off', 'credited', 'cancelled', 'draft')
     OR v_si.status IN ('credited', 'reversed')
     OR COALESCE(v_inv.paid_amount, 0) < v_inv_applied
     OR COALESCE(v_si.paid_amount, 0) < v_row.amount THEN
    RETURN jsonb_build_object('ok', false, 'code', 'SETOFF_REVERSAL_BLOCKED',
      'details', jsonb_build_object('invoice_status', v_inv.status, 'supplier_invoice_status', v_si.status));
  END IF;

  v_inv_new_paid := round(COALESCE(v_inv.paid_amount, 0) - v_inv_applied, 2);
  v_inv_new_remaining := round(COALESCE(v_inv.remaining_amount, 0) + v_inv_applied, 2);
  v_inv_new_status := CASE
    WHEN v_inv_new_paid > 0 THEN 'partially_paid'
    WHEN v_inv.due_date IS NOT NULL AND v_inv.due_date < v_today THEN 'overdue'
    ELSE 'sent'
  END;
  UPDATE public.invoices SET
      status = v_inv_new_status,
      paid_at = NULL,
      paid_amount = v_inv_new_paid,
      remaining_amount = v_inv_new_remaining,
      updated_at = now()
    WHERE id = v_row.invoice_id AND company_id = p_company_id;

  v_si_new_paid := round(COALESCE(v_si.paid_amount, 0) - v_row.amount, 2);
  v_si_new_remaining := round(COALESCE(v_si.remaining_amount, 0) + v_row.amount, 2);
  v_si_new_status := CASE
    WHEN v_si_new_paid > 0 THEN 'partially_paid'
    WHEN v_si.due_date IS NOT NULL AND v_si.due_date < v_today THEN 'overdue'
    WHEN v_si.approved_at IS NOT NULL THEN 'approved'
    ELSE 'registered'
  END;
  UPDATE public.supplier_invoices SET
      status = v_si_new_status,
      paid_at = NULL,
      paid_amount = v_si_new_paid,
      remaining_amount = v_si_new_remaining,
      payment_journal_entry_id = CASE
        WHEN payment_journal_entry_id = v_row.journal_entry_id THEN NULL
        ELSE payment_journal_entry_id
      END,
      updated_at = now()
    WHERE id = v_row.supplier_invoice_id AND company_id = p_company_id;

  DELETE FROM public.invoice_payments
   WHERE id = v_row.invoice_payment_id AND company_id = p_company_id;
  DELETE FROM public.supplier_invoice_payments
   WHERE id = v_row.supplier_invoice_payment_id AND company_id = p_company_id;

  UPDATE public.counterparty_setoffs SET
      status = 'reversed',
      reversed_at = now(),
      reversal_journal_entry_id = p_storno_entry_id
    WHERE id = p_setoff_id AND company_id = p_company_id;

  RETURN jsonb_build_object(
    'ok', true,
    'setoff_id', p_setoff_id,
    'invoice', jsonb_build_object('invoice_id', v_row.invoice_id, 'status', v_inv_new_status,
      'paid_amount', v_inv_new_paid, 'remaining_amount', v_inv_new_remaining),
    'supplier_invoice', jsonb_build_object('supplier_invoice_id', v_row.supplier_invoice_id,
      'status', v_si_new_status, 'paid_amount', v_si_new_paid, 'remaining_amount', v_si_new_remaining)
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.stage_peppol_delivery_as_actor(p_actor_id uuid, p_company_id uuid, p_invoice_id uuid, p_recipient_scheme text, p_recipient_identifier text, p_customization_id text, p_profile_id text, p_filename text, p_xml_payload text, p_xml_sha256 text)
 RETURNS peppol_deliveries
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public'
AS $function$
DECLARE
  invoice_date date;
  retention_expiry date;
  staged public.peppol_deliveries%ROWTYPE;
BEGIN
  IF p_actor_id IS NULL OR NOT EXISTS (
    SELECT 1
    FROM public.company_members AS member
    WHERE member.company_id = p_company_id
      AND member.user_id = p_actor_id
      AND member.role IN ('owner', 'admin', 'member', 'invoicer')
  ) THEN
    RAISE EXCEPTION 'not authorized to stage Peppol delivery'
      USING ERRCODE = '42501';
  END IF;

  SELECT invoice.invoice_date
  INTO invoice_date
  FROM public.invoices AS invoice
  WHERE invoice.id = p_invoice_id
    AND invoice.company_id = p_company_id
    AND invoice.invoice_number IS NOT NULL
    AND invoice.status <> 'cancelled';

  IF invoice_date IS NULL THEN
    RAISE EXCEPTION 'invoice not found or not eligible for Peppol staging'
      USING ERRCODE = 'P0002';
  END IF;

  SELECT period.retention_expires_at
  INTO retention_expiry
  FROM public.fiscal_periods AS period
  WHERE period.company_id = p_company_id
    AND invoice_date BETWEEN period.period_start AND period.period_end
  ORDER BY period.period_end DESC
  LIMIT 1;

  IF retention_expiry IS NULL THEN
    RAISE EXCEPTION 'Peppol delivery requires a fiscal period retention basis'
      USING ERRCODE = 'P0002';
  END IF;

  LOOP
    INSERT INTO public.peppol_deliveries (
      company_id, user_id, invoice_id,
      recipient_scheme, recipient_identifier, customization_id, profile_id,
      filename, xml_payload, xml_sha256, retention_expires_at
    ) VALUES (
      p_company_id, p_actor_id, p_invoice_id,
      p_recipient_scheme, p_recipient_identifier, p_customization_id, p_profile_id,
      p_filename, p_xml_payload, lower(p_xml_sha256), retention_expiry
    )
    ON CONFLICT (company_id, invoice_id, xml_sha256)
      WHERE status NOT IN ('failed', 'no_route')
      DO NOTHING
    RETURNING * INTO staged;

    EXIT WHEN staged.id IS NOT NULL;

    SELECT * INTO staged
    FROM public.peppol_deliveries AS delivery
    WHERE delivery.company_id = p_company_id
      AND delivery.invoice_id = p_invoice_id
      AND delivery.xml_sha256 = lower(p_xml_sha256)
      AND delivery.status NOT IN ('failed', 'no_route');
    IF FOUND THEN
      RETURN staged;
    END IF;
  END LOOP;

  INSERT INTO public.peppol_delivery_events (
    company_id, delivery_id, source, provider_event_code, normalized_status,
    raw_payload, event_sha256, verification_method, occurred_at
  ) VALUES (
    p_company_id, staged.id, 'local', 'staged', 'staged',
    jsonb_build_object(
      'invoice_id', p_invoice_id,
      'idempotency_key', staged.idempotency_key,
      'xml_sha256', staged.xml_sha256
    ),
    staged.xml_sha256,
    'local',
    staged.created_at
  );

  RETURN staged;
END;
$function$;

CREATE OR REPLACE FUNCTION public.redate_fiscal_period(p_company_id uuid, p_period_id uuid, p_period_start date, p_period_end date, p_name text DEFAULT NULL::text, p_dry_run boolean DEFAULT false, p_user_id uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_end_user      boolean := public.jwt_caller_is_end_user()
                             OR coalesce(current_setting('role', true), '') IN ('anon', 'authenticated');
  v_actor         uuid;
  v_role          text;
  v_period        public.fiscal_periods%ROWTYPE;
  v_updated       public.fiscal_periods%ROWTYPE;
  v_entity_type   text;
  v_new_start     date;
  v_new_end       date;
  v_new_name      text;
  v_start_moves   boolean;
  v_end_moves     boolean;
  v_dates_move    boolean;
  v_start_fix     boolean;
  v_first_changed date;
  v_is_first      boolean;
  v_months        integer;
  v_blockers      jsonb := '[]'::jsonb;
  v_lock_through  date;
  v_count         integer;
  v_examples      text;
  v_first_date    date;
  v_last_date     date;
  v_other         record;
  v_label         text;
  v_filed         text;
BEGIN
  -- Actor resolution and role gate.
  IF v_end_user THEN
    v_actor := auth.uid();
  ELSE
    v_actor := COALESCE(p_user_id, auth.uid());
  END IF;

  SELECT cm.role INTO v_role
    FROM public.company_members cm
   WHERE cm.company_id = p_company_id
     AND cm.user_id = v_actor;

  IF v_actor IS NULL OR v_role IS NULL OR v_role NOT IN ('owner', 'admin', 'member', 'invoicer') THEN
    RETURN jsonb_build_object('ok', false, 'code', 'FORBIDDEN');
  END IF;

  -- Serialize against concurrent edits of the same year. FOR UPDATE also
  -- conflicts with the FOR KEY SHARE lock a journal_entries insert takes on
  -- its period, so no verifikat can land in the year between the checks
  -- below and the UPDATE. A dry run only reads.
  IF p_dry_run THEN
    SELECT * INTO v_period
      FROM public.fiscal_periods
     WHERE id = p_period_id
       AND company_id = p_company_id;
  ELSE
    SELECT * INTO v_period
      FROM public.fiscal_periods
     WHERE id = p_period_id
       AND company_id = p_company_id
       FOR UPDATE;
  END IF;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'code', 'PERIOD_NOT_FOUND');
  END IF;

  v_new_start   := COALESCE(p_period_start, v_period.period_start);
  v_new_end     := COALESCE(p_period_end, v_period.period_end);
  v_new_name    := COALESCE(NULLIF(btrim(p_name), ''), v_period.name);
  v_start_moves := v_new_start <> v_period.period_start;
  v_end_moves   := v_new_end <> v_period.period_end;
  v_dates_move  := v_start_moves OR v_end_moves;

  -- The first-year start correction (crm#1140): only the start of the
  -- company's earliest räkenskapsår moves, within the calendar month it
  -- already starts in, and the name stays. Such a move reassigns nothing:
  -- no year precedes it, the days that change hands hold no verifikat or
  -- draft (checked below like any re-date), and every amount the bokslut
  -- computed in whole months (the 18-month count, överavskrivningar) is the
  -- same for every start inside one month. So the year's own close and lock,
  -- its closing verifikat and the company lock date do not block it: the
  -- year keeps is_closed, locked_at and its closing entry, and every day it
  -- holds afterwards is still behind the same locks (a day added at the
  -- start is earlier than the lock date, a day removed leaves every year and
  -- can hold nothing). What does depend on the exact start keeps blocking:
  -- posted opening balances, planned depreciation (computed in days), the
  -- kontantmetod cut-off, a tax depreciation election, a finalized annual
  -- report and anything filed for the year.
  v_start_fix := v_start_moves
    AND NOT v_end_moves
    AND v_new_name = v_period.name
    AND date_trunc('month', v_new_start::timestamp) = date_trunc('month', v_period.period_start::timestamp)
    AND NOT EXISTS (
      SELECT 1 FROM public.fiscal_periods o
       WHERE o.company_id = p_company_id
         AND o.id <> p_period_id
         AND o.period_start < LEAST(v_new_start, v_period.period_start)
    );

  -- 1. The year's own state.
  IF NOT v_start_fix
     AND (COALESCE(v_period.is_closed, false) OR v_period.closed_externally OR v_period.closing_entry_id IS NOT NULL) THEN
    v_blockers := v_blockers || jsonb_build_array(jsonb_build_object(
      'code', 'period_closed',
      'message_sv', 'Räkenskapsåret är stängt.'));
  END IF;
  IF NOT v_start_fix AND v_period.locked_at IS NOT NULL THEN
    v_blockers := v_blockers || jsonb_build_array(jsonb_build_object(
      'code', 'period_locked',
      'message_sv', 'Räkenskapsåret är låst. Lås upp det först om datumen behöver rättas.'));
  END IF;
  IF v_period.import_hold IS NOT NULL THEN
    v_blockers := v_blockers || jsonb_build_array(jsonb_build_object(
      'code', 'sie_import_hold',
      'message_sv', 'En SIE-import pågår i räkenskapsåret. Slutför eller ångra importen först.'));
  END IF;
  IF v_period.opening_balance_review_import_id IS NOT NULL THEN
    v_blockers := v_blockers || jsonb_build_array(jsonb_build_object(
      'code', 'opening_balance_review',
      'message_sv', 'Ingående balanser från en SIE-import väntar på granskning. Granska dem först.'));
  END IF;

  IF v_dates_move AND v_new_end < v_new_start THEN
    v_blockers := v_blockers || jsonb_build_array(jsonb_build_object(
      'code', 'end_not_after_start',
      'message_sv', 'Slutdatumet kan inte ligga före startdatumet.',
      'period_start', to_char(v_new_start, 'YYYY-MM-DD'),
      'period_end', to_char(v_new_end, 'YYYY-MM-DD')));
  ELSIF v_dates_move THEN
    -- 2. BFL 3 kap. shape of the new year.
    SELECT entity_type INTO v_entity_type FROM public.companies WHERE id = p_company_id;

    v_is_first := NOT EXISTS (
      SELECT 1 FROM public.fiscal_periods o
       WHERE o.company_id = p_company_id
         AND o.id <> p_period_id
         AND o.period_start < v_new_start
    );

    IF v_new_end <> (date_trunc('month', v_new_end::timestamp) + interval '1 month - 1 day')::date THEN
      v_blockers := v_blockers || jsonb_build_array(jsonb_build_object(
        'code', 'end_not_month_end',
        'message_sv', 'Räkenskapsåret måste sluta på sista dagen i en månad (BFL 3 kap.).',
        'period_end', to_char(v_new_end, 'YYYY-MM-DD')));
    END IF;

    IF NOT v_is_first AND extract(day FROM v_new_start) <> 1 THEN
      v_blockers := v_blockers || jsonb_build_array(jsonb_build_object(
        'code', 'start_not_first_of_month',
        'message_sv', 'Räkenskapsåret måste börja den 1:a i en månad. Bara företagets första räkenskapsår får börja mitt i en månad (BFL 3 kap. 1 och 3 §§).',
        'period_start', to_char(v_new_start, 'YYYY-MM-DD')));
    END IF;

    -- Same count as monthsBetween() in lib/bookkeeping/validate-period-duration.ts:
    -- a mid-month start counts its month in full.
    v_months := (extract(year FROM v_new_end)::integer - extract(year FROM v_new_start)::integer) * 12
              + (extract(month FROM v_new_end)::integer - extract(month FROM v_new_start)::integer) + 1;
    IF v_months > 18 THEN
      v_blockers := v_blockers || jsonb_build_array(jsonb_build_object(
        'code', 'exceeds_18_months',
        'message_sv', format('Räkenskapsåret blir %s månader. Ett räkenskapsår får vara högst 18 månader (BFL 3 kap.).', v_months),
        'months', v_months,
        'max_months', 18));
    END IF;

    IF v_entity_type = 'enskild_firma' THEN
      IF extract(month FROM v_new_end) <> 12 OR extract(day FROM v_new_end) <> 31 THEN
        v_blockers := v_blockers || jsonb_build_array(jsonb_build_object(
          'code', 'enskild_firma_calendar_year',
          'message_sv', 'Enskild firma måste ha slutdatum 31 december enligt BFL 3 kap.',
          'period_end', to_char(v_new_end, 'YYYY-MM-DD')));
      ELSIF NOT v_is_first AND (extract(month FROM v_new_start) <> 1 OR extract(day FROM v_new_start) <> 1) THEN
        v_blockers := v_blockers || jsonb_build_array(jsonb_build_object(
          'code', 'enskild_firma_calendar_year',
          'message_sv', 'Enskild firma måste använda kalenderår (1 januari till 31 december) enligt BFL 3 kap.',
          'period_start', to_char(v_new_start, 'YYYY-MM-DD')));
      END IF;
    END IF;

    -- 3. Neighbours: never overlap, stay contiguous (BFNAR 2013:2).
    SELECT o.id, o.name INTO v_other
      FROM public.fiscal_periods o
     WHERE o.company_id = p_company_id
       AND o.id <> p_period_id
       AND o.period_start <= v_new_end
       AND o.period_end >= v_new_start
     ORDER BY o.period_start
     LIMIT 1;
    IF FOUND THEN
      v_blockers := v_blockers || jsonb_build_array(jsonb_build_object(
        'code', 'overlap',
        'message_sv', format('De nya datumen överlappar %s.', v_other.name),
        'overlapping_period_id', v_other.id,
        'overlapping_period_name', v_other.name));
    ELSE
      SELECT o.id, o.name, o.period_end INTO v_other
        FROM public.fiscal_periods o
       WHERE o.company_id = p_company_id
         AND o.id <> p_period_id
         AND o.period_end < v_new_start
       ORDER BY o.period_end DESC
       LIMIT 1;
      IF FOUND AND v_new_start <> v_other.period_end + 1 THEN
        v_blockers := v_blockers || jsonb_build_array(jsonb_build_object(
          'code', 'not_contiguous',
          'message_sv', format('Räkenskapsåret måste börja %s, dagen efter att %s slutar.',
                               to_char(v_other.period_end + 1, 'YYYY-MM-DD'), v_other.name),
          'expected_start', to_char(v_other.period_end + 1, 'YYYY-MM-DD'),
          'preceding_period_id', v_other.id));
      END IF;

      SELECT o.id, o.name, o.period_start INTO v_other
        FROM public.fiscal_periods o
       WHERE o.company_id = p_company_id
         AND o.id <> p_period_id
         AND o.period_start > v_new_end
       ORDER BY o.period_start
       LIMIT 1;
      IF FOUND AND v_new_end <> v_other.period_start - 1 THEN
        v_blockers := v_blockers || jsonb_build_array(jsonb_build_object(
          'code', 'not_contiguous',
          'message_sv', format('Räkenskapsåret måste sluta %s, dagen innan %s börjar.',
                               to_char(v_other.period_start - 1, 'YYYY-MM-DD'), v_other.name),
          'expected_end', to_char(v_other.period_start - 1, 'YYYY-MM-DD'),
          'following_period_id', v_other.id));
      END IF;
    END IF;

    -- 4. Verifikat: nothing booked may end up outside its year. Numbered
    -- verifikat (posted, reversed, or a cancelled orphan that kept its
    -- number) and drafts are counted apart: a draft can be re-dated or
    -- deleted, a verifikat only corrected.
    SELECT count(*),
           min(je.entry_date),
           max(je.entry_date),
           string_agg(format('%s%s (%s)', je.voucher_series, je.voucher_number, to_char(je.entry_date, 'YYYY-MM-DD')),
                      ', ' ORDER BY je.entry_date, je.voucher_series, je.voucher_number)
             FILTER (WHERE je.rn <= 5)
      INTO v_count, v_first_date, v_last_date, v_examples
      FROM (
        SELECT e.entry_date, e.voucher_series, e.voucher_number,
               row_number() OVER (ORDER BY e.entry_date, e.voucher_series, e.voucher_number) AS rn
          FROM public.journal_entries e
         WHERE e.company_id = p_company_id
           AND e.fiscal_period_id = p_period_id
           AND (e.status IN ('posted', 'reversed')
                OR (e.status = 'cancelled' AND COALESCE(e.voucher_number, 0) > 0))
           AND (e.entry_date < v_new_start OR e.entry_date > v_new_end)
      ) je;
    IF v_count > 0 THEN
      v_blockers := v_blockers || jsonb_build_array(jsonb_build_object(
        'code', 'entries_outside',
        'message_sv', CASE WHEN v_count = 1
          THEN format('En bokförd verifikation ligger utanför de nya datumen: %s.', v_examples)
          ELSE format('%s bokförda verifikationer ligger utanför de nya datumen: %s%s.',
                      v_count, v_examples, CASE WHEN v_count > 5 THEN ' med flera' ELSE '' END)
        END,
        'count', v_count,
        'first_date', to_char(v_first_date, 'YYYY-MM-DD'),
        'last_date', to_char(v_last_date, 'YYYY-MM-DD')));
    END IF;

    SELECT count(*) INTO v_count
      FROM public.journal_entries e
     WHERE e.company_id = p_company_id
       AND e.fiscal_period_id = p_period_id
       AND e.status = 'draft'
       AND (e.entry_date < v_new_start OR e.entry_date > v_new_end);
    IF v_count > 0 THEN
      v_blockers := v_blockers || jsonb_build_array(jsonb_build_object(
        'code', 'drafts_outside',
        'message_sv', CASE WHEN v_count = 1
          THEN 'Ett utkast ligger utanför de nya datumen. Ändra dess datum eller ta bort det först.'
          ELSE format('%s utkast ligger utanför de nya datumen. Ändra deras datum eller ta bort dem först.', v_count)
        END,
        'count', v_count));
    END IF;

    SELECT count(*) INTO v_count
      FROM public.journal_entries e
     WHERE e.company_id = p_company_id
       AND e.fiscal_period_id <> p_period_id
       AND e.status <> 'cancelled'
       AND e.entry_date BETWEEN v_new_start AND v_new_end;
    IF v_count > 0 THEN
      v_blockers := v_blockers || jsonb_build_array(jsonb_build_object(
        'code', 'other_year_entries',
        'message_sv', CASE WHEN v_count = 1
          THEN 'En verifikation i ett annat räkenskapsår ligger inom de nya datumen.'
          ELSE format('%s verifikationer i ett annat räkenskapsår ligger inom de nya datumen.', v_count)
        END,
        'count', v_count));
    END IF;

    -- 4b. Budgets (accounted#134): every budget month stays inside the
    -- year, the start month in full. The budget is named, so the user knows
    -- which months to remove first.
    SELECT count(DISTINCT b.id),
           string_agg(DISTINCT format('"%s"', b.name), ', ')
      INTO v_count, v_examples
      FROM public.budgets b
      JOIN public.budget_lines bl ON bl.budget_id = b.id
     WHERE b.company_id = p_company_id
       AND b.fiscal_period_id = p_period_id
       AND (bl.month < date_trunc('month', v_new_start::timestamp)::date OR bl.month > v_new_end);
    IF v_count > 0 THEN
      v_blockers := v_blockers || jsonb_build_array(jsonb_build_object(
        'code', 'budget_months_outside',
        'message_sv', CASE WHEN v_count = 1
          THEN format('Budgeten %s har belopp för månader utanför de nya datumen. Ta bort de månaderna ur budgeten först.', v_examples)
          ELSE format('Budgetarna %s har belopp för månader utanför de nya datumen. Ta bort de månaderna ur budgetarna först.', v_examples)
        END,
        'count', v_count));
    END IF;

    -- 5. Opening balances open the year on its first day: the start cannot
    -- move away from posted ones.
    IF v_start_moves THEN
      SELECT count(*),
             string_agg(format('%s%s (%s)', e.voucher_series, e.voucher_number, to_char(e.entry_date, 'YYYY-MM-DD')),
                        ', ' ORDER BY e.entry_date, e.voucher_series, e.voucher_number)
        INTO v_count, v_examples
        FROM public.journal_entries e
       WHERE e.company_id = p_company_id
         AND e.fiscal_period_id = p_period_id
         AND e.status = 'posted'
         AND (e.source_type = 'opening_balance' OR e.id = v_period.opening_balance_entry_id);
      IF v_count > 0 THEN
        v_blockers := v_blockers || jsonb_build_array(jsonb_build_object(
          'code', 'opening_balance',
          'message_sv', format('Räkenskapsåret har bokförda ingående balanser (%s). Startdatumet kan inte flyttas så länge de finns.', v_examples),
          'count', v_count));
      END IF;
    END IF;

    -- 6. The company lock date may not reach any day that changes hands.
    v_first_changed := CASE
      WHEN v_start_moves THEN LEAST(v_new_start, v_period.period_start)
      ELSE LEAST(v_new_end, v_period.period_end) + 1
    END;
    SELECT cs.bookkeeping_locked_through INTO v_lock_through
      FROM public.company_settings cs
     WHERE cs.company_id = p_company_id;
    IF NOT v_start_fix AND v_lock_through IS NOT NULL AND v_lock_through >= v_first_changed THEN
      v_blockers := v_blockers || jsonb_build_array(jsonb_build_object(
        'code', 'company_lock_date',
        'message_sv', format('Bokföringen är låst t.o.m. %s och ändringen rör dagar i den låsta delen. Flytta låsdatumet först.',
                             to_char(v_lock_through, 'YYYY-MM-DD')),
        'locked_through', to_char(v_lock_through, 'YYYY-MM-DD')));
    END IF;

    -- 7. Year-end work computed on the current dates. The first-year start
    -- correction leaves the closing verifikat valid (see v_start_fix); the
    -- year-end work that reads the start keeps blocking below.
    IF NOT v_start_fix AND EXISTS (
      SELECT 1 FROM public.journal_entries e
       WHERE e.company_id = p_company_id
         AND e.fiscal_period_id = p_period_id
         AND e.source_type = 'year_end'
         AND e.status = 'posted'
    ) THEN
      v_blockers := v_blockers || jsonb_build_array(jsonb_build_object(
        'code', 'year_end_entries',
        'message_sv', 'Räkenskapsåret har ett bokfört bokslut. Återför bokslutet först.'));
    END IF;
    IF EXISTS (
      SELECT 1 FROM public.kontantmetod_cutoff_entries k
        JOIN public.journal_entries e ON e.id = k.journal_entry_id
       WHERE k.company_id = p_company_id
         AND k.fiscal_period_id = p_period_id
         AND e.status = 'posted'
    ) THEN
      v_blockers := v_blockers || jsonb_build_array(jsonb_build_object(
        'code', 'kontantmetod_cutoff',
        'message_sv', 'Bokslutsposter för kontantmetoden är bokförda för räkenskapsåret. Återför dem först.'));
    END IF;
    IF EXISTS (
      SELECT 1 FROM public.depreciation_schedules d
        JOIN public.journal_entries e ON e.id = d.journal_entry_id
       WHERE d.company_id = p_company_id
         AND d.fiscal_period_id = p_period_id
         AND e.status = 'posted'
    ) THEN
      v_blockers := v_blockers || jsonb_build_array(jsonb_build_object(
        'code', 'depreciation_posted',
        'message_sv', 'Årets avskrivningar är bokförda och beräknade på de nuvarande datumen. Återför dem först.'));
    END IF;
    IF v_period.tax_depreciation_method IS NOT NULL THEN
      v_blockers := v_blockers || jsonb_build_array(jsonb_build_object(
        'code', 'tax_depreciation',
        'message_sv', 'En skattemässig avskrivning är vald för räkenskapsåret och beräknad på de nuvarande datumen.'));
    END IF;

    -- 8. Filings that state the year's dates.
    SELECT (SELECT count(*) FROM public.annual_report_versions v
             WHERE v.company_id = p_company_id
               AND v.fiscal_period_id = p_period_id
               AND v.status IN ('ready_for_signature', 'signed', 'filed', 'registered'))
         + (SELECT count(*) FROM public.arsredovisning_signature_requests s
             WHERE s.company_id = p_company_id
               AND s.fiscal_period_id = p_period_id
               AND s.status = 'signed')
         + (SELECT count(*) FROM public.arsredovisning_submissions s
             WHERE s.company_id = p_company_id
               AND s.fiscal_period_id = p_period_id
               AND s.status NOT IN ('draft', 'kontrollerad', 'error'))
      INTO v_count;
    IF v_count > 0 THEN
      v_blockers := v_blockers || jsonb_build_array(jsonb_build_object(
        'code', 'annual_report',
        'message_sv', 'Årsredovisningen för räkenskapsåret är färdigställd, signerad eller inskickad med de nuvarande datumen.'));
    END IF;

    IF EXISTS (
      SELECT 1 FROM public.tax_assessment_notices t
       WHERE t.company_id = p_company_id
         AND t.fiscal_period_id = p_period_id
    ) THEN
      v_blockers := v_blockers || jsonb_build_array(jsonb_build_object(
        'code', 'tax_assessment',
        'message_sv', 'Ett beslut om slutlig skatt är registrerat för räkenskapsåret.'));
    END IF;

    -- Annual deadlines carry the year's label (getFiscalYearLabel in
    -- lib/tax/deadline-config.ts): "2026" for a calendar year, "2025/2026"
    -- for a broken one. A filed one (submitted by hand or confirmed at
    -- Skatteverket) was declared on the current dates.
    v_label := CASE
      WHEN extract(month FROM v_period.period_end) = 12 THEN extract(year FROM v_period.period_end)::integer::text
      ELSE (extract(year FROM v_period.period_end)::integer - 1)::text || '/' || extract(year FROM v_period.period_end)::integer::text
    END;
    SELECT string_agg(DISTINCT CASE
             WHEN d.tax_deadline_type = 'moms_yearly' THEN 'momsdeklaration för helår'
             WHEN d.tax_deadline_type LIKE 'inkomstdeklaration%' THEN 'inkomstdeklaration'
             ELSE 'årsredovisning'
           END, ', ')
      INTO v_filed
      FROM public.deadlines d
     WHERE d.company_id = p_company_id
       AND d.tax_period = v_label
       AND d.status IN ('submitted', 'confirmed')
       AND d.tax_deadline_type IN ('moms_yearly', 'inkomstdeklaration_ab', 'inkomstdeklaration_ef',
                                   'inkomstdeklaration_ekonomisk_forening',
                                   'inkomstdeklaration_ideell_forening', 'arsredovisning',
                                   'arsredovisning_ekonomisk_forening');
    IF v_filed IS NOT NULL THEN
      v_blockers := v_blockers || jsonb_build_array(jsonb_build_object(
        'code', 'annual_filing',
        'message_sv', format('Följande är redan inlämnat för räkenskapsåret: %s.', v_filed),
        'tax_period', v_label));
    END IF;
  END IF;

  IF jsonb_array_length(v_blockers) > 0 THEN
    RETURN jsonb_build_object(
      'ok', false,
      'code', 'FISCAL_PERIOD_DATES_BLOCKED',
      'blockers', v_blockers,
      'period', jsonb_build_object(
        'id', v_period.id,
        'name', v_period.name,
        'period_start', to_char(v_period.period_start, 'YYYY-MM-DD'),
        'period_end', to_char(v_period.period_end, 'YYYY-MM-DD')),
      'requested', jsonb_build_object(
        'period_start', to_char(v_new_start, 'YYYY-MM-DD'),
        'period_end', to_char(v_new_end, 'YYYY-MM-DD')));
  END IF;

  IF NOT v_dates_move AND v_new_name = v_period.name THEN
    RETURN jsonb_build_object('ok', true, 'changed', false, 'dry_run', p_dry_run, 'period', to_jsonb(v_period));
  END IF;

  IF p_dry_run THEN
    RETURN jsonb_build_object(
      'ok', true,
      'changed', true,
      'dry_run', true,
      'period', to_jsonb(v_period),
      'requested', jsonb_build_object(
        'name', v_new_name,
        'period_start', to_char(v_new_start, 'YYYY-MM-DD'),
        'period_end', to_char(v_new_end, 'YYYY-MM-DD')));
  END IF;

  BEGIN
    UPDATE public.fiscal_periods
       SET period_start = v_new_start,
           period_end   = v_new_end,
           name         = v_new_name
     WHERE id = p_period_id
       AND company_id = p_company_id
    RETURNING * INTO v_updated;
  EXCEPTION WHEN exclusion_violation THEN
    -- A concurrent create won the race past the overlap read above.
    RETURN jsonb_build_object(
      'ok', false,
      'code', 'FISCAL_PERIOD_DATES_BLOCKED',
      'blockers', jsonb_build_array(jsonb_build_object(
        'code', 'overlap',
        'message_sv', 'De nya datumen överlappar ett annat räkenskapsår.')));
  END;

  RETURN jsonb_build_object(
    'ok', true,
    'changed', true,
    'dry_run', false,
    'period', to_jsonb(v_updated),
    'previous', jsonb_build_object(
      'name', v_period.name,
      'period_start', to_char(v_period.period_start, 'YYYY-MM-DD'),
      'period_end', to_char(v_period.period_end, 'YYYY-MM-DD')));
END;
$function$;

CREATE OR REPLACE FUNCTION public.delete_empty_fiscal_period_preview(p_company_id uuid, p_period_id uuid, p_user_id uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_end_user     boolean := public.jwt_caller_is_end_user()
                            OR coalesce(current_setting('role', true), '') IN ('anon', 'authenticated');
  v_actor        uuid;
  v_role         text;
  v_period       public.fiscal_periods%ROWTYPE;
  v_blockers     jsonb := '[]'::jsonb;
  v_count        integer;
  v_lock_through date;
  v_fk           record;
  v_found        boolean;
  v_linked       text[] := ARRAY[]::text[];
  v_label        text;
  v_filed        text;
BEGIN
  IF v_end_user THEN
    v_actor := auth.uid();
  ELSE
    v_actor := COALESCE(p_user_id, auth.uid());
  END IF;

  SELECT cm.role INTO v_role
    FROM public.company_members cm
   WHERE cm.company_id = p_company_id
     AND cm.user_id = v_actor;
  IF v_actor IS NULL OR v_role IS NULL OR v_role NOT IN ('owner', 'admin', 'member', 'invoicer') THEN
    RETURN jsonb_build_object('ok', false, 'code', 'FORBIDDEN');
  END IF;

  SELECT * INTO v_period
    FROM public.fiscal_periods
   WHERE id = p_period_id
     AND company_id = p_company_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'code', 'PERIOD_NOT_FOUND');
  END IF;

  -- 1. Only the first year, and never the only one.
  IF EXISTS (
    SELECT 1 FROM public.fiscal_periods o
     WHERE o.company_id = p_company_id
       AND o.id <> p_period_id
       AND o.period_start < v_period.period_start
  ) THEN
    v_blockers := v_blockers || jsonb_build_array(jsonb_build_object(
      'code', 'not_first_year',
      'message_sv', 'Bara företagets första räkenskapsår kan tas bort.'));
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.fiscal_periods o
     WHERE o.company_id = p_company_id
       AND o.id <> p_period_id
  ) THEN
    v_blockers := v_blockers || jsonb_build_array(jsonb_build_object(
      'code', 'only_year',
      'message_sv', 'Företaget måste ha minst ett räkenskapsår.'));
  END IF;

  -- 2. The year's own state.
  IF COALESCE(v_period.is_closed, false) OR v_period.closed_externally OR v_period.closing_entry_id IS NOT NULL THEN
    v_blockers := v_blockers || jsonb_build_array(jsonb_build_object(
      'code', 'period_closed',
      'message_sv', 'Räkenskapsåret är stängt.'));
  END IF;
  IF v_period.locked_at IS NOT NULL THEN
    v_blockers := v_blockers || jsonb_build_array(jsonb_build_object(
      'code', 'period_locked',
      'message_sv', 'Räkenskapsåret är låst. Lås upp det först.'));
  END IF;
  IF v_period.import_hold IS NOT NULL THEN
    v_blockers := v_blockers || jsonb_build_array(jsonb_build_object(
      'code', 'sie_import_hold',
      'message_sv', 'En SIE-import pågår i räkenskapsåret. Slutför eller ångra importen först.'));
  END IF;
  IF v_period.opening_balance_review_import_id IS NOT NULL THEN
    v_blockers := v_blockers || jsonb_build_array(jsonb_build_object(
      'code', 'opening_balance_review',
      'message_sv', 'Ingående balanser från en SIE-import väntar på granskning.'));
  END IF;
  SELECT cs.bookkeeping_locked_through INTO v_lock_through
    FROM public.company_settings cs
   WHERE cs.company_id = p_company_id;
  IF v_lock_through IS NOT NULL AND v_lock_through >= v_period.period_start THEN
    v_blockers := v_blockers || jsonb_build_array(jsonb_build_object(
      'code', 'company_lock_date',
      'message_sv', format('Bokföringen är låst t.o.m. %s och låset täcker räkenskapsåret.',
                           to_char(v_lock_through, 'YYYY-MM-DD')),
      'locked_through', to_char(v_lock_through, 'YYYY-MM-DD')));
  END IF;

  -- 3. Nothing booked, drafted or numbered.
  SELECT count(*) INTO v_count
    FROM public.journal_entries e
   WHERE e.fiscal_period_id = p_period_id;
  IF v_count > 0 THEN
    v_blockers := v_blockers || jsonb_build_array(jsonb_build_object(
      'code', 'has_entries',
      'message_sv', CASE WHEN v_count = 1
        THEN 'Räkenskapsåret har en verifikation eller ett utkast. Bara ett tomt räkenskapsår kan tas bort.'
        ELSE format('Räkenskapsåret har %s verifikationer eller utkast. Bara ett tomt räkenskapsår kan tas bort.', v_count)
      END,
      'count', v_count));
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.voucher_sequences v
     WHERE v.fiscal_period_id = p_period_id
       AND v.last_number > 0
  ) THEN
    v_blockers := v_blockers || jsonb_build_array(jsonb_build_object(
      'code', 'voucher_numbers_issued',
      'message_sv', 'Verifikationsnummer har redan delats ut i räkenskapsåret.'));
  END IF;
  -- An SIE import blocks while it is unfinished (the states
  -- fiscal_year_reset_snapshot reads as unfinished_import) or in place
  -- (whereSieImportInPlace, src/lib/bookkeeping/sie-import-in-place.ts). One
  -- that is undone, replaced or failed has nothing left in the ledger.
  IF EXISTS (
    SELECT 1 FROM public.sie_imports s
     WHERE s.fiscal_period_id = p_period_id
       AND (s.job_state NOT IN ('completed', 'undone', 'failed')
            OR (s.status = 'completed'
                AND (s.job_state IS NULL
                     OR (s.job_state = 'completed' AND s.job_kind = 'import'))))
  ) THEN
    v_blockers := v_blockers || jsonb_build_array(jsonb_build_object(
      'code', 'sie_import',
      'message_sv', 'Räkenskapsåret har en SIE-import som inte är ångrad.'));
  END IF;

  -- 4. Every other row that points at the year, read from the catalog.
  -- journal_entries, voucher_sequences and sie_imports are checked above;
  -- fiscal_periods.previous_period_id is the chain, cleared below.
  FOR v_fk IN
    SELECT c.conrelid::regclass AS tbl, a.attname AS col
      FROM pg_constraint c
      JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
     WHERE c.contype = 'f'
       AND c.confrelid = 'public.fiscal_periods'::regclass
       AND c.conrelid NOT IN ('public.journal_entries'::regclass,
                              'public.voucher_sequences'::regclass,
                              'public.sie_imports'::regclass,
                              'public.fiscal_periods'::regclass,
                              -- Seeded with every year (20261030040201) and
                              -- removed with it (ON DELETE CASCADE): the
                              -- year's framework, not something it holds.
                              'public.fiscal_period_frameworks'::regclass)
  LOOP
    EXECUTE format('SELECT EXISTS (SELECT 1 FROM %s WHERE %I = $1)', v_fk.tbl, v_fk.col)
      INTO v_found
      USING p_period_id;
    IF v_found THEN
      v_linked := v_linked || v_fk.tbl::text;
    END IF;
  END LOOP;
  IF cardinality(v_linked) > 0 THEN
    v_blockers := v_blockers || jsonb_build_array(jsonb_build_object(
      'code', 'linked_records',
      'message_sv', format('Räkenskapsåret har kopplade uppgifter (%s).', array_to_string(v_linked, ', ')),
      'tables', to_jsonb(v_linked)));
  END IF;

  -- 5. A filed annual return for the year's label (getFiscalYearLabel).
  v_label := CASE
    WHEN extract(month FROM v_period.period_end) = 12 THEN extract(year FROM v_period.period_end)::integer::text
    ELSE (extract(year FROM v_period.period_end)::integer - 1)::text || '/' || extract(year FROM v_period.period_end)::integer::text
  END;
  SELECT string_agg(DISTINCT d.tax_deadline_type, ', ')
    INTO v_filed
    FROM public.deadlines d
   WHERE d.company_id = p_company_id
     AND d.tax_period = v_label
     AND d.status IN ('submitted', 'confirmed')
     AND d.tax_deadline_type IN ('moms_yearly', 'inkomstdeklaration_ab', 'inkomstdeklaration_ef',
                                 'inkomstdeklaration_ekonomisk_forening',
                                 'inkomstdeklaration_ideell_forening', 'arsredovisning',
                                 'arsredovisning_ekonomisk_forening');
  IF v_filed IS NOT NULL THEN
    v_blockers := v_blockers || jsonb_build_array(jsonb_build_object(
      'code', 'annual_filing',
      'message_sv', 'En deklaration eller årsredovisning för räkenskapsåret är redan inlämnad.',
      'tax_period', v_label));
  END IF;

  IF jsonb_array_length(v_blockers) > 0 THEN
    RETURN jsonb_build_object(
      'ok', false,
      'code', 'FISCAL_PERIOD_DELETE_BLOCKED',
      'blockers', v_blockers,
      'period', jsonb_build_object(
        'id', v_period.id,
        'name', v_period.name,
        'period_start', to_char(v_period.period_start, 'YYYY-MM-DD'),
        'period_end', to_char(v_period.period_end, 'YYYY-MM-DD')));
  END IF;

  RETURN jsonb_build_object('ok', true, 'period', to_jsonb(v_period));
END;
$function$;

CREATE OR REPLACE FUNCTION public.create_document_version(p_user_id uuid, p_original_doc_id uuid, p_storage_path text, p_file_name text, p_file_size_bytes bigint, p_mime_type text, p_sha256_hash text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_caller uuid := auth.uid();
  v_current document_attachments%ROWTYPE;
  v_new_id uuid;
  v_root_id uuid;
  v_next_version integer;
  v_caller_role text;
BEGIN
  IF v_caller IS NULL THEN
    RAISE EXCEPTION 'Authentication required to create document version';
  END IF;
  IF p_user_id IS DISTINCT FROM v_caller THEN
    RAISE EXCEPTION 'p_user_id does not match authenticated user';
  END IF;

  SELECT * INTO v_current
  FROM public.document_attachments
  WHERE id = p_original_doc_id
    AND is_current_version = true
  FOR UPDATE;

  IF v_current IS NULL THEN
    RAISE EXCEPTION 'Document % not found or is not the current version', p_original_doc_id;
  END IF;

  SELECT cm.role INTO v_caller_role
  FROM public.company_members cm
  WHERE cm.company_id = v_current.company_id
    AND cm.user_id = v_caller;

  IF v_caller_role IS NULL THEN
    INSERT INTO public.audit_log (user_id, company_id, action, table_name, record_id, description)
    VALUES (v_caller, v_current.company_id, 'SECURITY_EVENT', 'document_attachments', p_original_doc_id,
      'Blocked cross-company create_document_version attempt');
    RAISE EXCEPTION 'User is not a member of the document''s company';
  END IF;

  -- Only roles that write supersede: same rule as every document write.
  IF v_caller_role NOT IN ('owner', 'admin', 'member') THEN
    RAISE EXCEPTION 'read-only role cannot create document versions' USING ERRCODE = '42501';
  END IF;

  -- The new object must live in this company's folder (or the caller's own
  -- legacy user folder): a foreign key would re-anchor another tenant's file.
  IF p_storage_path IS NULL
     OR NOT (
       p_storage_path LIKE 'documents/' || v_current.company_id::text || '/%'
       OR p_storage_path LIKE 'documents/' || v_caller::text || '/%'
     ) THEN
    RAISE EXCEPTION 'storage_path must be under the document''s company folder' USING ERRCODE = '42501';
  END IF;

  v_root_id := COALESCE(v_current.original_id, v_current.id);
  v_next_version := v_current.version + 1;

  PERFORM set_config('gnubok.allow_supersede', 'true', true);

  INSERT INTO public.document_attachments (
    user_id, company_id, storage_path, file_name, file_size_bytes,
    mime_type, sha256_hash, version, original_id, is_current_version,
    uploaded_by, upload_source, digitization_date,
    journal_entry_id, journal_entry_line_id, prev_version_hash,
    link_basis, link_evidence
  ) VALUES (
    p_user_id, v_current.company_id, p_storage_path, p_file_name,
    p_file_size_bytes, p_mime_type, p_sha256_hash, v_next_version,
    v_root_id, true, p_user_id, v_current.upload_source, now(),
    v_current.journal_entry_id, v_current.journal_entry_line_id,
    v_current.sha256_hash,
    v_current.link_basis, v_current.link_evidence
  )
  RETURNING id INTO v_new_id;

  UPDATE public.document_attachments
  SET is_current_version = false,
      superseded_by_id = v_new_id
  WHERE id = p_original_doc_id;

  INSERT INTO public.audit_log (user_id, company_id, action, table_name, record_id, actor_id, description)
  VALUES (
    v_caller, v_current.company_id, 'UPDATE', 'document_attachments', p_original_doc_id, v_caller,
    'Document superseded: v' || v_current.version || ' (' || v_current.sha256_hash || ') -> v' || v_next_version || ' (' || p_sha256_hash || '); new id=' || v_new_id
  );

  RETURN v_new_id;
END;
$function$;

-- =============================================================================
-- 4. Definer functions that asked only for a membership row of any role
-- =============================================================================

CREATE OR REPLACE FUNCTION public.list_invoice_delivery_summaries(p_company_id uuid, p_invoice_id uuid)
 RETURNS TABLE(id uuid, channel text, status text, to_addresses text[], cc_addresses text[], provider text, provider_status text, provider_status_at timestamp with time zone, provider_status_detail text, provider_recipient_statuses jsonb, error_code text, document_attachment_id uuid, attachment_filename text, sent_at timestamp with time zone, failed_at timestamp with time zone, created_at timestamp with time zone)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public'
AS $function$
BEGIN
  IF auth.uid() IS NULL
    OR p_company_id IS DISTINCT FROM public.current_active_company_id()
    OR NOT EXISTS (
      SELECT 1 FROM public.company_members AS member
      WHERE member.company_id = p_company_id AND member.user_id = auth.uid()
        AND member.role IN ('owner', 'admin', 'member', 'viewer', 'invoicer')
    )
  THEN
    RAISE EXCEPTION 'not authorized to list invoice delivery summaries'
      USING ERRCODE = '42501';
  END IF;

  RETURN QUERY
  SELECT
    delivery.id,
    delivery.channel,
    delivery.status,
    ARRAY(
      SELECT CASE
        WHEN recipient.address ~ '^[^@]+@[^@]+$'
          THEN '***@' || split_part(recipient.address, '@', 2)
        ELSE '***'
      END
      FROM unnest(delivery.to_addresses) WITH ORDINALITY AS recipient(address, position)
      ORDER BY recipient.position
    ),
    ARRAY(
      SELECT CASE
        WHEN recipient.address ~ '^[^@]+@[^@]+$'
          THEN '***@' || split_part(recipient.address, '@', 2)
        ELSE '***'
      END
      FROM unnest(delivery.cc_addresses) WITH ORDINALITY AS recipient(address, position)
      ORDER BY recipient.position
    ),
    delivery.provider,
    delivery.provider_status,
    delivery.provider_status_at,
    regexp_replace(delivery.provider_status_detail, '[A-Za-z0-9._%+-]+@', '***@', 'g'),
    delivery.provider_recipient_statuses,
    delivery.error_code,
    delivery.document_attachment_id,
    delivery.attachment_filename,
    delivery.sent_at,
    delivery.failed_at,
    delivery.created_at
  FROM public.invoice_deliveries AS delivery
  WHERE delivery.company_id = p_company_id
    AND delivery.invoice_id = p_invoice_id
    AND delivery.status <> 'preparing'
  ORDER BY delivery.created_at DESC;
END;
$function$;

CREATE OR REPLACE FUNCTION public.latest_sent_invoice_delivery_document(p_company_id uuid, p_invoice_id uuid)
 RETURNS uuid
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public'
AS $function$
DECLARE
  document_id uuid;
BEGIN
  IF auth.uid() IS NULL
    OR p_company_id IS DISTINCT FROM public.current_active_company_id()
    OR NOT EXISTS (
      SELECT 1 FROM public.company_members cm
      WHERE cm.company_id = p_company_id AND cm.user_id = auth.uid()
        AND cm.role IN ('owner', 'admin', 'member', 'viewer', 'invoicer')
    )
  THEN
    RAISE EXCEPTION 'not authorized to find delivered invoice document'
      USING ERRCODE = '42501';
  END IF;

  SELECT d.document_attachment_id
    INTO document_id
  FROM public.invoice_deliveries d
  WHERE d.company_id = p_company_id
    AND d.invoice_id = p_invoice_id
    AND d.status = 'sent'
    AND d.document_attachment_id IS NOT NULL
  ORDER BY d.sent_at DESC
  LIMIT 1;

  RETURN document_id;
END;
$function$;

CREATE OR REPLACE FUNCTION public.get_next_arrival_number(p_company_id uuid)
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_floor integer;
  v_next integer;
  v_trusted boolean;
BEGIN
  -- Same fail-closed rule as generate_invoice_number; see the comment there.
  v_trusted := auth.uid() IS NULL
    AND (
      COALESCE(auth.role(), '') = 'service_role'
      OR (auth.role() IS NULL AND session_user <> 'authenticator')
    );

  IF NOT v_trusted AND NOT EXISTS (
    SELECT 1 FROM public.company_members
    WHERE user_id = auth.uid() AND company_id = p_company_id
      AND role IN ('owner', 'admin', 'member', 'viewer', 'invoicer')
  ) THEN
    RAISE EXCEPTION 'unauthorized: caller is not a member of company %', p_company_id
      USING ERRCODE = '42501';
  END IF;

  -- Configured start floor (defaults to 1 for every company; NULL only if the
  -- settings row is missing, in which case COALESCE keeps the old behavior).
  SELECT COALESCE(next_arrival_number, 1) INTO v_floor
  FROM public.company_settings
  WHERE company_id = p_company_id;

  SELECT GREATEST(COALESCE(MAX(arrival_number), 0) + 1, COALESCE(v_floor, 1))
  INTO v_next
  FROM public.supplier_invoices
  WHERE company_id = p_company_id;

  RETURN v_next;
END;
$function$;

CREATE OR REPLACE FUNCTION public.invoice_number_series_status(p_company_id uuid, p_document_type text DEFAULT 'invoice'::text, p_prefix text DEFAULT NULL::text, p_next_number integer DEFAULT NULL::integer)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_proforma boolean := COALESCE(p_document_type = 'proforma', false);
  v_prefix text;
  v_counter integer;
  v_next bigint;
  v_highest bigint;
  v_width integer;
  v_behind boolean;
  v_trusted boolean;
BEGIN
  -- Same fail-closed rule as generate_invoice_number; see the comment there.
  v_trusted := auth.uid() IS NULL
    AND (
      COALESCE(auth.role(), '') = 'service_role'
      OR (auth.role() IS NULL AND session_user <> 'authenticator')
    );

  IF NOT v_trusted AND NOT EXISTS (
    SELECT 1 FROM public.company_members
    WHERE user_id = auth.uid() AND company_id = p_company_id
      AND role IN ('owner', 'admin', 'member', 'viewer', 'invoicer')
  ) THEN
    RAISE EXCEPTION 'unauthorized: caller is not a member of company %', p_company_id
      USING ERRCODE = '42501';
  END IF;

  SELECT
    CASE WHEN v_proforma THEN 'PF-' ELSE COALESCE(cs.invoice_prefix, '') END,
    CASE WHEN v_proforma THEN cs.next_proforma_number ELSE cs.next_invoice_number END
  INTO v_prefix, v_counter
  FROM public.company_settings cs
  WHERE cs.company_id = p_company_id;

  IF NOT FOUND OR v_counter IS NULL THEN
    RETURN NULL;
  END IF;

  -- A proposed prefix or next number (the settings check) is judged in place
  -- of the stored one.
  IF p_prefix IS NOT NULL AND NOT v_proforma THEN
    v_prefix := p_prefix;
  END IF;
  IF p_next_number IS NOT NULL THEN
    v_counter := p_next_number;
  END IF;

  SELECT pos.next_value, pos.highest_value, pos.width INTO v_next, v_highest, v_width
  FROM public.invoice_number_series_position(p_company_id, v_prefix, v_counter, v_proforma) pos;

  v_behind := v_highest IS NOT NULL AND v_highest > v_next;

  RETURN jsonb_build_object(
    'prefix', v_prefix,
    'next_invoice_number', v_counter,
    'next_number', CASE
      WHEN v_behind THEN NULL
      ELSE v_prefix || LPAD(v_next::text, GREATEST(v_width, length(v_next::text)), '0')
    END,
    'highest_number', v_highest,
    'behind', v_behind,
    'first_allowed', COALESCE(v_highest + 1, 1),
    'width', v_width
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.generate_quote_number(p_company_id uuid)
 RETURNS text
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_number integer;
  v_trusted boolean;
BEGIN
  v_trusted := auth.uid() IS NULL
    AND (
      COALESCE(auth.role(), '') = 'service_role'
      OR (auth.role() IS NULL AND session_user <> 'authenticator')
    );

  -- Member AND allowed to write: a viewer must not consume the series.
  IF NOT v_trusted AND NOT EXISTS (
    SELECT 1 FROM public.company_members cm
    WHERE cm.user_id = auth.uid()
      AND cm.company_id = p_company_id
      AND cm.role IN ('owner', 'admin', 'member', 'invoicer')
  ) THEN
    RAISE EXCEPTION 'unauthorized: caller may not allocate quote numbers for company %', p_company_id
      USING ERRCODE = '42501';
  END IF;

  UPDATE public.company_settings
  SET next_quote_number = next_quote_number + 1,
      updated_at = now()
  WHERE company_id = p_company_id
  RETURNING next_quote_number - 1
  INTO v_number;

  IF v_number IS NULL THEN
    RAISE EXCEPTION 'Company settings not found for company %', p_company_id;
  END IF;

  RETURN 'OF-' || LPAD(v_number::text, GREATEST(3, length(v_number::text)), '0');
END;
$function$;

-- =============================================================================
-- 5. Whose attest can count, and the account merge's ranking of roles
-- =============================================================================

CREATE OR REPLACE FUNCTION public.supplier_invoice_attest_ruling(p_company_id uuid, p_invoice_id uuid, p_user_id uuid, p_via_key boolean DEFAULT false, p_key_ceiling numeric DEFAULT NULL::numeric)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_invoice record;
  v_policy record;
  v_method text;
  v_amount numeric;
  v_writers uuid[];
  v_members uuid[];
  v_today date := public.stockholm_today();
  v_candidates uuid[];
  v_groups jsonb;
  v_pre_eligible uuid[];
  v_round_start timestamptz;
  v_pre_slots uuid[];
  v_pre_met boolean;
  v_eligible uuid[];
  v_approved uuid[];
  v_stage_set uuid[];
  v_slot uuid;
  v_on_behalf_of uuid;
  v_limit numeric;
  v_levels boolean;
  v_ceiling numeric := CASE WHEN p_key_ceiling > 0 THEN p_key_ceiling END;
  v_applied numeric;
  v_steps integer;
  v_covering boolean;
  v_after uuid[];
  v_eligible_after uuid[];
  v_supplier_rule text;
BEGIN
  SELECT si.user_id, si.supplier_id, si.is_credit_note, si.currency, si.total, si.total_sek, si.exchange_rate
    INTO v_invoice
    FROM public.supplier_invoices si
   WHERE si.id = p_invoice_id AND si.company_id = p_company_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('kind', 'refused', 'code', 'SI_NOT_FOUND');
  END IF;

  -- Whose attest can count (isAttestRole): those who keep the books (owner,
  -- admin, member: isBookkeepingWriterRole), and viewers and attesters, who
  -- attest only where the policy names them. Anyone else is no attester.
  v_writers := ARRAY(
    SELECT m.user_id FROM public.company_members m
     WHERE m.company_id = p_company_id AND m.role IN ('owner', 'admin', 'member'));
  v_members := ARRAY(
    SELECT m.user_id FROM public.company_members m
     WHERE m.company_id = p_company_id AND m.role IN ('owner', 'admin', 'member', 'viewer', 'attester'));
  IF p_user_id IS NULL OR NOT (p_user_id = ANY (v_members)) THEN
    RETURN jsonb_build_object('kind', 'refused', 'code', 'FORBIDDEN', 'reason', 'not_member');
  END IF;

  SELECT s.accounting_method INTO v_method FROM public.company_settings s WHERE s.company_id = p_company_id;
  SELECT p.enabled, p.threshold_amount, p.mode, p.attesters, p.preparer_may_attest, p.two_step_from_sek, p.supplier_rules
    INTO v_policy
    FROM public.company_attest_policies p
   WHERE p.company_id = p_company_id;

  -- invoiceTotalSek: the stored SEK total, the total of a SEK invoice, the
  -- total at the invoice's rate; NULL without a rate. To the öre.
  v_amount := round(abs(CASE
    WHEN v_invoice.total_sek IS NOT NULL AND v_invoice.total_sek <> 'NaN'::numeric THEN v_invoice.total_sek
    WHEN v_invoice.currency = 'SEK' THEN v_invoice.total
    WHEN v_invoice.exchange_rate IS NULL OR v_invoice.exchange_rate <= 0 THEN NULL
    ELSE v_invoice.total * v_invoice.exchange_rate
  END), 2);

  -- The supplier's own rule ('always' or 'never'), or 'threshold' when it
  -- has none (supplierAttestRule).
  v_supplier_rule := coalesce(v_policy.supplier_rules ->> v_invoice.supplier_id::text, 'threshold');

  -- invoiceNeedsAttest: the policy is on, faktureringsmetoden, a payable,
  -- not from a supplier that never needs attest, and from a supplier that
  -- always needs it or at or above the threshold (or no threshold, or an
  -- amount that cannot be judged).
  IF NOT (coalesce(v_policy.enabled, false)
          AND coalesce(v_method, '') <> 'cash'
          AND NOT coalesce(v_invoice.is_credit_note, false)
          AND v_supplier_rule <> 'never'
          AND (v_supplier_rule = 'always'
               OR v_policy.threshold_amount IS NULL OR v_amount IS NULL OR v_amount >= v_policy.threshold_amount)) THEN
    -- No policy governs the invoice: the one click it was before the policy,
    -- which only someone who keeps the books gives (deciderRefusal).
    IF NOT (p_user_id = ANY (v_writers)) THEN
      RETURN jsonb_build_object('kind', 'refused', 'code', 'FORBIDDEN', 'reason', 'read_only');
    END IF;
    RETURN jsonb_build_object('kind', 'unrestricted', 'amount_sek', v_amount);
  END IF;

  -- Who the user may act for today: themselves, then each attester whose
  -- substitute they are (company_attest_substitutes), by id.
  v_candidates := ARRAY[p_user_id] || ARRAY(
    SELECT DISTINCT s.user_id FROM public.company_attest_substitutes s
     WHERE s.company_id = p_company_id AND s.substitute_user_id = p_user_id AND s.user_id <> p_user_id
       AND v_today BETWEEN s.starts_on AND s.ends_on
     ORDER BY s.user_id);
  v_groups := public.supplier_invoice_pre_attest_groups(p_company_id, p_invoice_id);

  -- Neither the user nor anyone they stand in for attests the invoice at any step.
  IF NOT EXISTS (
    SELECT 1 FROM unnest(v_candidates) AS c(user_id)
     WHERE c.user_id = ANY (v_policy.attesters)
        OR EXISTS (
          SELECT 1 FROM jsonb_array_elements(v_groups) AS g(item), jsonb_array_elements_text(g.item->'attesters') AS a(id)
           WHERE a.id::uuid = c.user_id)
  ) THEN
    RETURN jsonb_build_object('kind', 'refused', 'code', 'ATTEST_NOT_ALLOWED', 'reason', 'not_attester');
  END IF;
  IF NOT v_policy.preparer_may_attest AND v_invoice.user_id = p_user_id THEN
    RETURN jsonb_build_object('kind', 'refused', 'code', 'ATTEST_NOT_ALLOWED', 'reason', 'registrant');
  END IF;

  -- The round: the decisions after the latest rejection.
  SELECT max(t.decided_at) INTO v_round_start
    FROM public.supplier_invoice_attestations t
   WHERE t.company_id = p_company_id AND t.supplier_invoice_id = p_invoice_id AND t.decision = 'rejected';
  IF EXISTS (
    SELECT 1 FROM public.supplier_invoice_attestations t
     WHERE t.company_id = p_company_id AND t.supplier_invoice_id = p_invoice_id
       AND t.decision = 'approved' AND t.user_id = p_user_id
       AND (v_round_start IS NULL OR t.decided_at > v_round_start)
  ) THEN
    RETURN jsonb_build_object('kind', 'refused', 'code', 'ATTEST_ALREADY_GIVEN');
  END IF;

  -- Förattest: who may give it (the groups' attesters, without the
  -- registrant unless allowed, still members), and whose it is this round.
  -- An approval counts as the attester it was given for.
  v_pre_eligible := ARRAY(
    SELECT DISTINCT a.id::uuid
      FROM jsonb_array_elements(v_groups) AS g(item), jsonb_array_elements_text(g.item->'attesters') AS a(id)
     WHERE (v_policy.preparer_may_attest OR a.id::uuid <> v_invoice.user_id) AND a.id::uuid = ANY (v_members));
  v_pre_slots := ARRAY(
    SELECT DISTINCT coalesce(t.on_behalf_of, t.user_id) FROM public.supplier_invoice_attestations t
     WHERE t.company_id = p_company_id AND t.supplier_invoice_id = p_invoice_id
       AND t.decision = 'approved' AND t.stage = 'pre' AND (v_round_start IS NULL OR t.decided_at > v_round_start)
       AND coalesce(t.on_behalf_of, t.user_id) = ANY (v_pre_eligible));
  v_pre_met := public.attest_pre_groups_met(v_groups, v_pre_slots);

  -- eligibleAttesters: the attesters, without the registrant unless allowed,
  -- who are still members whose attest can count, less whoever gave a
  -- förattest this round. Only their approvals (as 'final') count.
  v_eligible := ARRAY(
    SELECT DISTINCT a.user_id FROM unnest(v_policy.attesters) AS a(user_id)
     WHERE (v_policy.preparer_may_attest OR a.user_id <> v_invoice.user_id)
       AND a.user_id = ANY (v_members)
       AND NOT (a.user_id = ANY (v_pre_slots)));
  v_approved := ARRAY(
    SELECT DISTINCT coalesce(t.on_behalf_of, t.user_id) FROM public.supplier_invoice_attestations t
     WHERE t.company_id = p_company_id AND t.supplier_invoice_id = p_invoice_id
       AND t.decision = 'approved' AND t.stage IS DISTINCT FROM 'pre'
       AND (v_round_start IS NULL OR t.decided_at > v_round_start)
       AND coalesce(t.on_behalf_of, t.user_id) = ANY (v_eligible));

  -- Who the step the invoice is at still needs: the eligible attesters of
  -- the groups without a förattest, else the attesters.
  v_stage_set := CASE WHEN v_pre_met THEN v_eligible ELSE ARRAY(
    SELECT DISTINCT a.id::uuid
      FROM jsonb_array_elements(v_groups) AS g(item), jsonb_array_elements_text(g.item->'attesters') AS a(id)
     WHERE a.id::uuid = ANY (v_pre_eligible)
       AND NOT EXISTS (
         SELECT 1 FROM jsonb_array_elements_text(g.item->'attesters') AS b(id) WHERE b.id::uuid = ANY (v_pre_slots))) END;
  SELECT c.user_id INTO v_slot
    FROM unnest(v_candidates) WITH ORDINALITY AS c(user_id, n)
   WHERE c.user_id = ANY (v_stage_set) AND NOT (c.user_id = ANY (v_pre_slots || v_approved))
   ORDER BY c.n
   LIMIT 1;
  IF v_slot IS NULL THEN
    IF EXISTS (SELECT 1 FROM unnest(v_candidates) AS c(user_id) WHERE c.user_id = ANY (v_stage_set)) THEN
      RETURN jsonb_build_object('kind', 'refused', 'code', 'ATTEST_ALREADY_GIVEN');
    END IF;
    RETURN jsonb_build_object('kind', 'refused', 'code', 'ATTEST_NOT_ALLOWED', 'reason', 'other_step');
  END IF;
  v_on_behalf_of := CASE WHEN v_slot <> p_user_id THEN v_slot END;

  -- The levels.
  v_levels := v_policy.two_step_from_sek IS NOT NULL OR EXISTS (
    SELECT 1 FROM public.company_attest_limits l
     WHERE l.company_id = p_company_id AND l.scope = 'supplier_invoice' AND l.max_amount_sek IS NOT NULL
       AND l.user_id = ANY (v_policy.attesters));
  v_steps := CASE
    WHEN v_policy.two_step_from_sek IS NOT NULL AND (v_amount IS NULL OR v_amount >= v_policy.two_step_from_sek) THEN 2
    ELSE 1 END;

  IF NOT v_pre_met THEN
    -- A förattest: no limit applies. It completes the policy only when it
    -- gives the last group its förattest and the attest is already there
    -- (attesters given before the förattest was asked for).
    v_eligible_after := ARRAY(SELECT e.user_id FROM unnest(v_eligible) AS e(user_id) WHERE e.user_id <> v_slot);
    v_covering := EXISTS (
      SELECT 1 FROM unnest(v_approved) AS a(user_id)
        LEFT JOIN public.company_attest_limits l
          ON l.company_id = p_company_id AND l.user_id = a.user_id AND l.scope = 'supplier_invoice'
       WHERE l.max_amount_sek IS NULL OR (v_amount IS NOT NULL AND v_amount <= l.max_amount_sek));
    RETURN jsonb_build_object(
      'kind', 'record',
      'satisfies',
        public.attest_pre_groups_met(v_groups, v_pre_slots || v_slot)
        AND cardinality(v_eligible_after) > 0
        AND (v_policy.mode <> 'all' OR NOT EXISTS (SELECT 1 FROM unnest(v_eligible_after) AS e(user_id) WHERE NOT (e.user_id = ANY (v_approved))))
        AND cardinality(v_approved) >= v_steps
        AND v_covering,
      'step', cardinality(v_pre_slots) + cardinality(v_approved) + 1,
      'steps', v_steps,
      'limit_sek', NULL,
      'amount_sek', v_amount,
      'stage', 'pre',
      'on_behalf_of', v_on_behalf_of);
  END IF;

  -- The attest: the limit of the attester the approval counts for.
  SELECT l.max_amount_sek INTO v_limit
    FROM public.company_attest_limits l
   WHERE l.company_id = p_company_id AND l.user_id = v_slot AND l.scope = 'supplier_invoice';
  -- LEAST ignores NULL: no limit on one side leaves the other.
  v_applied := CASE WHEN coalesce(p_via_key, false) AND v_levels THEN least(v_limit, v_ceiling) ELSE v_limit END;

  IF coalesce(p_via_key, false) AND v_levels
     AND NOT (v_applied IS NULL OR (v_amount IS NOT NULL AND v_amount <= v_applied)) THEN
    RETURN jsonb_build_object('kind', 'refused', 'code', 'ATTEST_LIMIT_EXCEEDED', 'reason', 'key_limit',
                              'limit_sek', v_applied, 'amount_sek', v_amount);
  END IF;

  v_covering := EXISTS (
    SELECT 1 FROM unnest(v_approved) AS a(user_id)
      LEFT JOIN public.company_attest_limits l
        ON l.company_id = p_company_id AND l.user_id = a.user_id AND l.scope = 'supplier_invoice'
     WHERE l.max_amount_sek IS NULL OR (v_amount IS NOT NULL AND v_amount <= l.max_amount_sek));

  -- Mode 'any': an approval whose limit does not cover the amount counts
  -- only while the round has room for someone besides the covering approver
  -- it still needs.
  IF v_policy.mode <> 'all'
     AND NOT (v_limit IS NULL OR (v_amount IS NOT NULL AND v_amount <= v_limit))
     AND v_steps - cardinality(v_approved) - (CASE WHEN v_covering THEN 0 ELSE 1 END) <= 0 THEN
    RETURN jsonb_build_object('kind', 'refused', 'code', 'ATTEST_LIMIT_EXCEEDED', 'reason', 'limit',
                              'limit_sek', v_limit, 'amount_sek', v_amount);
  END IF;

  v_after := v_approved || v_slot;
  RETURN jsonb_build_object(
    'kind', 'record',
    'satisfies',
      cardinality(v_eligible) > 0
      AND (v_policy.mode <> 'all' OR NOT EXISTS (SELECT 1 FROM unnest(v_eligible) AS e(user_id) WHERE NOT (e.user_id = ANY (v_after))))
      AND cardinality(v_after) >= v_steps
      AND (v_covering OR v_limit IS NULL OR (v_amount IS NOT NULL AND v_amount <= v_limit)),
    'step', cardinality(v_pre_slots) + cardinality(v_approved) + 1,
    'steps', v_steps,
    'limit_sek', v_applied,
    'amount_sek', v_amount,
    'stage', 'final',
    'on_behalf_of', v_on_behalf_of);
END;
$function$;

CREATE OR REPLACE FUNCTION public.account_merge_company_role_rank(p_role text)
 RETURNS integer
 LANGUAGE sql
 IMMUTABLE
 SET search_path TO ''
AS $function$
  SELECT CASE p_role
    WHEN 'owner' THEN 4
    WHEN 'admin' THEN 3
    WHEN 'member' THEN 2
    WHEN 'viewer' THEN 1
    WHEN 'invoicer' THEN 1
    WHEN 'attester' THEN 1
    ELSE 0
  END
$function$;

-- =============================================================================
-- 6. What the role reads itself: its company and its own membership
-- =============================================================================
CREATE OR REPLACE FUNCTION public.attester_company_ids()
  RETURNS SETOF uuid
  LANGUAGE sql
  STABLE SECURITY DEFINER
  SET search_path TO 'public'
AS $function$
  SELECT cm.company_id
  FROM public.company_members cm
  JOIN public.companies c ON c.id = cm.company_id
  WHERE cm.user_id = auth.uid()
    AND cm.role = 'attester'
    AND c.archived_at IS NULL;
$function$;

REVOKE ALL ON FUNCTION public.attester_company_ids() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.attester_company_ids() TO authenticated, service_role;

-- =============================================================================
-- 1, 6, 7 and 8. What changes a table: the role value and the read policies
-- =============================================================================
-- Each of these locks its table, and row level security reads company_members
-- and companies on nearly every request. So they come last in the file, every
-- table is locked before the first change, the two busiest last, and no lock
-- is waited for longer than half a second at a time (precedent
-- 20261230151021).
DO $$
BEGIN
  PERFORM set_config('lock_timeout', '500ms', true);
  FOR attempt IN 1..20 LOOP
    BEGIN
      LOCK TABLE
        public.webhooks,
        public.invoice_deliveries,
        public.company_invitations,
        public.companies,
        public.company_members
        IN ACCESS EXCLUSIVE MODE;
      EXIT;
    EXCEPTION WHEN lock_not_available THEN
      IF attempt = 20 THEN
        RAISE;
      END IF;
      PERFORM pg_sleep(1);
    END;
  END LOOP;

  -- 1. The role value
  ALTER TABLE public.company_members DROP CONSTRAINT company_members_role_check;
  ALTER TABLE public.company_members ADD CONSTRAINT company_members_role_check
    CHECK (role IN ('owner', 'admin', 'member', 'viewer', 'invoicer', 'attester'));

  ALTER TABLE public.company_invitations DROP CONSTRAINT company_invitations_role_check;
  ALTER TABLE public.company_invitations ADD CONSTRAINT company_invitations_role_check
    CHECK (role IN ('admin', 'member', 'viewer', 'invoicer', 'attester'));

  -- 6. The role's company and the person's own membership
  CREATE POLICY companies_select_attester ON public.companies
    FOR SELECT TO authenticated USING (id IN (SELECT public.attester_company_ids()));

  CREATE POLICY company_members_select_attester_self ON public.company_members
    FOR SELECT TO authenticated USING (
      user_id = auth.uid()
      AND company_id IN (SELECT public.attester_company_ids())
    );

  -- 7. Webhooks: their URLs and events are the company's integration settings
  ALTER POLICY "Members can view company webhooks" ON public.webhooks
    USING (
      company_id IN (
        SELECT company_members.company_id
        FROM public.company_members
        WHERE company_members.user_id = auth.uid()
          AND company_members.role IN ('owner', 'admin', 'member', 'viewer')
      )
    );

  -- 8. Sent invoice mails: the sender's own, while their role reads or invoices
  ALTER POLICY invoice_deliveries_select ON public.invoice_deliveries
    USING (
      company_id = public.current_active_company_id()
      AND user_id = (SELECT auth.uid())
      AND (
        company_id IN (SELECT public.user_company_ids())
        OR company_id IN (SELECT public.invoicer_company_ids())
      )
    );
END;
$$;

NOTIFY pgrst, 'reload schema';
