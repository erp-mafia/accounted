-- A byrå admin reopens a client's closed fiscal year, as the owner does.
--
-- reopen_closed_fiscal_year (20261018120000) let the company owner alone undo
-- a bokslut whose årsredovisning is not signed, adopted or filed. In a byrå's
-- client company the person who does the bokslut is often not the owner: the
-- byrå's owners and admins hold the company role admin there
-- (sync_team_member_to_companies). They may now reopen too, so a revisor's
-- remarks on a draft can be booked in the year they belong to.
--
-- fiscal_year_reopener is the one answer to who may: the company owner, or a
-- company admin who is an owner or admin of the byrå (teams.kind = 'byra') that
-- manages the company. Every other admin, also a member of the byrå made admin
-- in the one company, and every member and viewer is refused as before.
--
-- Both functions keep their gates, their row locks and their typed
-- confirmation. The audit_log row says which of the two confirmed: its opening
-- words and new_state.confirmation.confirmed_by. No table, trigger, policy or
-- existing row is changed.
--
-- pg-test: tests/pg/fiscal-year-reopen.pg.test.ts

CREATE OR REPLACE FUNCTION public.fiscal_year_reopener(
  p_company_id uuid,
  p_user_id    uuid
)
 RETURNS text
 LANGUAGE sql
 STABLE
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
  SELECT CASE
           WHEN cm.role = 'owner' THEN 'owner'
           WHEN cm.role = 'admin' AND EXISTS (
             SELECT 1
               FROM public.companies c
               JOIN public.teams t ON t.id = c.team_id AND t.kind = 'byra'
               JOIN public.team_members tm ON tm.team_id = t.id AND tm.user_id = cm.user_id
                AND tm.role IN ('owner', 'admin')
              WHERE c.id = cm.company_id
           ) THEN 'byra_admin'
         END
    FROM public.company_members cm
   WHERE cm.company_id = p_company_id
     AND cm.user_id = p_user_id;
$function$;

REVOKE ALL ON FUNCTION public.fiscal_year_reopener(uuid, uuid)
  FROM PUBLIC, anon, authenticated;

COMMENT ON FUNCTION public.fiscal_year_reopener(uuid, uuid) IS
  'Who may reopen a fiscal year closed with a bokslut: owner (the company owner), byra_admin (a company admin who is an owner or admin of the byrå that manages the company) or null. Internal to get_fiscal_year_reopen_eligibility and reopen_closed_fiscal_year. Not client-callable.';

CREATE OR REPLACE FUNCTION public.get_fiscal_year_reopen_eligibility(
  p_company_id uuid,
  p_period_id  uuid,
  p_user_id    uuid DEFAULT NULL
)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_actor    uuid;
  v_reopener text;
BEGIN
  IF auth.role() = 'service_role' THEN
    v_actor := COALESCE(p_user_id, auth.uid());
  ELSE
    v_actor := auth.uid();
  END IF;

  v_reopener := public.fiscal_year_reopener(p_company_id, v_actor);
  IF v_reopener IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'code', 'FISCAL_YEAR_REOPEN_FORBIDDEN');
  END IF;

  RETURN public.fiscal_year_reopen_snapshot(p_company_id, p_period_id);
END;
$function$;

REVOKE EXECUTE ON FUNCTION public.get_fiscal_year_reopen_eligibility(uuid, uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_fiscal_year_reopen_eligibility(uuid, uuid, uuid) TO authenticated, service_role;

COMMENT ON FUNCTION public.get_fiscal_year_reopen_eligibility(uuid, uuid, uuid) IS
  'Preview for reopen_closed_fiscal_year, for the ones who may reopen (fiscal_year_reopener). p_user_id is honored only for service_role callers.';

CREATE OR REPLACE FUNCTION public.reopen_closed_fiscal_year(
  p_company_id          uuid,
  p_period_id           uuid,
  p_confirmed_name      text,
  p_confirm_not_adopted boolean,
  p_user_id             uuid DEFAULT NULL
)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_actor       uuid;
  v_reopener    text;
  v_period      record;
  v_snapshot    jsonb;
  v_superseded  uuid[] := '{}';
  v_voided      uuid[] := '{}';
  v_next_id     uuid;
BEGIN
  IF auth.role() = 'service_role' THEN
    v_actor := COALESCE(p_user_id, auth.uid());
  ELSE
    v_actor := auth.uid();
  END IF;

  v_reopener := public.fiscal_year_reopener(p_company_id, v_actor);
  IF v_reopener IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'code', 'FISCAL_YEAR_REOPEN_FORBIDDEN');
  END IF;

  -- Serialize against lock/close/year-end on the same year, and against a
  -- signature landing between the check and the supersede.
  SELECT id, name, period_start, period_end, is_closed, closed_at, locked_at, closing_entry_id
    INTO v_period
    FROM public.fiscal_periods
   WHERE id = p_period_id
     AND company_id = p_company_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'code', 'FISCAL_YEAR_REOPEN_NOT_FOUND');
  END IF;

  PERFORM 1 FROM public.annual_report_versions
   WHERE company_id = p_company_id AND fiscal_period_id = p_period_id
   FOR UPDATE;
  PERFORM 1 FROM public.arsredovisning_signature_requests
   WHERE company_id = p_company_id AND fiscal_period_id = p_period_id
   FOR UPDATE;

  v_snapshot := public.fiscal_year_reopen_snapshot(p_company_id, p_period_id);
  IF NOT (v_snapshot ->> 'ok')::boolean THEN
    RETURN v_snapshot;
  END IF;
  IF NOT (v_snapshot ->> 'eligible')::boolean THEN
    RETURN jsonb_build_object(
      'ok', false,
      'code', 'FISCAL_YEAR_REOPEN_INELIGIBLE',
      'blockers', v_snapshot -> 'blockers'
    );
  END IF;

  IF p_confirm_not_adopted IS DISTINCT FROM true THEN
    RETURN jsonb_build_object('ok', false, 'code', 'FISCAL_YEAR_REOPEN_CONFIRMATION_REQUIRED');
  END IF;
  IF btrim(coalesce(p_confirmed_name, '')) IS DISTINCT FROM btrim(v_period.name) THEN
    RETURN jsonb_build_object('ok', false, 'code', 'FISCAL_YEAR_REOPEN_CONFIRMATION_MISMATCH');
  END IF;

  -- The unsigned report and its open signature slots are void: the numbers
  -- they show are about to change. Same transition as re-finalizing; the
  -- rows stay as history. Requests are not marked declined (that records a
  -- board member refusing to sign); a superseded version cannot be signed
  -- (enforce_annual_report_signature_version_state).
  SELECT coalesce(array_agg(r.id), '{}') INTO v_voided
    FROM public.arsredovisning_signature_requests r
    JOIN public.annual_report_versions v ON v.id = r.annual_report_version_id
   WHERE r.company_id = p_company_id AND r.fiscal_period_id = p_period_id
     AND r.status = 'pending' AND r.signed_at IS NULL
     AND v.status = 'ready_for_signature';

  WITH superseded AS (
    UPDATE public.annual_report_versions
       SET status = 'superseded'
     WHERE company_id = p_company_id
       AND fiscal_period_id = p_period_id
       AND status = 'ready_for_signature'
    RETURNING id
  )
  SELECT coalesce(array_agg(id), '{}') INTO v_superseded FROM superseded;

  -- Open and unlock the year. closing_entry_id stays until the engine has
  -- posted its storno: the immutability trigger only lets it go then.
  UPDATE public.fiscal_periods
     SET is_closed = false,
         closed_at = NULL,
         locked_at = NULL
   WHERE id = p_period_id
     AND company_id = p_company_id
     AND (is_closed OR locked_at IS NOT NULL);

  v_next_id := NULLIF(v_snapshot #>> '{next_period,id}', '')::uuid;
  IF v_next_id IS NOT NULL THEN
    UPDATE public.fiscal_periods
       SET continuity_verified = NULL
     WHERE id = v_next_id
       AND company_id = p_company_id;
  END IF;

  INSERT INTO public.audit_log (
    user_id, company_id, action, table_name, record_id, actor_id,
    old_state, new_state, description
  ) VALUES (
    v_actor, p_company_id, 'UPDATE', 'fiscal_periods', p_period_id, v_actor,
    jsonb_build_object(
      'is_closed', v_period.is_closed,
      'closed_at', v_period.closed_at,
      'locked_at', v_period.locked_at,
      'closing_entry_id', v_period.closing_entry_id
    ),
    jsonb_build_object(
      'is_closed', false,
      'closed_at', NULL,
      'locked_at', NULL,
      'resumed', (v_snapshot ->> 'resume')::boolean,
      'entries_to_reverse', v_snapshot -> 'entries',
      'superseded_annual_report_version_ids', to_jsonb(v_superseded),
      'voided_signature_request_ids', to_jsonb(v_voided),
      'confirmation', jsonb_build_object(
        'confirmed_name', p_confirmed_name,
        'annual_report_not_signed_adopted_or_filed', true,
        'confirmed_by', v_reopener
      ),
      'registry', v_snapshot -> 'registry'
    ),
    CASE v_reopener
      WHEN 'owner' THEN 'Fiscal year reopened by the owner: '
      ELSE 'Fiscal year reopened by a byrå admin: '
    END || v_period.name || ' ('
      || v_period.period_start || ' to ' || v_period.period_end
      || '). ' || CASE v_reopener WHEN 'owner' THEN 'The owner' ELSE 'The byrå admin' END
      || ' confirmed the årsredovisning was not signed, adopted at a stämma or filed; '
      || 'the year-end closing is reversed by storno, nothing is deleted.'
  );

  RETURN jsonb_build_object(
    'ok', true,
    'period_name', v_period.name,
    'resumed', (v_snapshot ->> 'resume')::boolean,
    'closing_entry_id', v_period.closing_entry_id,
    'entries', v_snapshot -> 'entries',
    'next_period_id', v_next_id,
    'superseded_version_ids', to_jsonb(v_superseded),
    'voided_signature_request_ids', to_jsonb(v_voided)
  );
END;
$function$;

REVOKE EXECUTE ON FUNCTION public.reopen_closed_fiscal_year(uuid, uuid, text, boolean, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.reopen_closed_fiscal_year(uuid, uuid, text, boolean, uuid) TO authenticated, service_role;

COMMENT ON FUNCTION public.reopen_closed_fiscal_year(uuid, uuid, text, boolean, uuid) IS
  'Reopen of a fiscal year closed with a year-end run in Accounted, by the company owner or an admin of the byrå that manages the company (fiscal_year_reopener), while its årsredovisning has no legal weight (no submission, no signature, not registered at Bolagsverket per a fresh TIC snapshot). Supersedes a ready_for_signature version, opens and unlocks the year, resets the next year''s continuity flag and writes the confirmation to audit_log. The engine then reverses the closing entry, the next year''s IB and omföring, and the currency revaluation by storno, and detaches closing_entry_id. p_user_id honored only for service_role callers.';

NOTIFY pgrst, 'reload schema';
