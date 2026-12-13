-- Attest per supplier for supplier invoices.
--
-- Until now only the amount decided whether an invoice needs attest (the
-- policy's threshold_amount). A company wants some suppliers' invoices
-- attested whatever the amount, and the recurring invoices of others to go
-- straight to payment. This adds one choice per supplier to the policy:
-- follow the threshold (no entry, as every supplier does today), always
-- attest, or never attest. Who attests and how (attesters, förattest,
-- limits, two steps, substitutes) is the same for every supplier.
--
-- 1. company_attest_policies.supplier_rules: {supplier id: 'always' |
--    'never'}, at most 1000 suppliers, checked in shape by
--    attest_supplier_rules_valid. Each supplier is one of the company's
--    own: the server checks it on save (ATTEST_SUPPLIER_NOT_FOUND), and
--    guard_attest_supplier_rules holds every writer of the row to it.
--    Empty: every supplier follows the threshold, and the company is ruled
--    exactly as before.
-- 2. The policy's audit logs a save that changes it.
-- 3. supplier_invoice_attest_ruling: the ruling of 20261108180000 (copied
--    unchanged but for the supplier's rule) reads the rule in its
--    invoiceNeedsAttest. A supplier set to never is ruled 'unrestricted',
--    like an invoice under the threshold; one set to always is governed by
--    the policy whatever its amount. A credit note, kontantmetoden and a
--    policy that is off are unchanged: no attest. The TypeScript twin is
--    invoiceNeedsAttest in src/lib/supplier-invoices/attest-policy.ts.
-- 4. save_company_attest_policy takes p_supplier_rules beside the rest;
--    NULL (or left out) keeps what is saved, so code from before this
--    migration still saves.
--
-- Payments are unchanged: they read approved_at, set exactly when the
-- policy is met, and the TypeScript rule for whether an unattested invoice
-- waits (paymentWaitsForAttest) reads the same supplier rule.
--
-- pg-test: tests/pg/supplier-invoice-attest-supplier-rules.pg.test.ts

-- 1. Attest per supplier ------------------------------------------------------------

-- {supplier id: 'always' | 'never'}: at most 1000 suppliers.
CREATE FUNCTION public.attest_supplier_rules_valid(p_value jsonb)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path TO ''
AS $$
  SELECT jsonb_typeof(p_value) = 'object'
     AND (SELECT count(*) FROM jsonb_object_keys(p_value)) <= 1000
     AND NOT EXISTS (
       SELECT 1 FROM jsonb_each(p_value) AS e(key, value)
        WHERE e.key !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
           OR jsonb_typeof(e.value) <> 'string'
           OR (e.value #>> '{}') NOT IN ('always', 'never'))
$$;

REVOKE ALL ON FUNCTION public.attest_supplier_rules_valid(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.attest_supplier_rules_valid(jsonb) TO authenticated, service_role;

ALTER TABLE public.company_attest_policies
  ADD COLUMN supplier_rules jsonb NOT NULL DEFAULT '{}'::jsonb
    CONSTRAINT company_attest_policies_supplier_rules_check
    CHECK (public.attest_supplier_rules_valid(supplier_rules));

COMMENT ON COLUMN public.company_attest_policies.supplier_rules IS
  'Attest per supplier: {supplier id: ''always'' | ''never''}. always: every invoice from the supplier needs attest, whatever the amount; never: none does. A supplier left out follows threshold_amount. Only the company''s own suppliers (guard_attest_supplier_rules).';

-- Whenever the rules change, or the row is moved to another company, every
-- supplier they name must be one of the company's own, whoever writes them:
-- the settings page and the API through save_company_attest_policy, or an
-- owner's or admin's session updating the row itself. A supplier deleted after its rule was saved (only one without
-- invoices can be) leaves its rule behind, inert, until the rules next
-- change; the application drops it then (saveAttestPolicy), so that save
-- passes. A value of the wrong shape is the CHECK's to refuse (23514).
--
-- SECURITY INVOKER on purpose: it only reads, a session sees its own
-- companies' suppliers and the service role every one, and the company_id
-- test decides. The trigger fires whatever EXECUTE grants say, so nobody
-- needs to call the function directly.
CREATE FUNCTION public.guard_attest_supplier_rules()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO ''
AS $$
DECLARE
  v_strangers text[];
BEGIN
  IF NOT coalesce(public.attest_supplier_rules_valid(NEW.supplier_rules), false) THEN
    RETURN NEW;
  END IF;

  SELECT array_agg(k.supplier_id ORDER BY k.supplier_id)
    INTO v_strangers
    FROM jsonb_object_keys(NEW.supplier_rules) AS k(supplier_id)
   WHERE NOT EXISTS (
     SELECT 1 FROM public.suppliers s
      WHERE s.id = k.supplier_id::uuid AND s.company_id = NEW.company_id);
  IF v_strangers IS NOT NULL THEN
    RAISE EXCEPTION 'Attest per leverantör gäller bara företagets egna leverantörer.'
      USING ERRCODE = '23503',
            DETAIL = format('company_attest_policies.supplier_rules: %s is not a supplier of company %s',
                            array_to_string(v_strangers, ', '), NEW.company_id);
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.guard_attest_supplier_rules() FROM PUBLIC, anon, authenticated, service_role;

COMMENT ON FUNCTION public.guard_attest_supplier_rules() IS
  'Refuses a change of company_attest_policies.supplier_rules, or a move of the row to another company, that leaves it naming a supplier which is not one of the company''s own (23503).';

CREATE TRIGGER guard_attest_supplier_rules_insert
  BEFORE INSERT ON public.company_attest_policies
  FOR EACH ROW
  WHEN (NEW.supplier_rules <> '{}'::jsonb)
  EXECUTE FUNCTION public.guard_attest_supplier_rules();

CREATE TRIGGER guard_attest_supplier_rules_update
  BEFORE UPDATE OF supplier_rules, company_id ON public.company_attest_policies
  FOR EACH ROW
  WHEN (NEW.supplier_rules IS DISTINCT FROM OLD.supplier_rules OR NEW.company_id IS DISTINCT FROM OLD.company_id)
  EXECUTE FUNCTION public.guard_attest_supplier_rules();

-- 2. The audit --------------------------------------------------------------------

-- The policy's audit (20261108180000) logs a save that changes a rule; the
-- rule per supplier is one.
DROP TRIGGER audit_company_attest_policies_update ON public.company_attest_policies;
CREATE TRIGGER audit_company_attest_policies_update
  AFTER UPDATE ON public.company_attest_policies
  FOR EACH ROW
  WHEN (
    OLD.enabled IS DISTINCT FROM NEW.enabled
    OR OLD.threshold_amount IS DISTINCT FROM NEW.threshold_amount
    OR OLD.mode IS DISTINCT FROM NEW.mode
    OR OLD.attesters IS DISTINCT FROM NEW.attesters
    OR OLD.preparer_may_attest IS DISTINCT FROM NEW.preparer_may_attest
    OR OLD.two_step_from_sek IS DISTINCT FROM NEW.two_step_from_sek
    OR OLD.pre_attesters IS DISTINCT FROM NEW.pre_attesters
    OR OLD.project_attesters IS DISTINCT FROM NEW.project_attesters
    OR OLD.supplier_rules IS DISTINCT FROM NEW.supplier_rules
  )
  EXECUTE FUNCTION public.audit_company_attest_policies();

-- 3. The ruling reads the supplier's rule ----------------------------------------------

-- As in 20261108180000, plus the supplier's rule in invoiceNeedsAttest.
CREATE OR REPLACE FUNCTION public.supplier_invoice_attest_ruling(
  p_company_id uuid,
  p_invoice_id uuid,
  p_user_id uuid,
  p_via_key boolean DEFAULT false,
  p_key_ceiling numeric DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO ''
AS $$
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
  -- admin, member: isBookkeepingWriterRole), and viewers, who attest only
  -- where the policy names them (crm#1569). Anyone else is no attester.
  v_writers := ARRAY(
    SELECT m.user_id FROM public.company_members m
     WHERE m.company_id = p_company_id AND m.role IN ('owner', 'admin', 'member'));
  v_members := ARRAY(
    SELECT m.user_id FROM public.company_members m
     WHERE m.company_id = p_company_id AND m.role IN ('owner', 'admin', 'member', 'viewer'));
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
$$;

REVOKE ALL ON FUNCTION public.supplier_invoice_attest_ruling(uuid, uuid, uuid, boolean, numeric) FROM PUBLIC, anon, authenticated, service_role;

COMMENT ON FUNCTION public.supplier_invoice_attest_ruling(uuid, uuid, uuid, boolean, numeric) IS
  'The attest rules for supplier invoices in SQL (who may attest, policy, attest per supplier, förattest per project, substitutes, limits, two steps, key cap): what an approval by the user would do. An owner, admin or member attests; a viewer only where the policy names them. Read only; attest_supplier_invoice applies it under the invoice lock. Mirrors deciderRefusal and ruleOnApproval in src/lib/supplier-invoices/attest-service.ts and attest-policy.ts.';

-- 4. The policy saves the rules per supplier --------------------------------------------
DROP FUNCTION public.save_company_attest_policy(uuid, boolean, numeric, text, uuid[], boolean, numeric, jsonb, uuid, uuid[], jsonb);

-- As in 20261108180000, plus p_supplier_rules: NULL (or left out) keeps what
-- is saved.
CREATE FUNCTION public.save_company_attest_policy(
  p_company_id uuid,
  p_enabled boolean,
  p_threshold_amount numeric,
  p_mode text,
  p_attesters uuid[],
  p_preparer_may_attest boolean,
  p_two_step_from_sek numeric,
  p_limits jsonb,
  p_updated_by uuid,
  p_pre_attesters uuid[] DEFAULT NULL,
  p_project_attesters jsonb DEFAULT NULL,
  p_supplier_rules jsonb DEFAULT NULL
)
RETURNS void
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path TO ''
AS $$
BEGIN
  INSERT INTO public.company_attest_policies AS p
    (company_id, enabled, threshold_amount, mode, attesters, preparer_may_attest, two_step_from_sek, updated_by,
     pre_attesters, project_attesters, supplier_rules)
  VALUES
    (p_company_id, p_enabled, p_threshold_amount, p_mode, p_attesters, p_preparer_may_attest, p_two_step_from_sek, p_updated_by,
     coalesce(p_pre_attesters, '{}'::uuid[]), coalesce(p_project_attesters, '{}'::jsonb), coalesce(p_supplier_rules, '{}'::jsonb))
  ON CONFLICT (company_id) DO UPDATE SET
    enabled = EXCLUDED.enabled,
    threshold_amount = EXCLUDED.threshold_amount,
    mode = EXCLUDED.mode,
    attesters = EXCLUDED.attesters,
    preparer_may_attest = EXCLUDED.preparer_may_attest,
    two_step_from_sek = EXCLUDED.two_step_from_sek,
    updated_by = EXCLUDED.updated_by,
    pre_attesters = coalesce(p_pre_attesters, p.pre_attesters),
    project_attesters = coalesce(p_project_attesters, p.project_attesters),
    supplier_rules = coalesce(p_supplier_rules, p.supplier_rules);

  IF p_limits IS NOT NULL AND jsonb_typeof(p_limits) <> 'array' THEN
    RAISE EXCEPTION 'save_company_attest_policy: p_limits must be an array' USING ERRCODE = '22023';
  END IF;

  -- Who changed the limits, for audit_company_attest_limits when no session names them.
  PERFORM set_config('gnubok.attest_limit_actor', coalesce(p_updated_by::text, ''), true);

  -- A limit is an attester's: whoever is no longer one loses theirs.
  DELETE FROM public.company_attest_limits l
   WHERE l.company_id = p_company_id
     AND l.scope = 'supplier_invoice'
     AND NOT (l.user_id = ANY (coalesce(p_attesters, '{}'::uuid[])));

  IF p_limits IS NULL THEN
    RETURN;
  END IF;

  DELETE FROM public.company_attest_limits l
   WHERE l.company_id = p_company_id
     AND l.scope = 'supplier_invoice'
     AND NOT EXISTS (
       SELECT 1 FROM jsonb_array_elements(p_limits) AS e(item) WHERE (e.item->>'user_id')::uuid = l.user_id);

  INSERT INTO public.company_attest_limits AS l (company_id, user_id, scope, max_amount_sek, updated_by)
  SELECT p_company_id, (e.item->>'user_id')::uuid, 'supplier_invoice', (e.item->>'max_amount_sek')::numeric, p_updated_by
    FROM jsonb_array_elements(p_limits) AS e(item)
  ON CONFLICT (company_id, user_id, scope) DO UPDATE
    SET max_amount_sek = EXCLUDED.max_amount_sek,
        updated_by = EXCLUDED.updated_by
    WHERE l.max_amount_sek IS DISTINCT FROM EXCLUDED.max_amount_sek;
END;
$$;

REVOKE ALL ON FUNCTION public.save_company_attest_policy(uuid, boolean, numeric, text, uuid[], boolean, numeric, jsonb, uuid, uuid[], jsonb, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.save_company_attest_policy(uuid, boolean, numeric, text, uuid[], boolean, numeric, jsonb, uuid, uuid[], jsonb, jsonb) TO authenticated, service_role;

COMMENT ON FUNCTION public.save_company_attest_policy(uuid, boolean, numeric, text, uuid[], boolean, numeric, jsonb, uuid, uuid[], jsonb, jsonb) IS
  'Save the attest policy for supplier invoices, its limits per person, its förattest (pre_attesters, project_attesters) and its attest per supplier (supplier_rules), NULL keeping each, in one transaction. SECURITY INVOKER: a session is held to the admin-only RLS policies of both tables.';
