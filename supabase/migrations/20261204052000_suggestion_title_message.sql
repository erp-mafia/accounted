-- A suggestion's title in the approver's language.
--
-- Migration 20261204002000 gave pending_operations.title_i18n: the title as a
-- message (the key under pending.titles in src/messages/{sv,en}.json and its
-- values), which the approval queue says in the viewer's language
-- (src/lib/pending-operations/staged-title.ts). Every staging path writes it
-- beside the Swedish title except the suggestions, which stage through
-- stage_company_suggestion with the title as text only.
--
-- New parameter: p_title_i18n jsonb DEFAULT NULL, stored in title_i18n. The
-- stored Swedish title (p_title) is unchanged. A caller that does not pass
-- it stages exactly as before and the queue shows the stored title.
--
-- What does not change: everything else the function does (the advisory
-- lock, the declined, snoozed and open checks, the insert, the suggestion
-- row) and its SECURITY DEFINER, search_path and grants (service_role
-- only). The body is copied from 20261016200600_company_suggestions, the
-- newest definition, and differs only in the title_i18n column.
--
-- Signature: the old one is dropped and the function created anew, so
-- PostgREST never sees two candidates. Deploy window: the application
-- passes p_title_i18n (src/lib/suggestions/stage.ts), which a database
-- without this migration answers with PGRST202; it then stages again
-- without it, so no suggestion is skipped.
--
-- pg-test: tests/pg/company-suggestions.pg.test.ts

DROP FUNCTION IF EXISTS public.stage_company_suggestion(uuid, uuid, text, text, integer, text, text, jsonb, jsonb, text);

CREATE OR REPLACE FUNCTION public.stage_company_suggestion(
  p_company_id uuid,
  p_user_id uuid,
  p_suggestion_key text,
  p_detector text,
  p_rank integer,
  p_operation_type text,
  p_title text,
  p_params jsonb,
  p_preview_data jsonb,
  p_risk_level text,
  p_title_i18n jsonb DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_row public.company_suggestions;
  v_op_status text;
  v_op_id uuid;
BEGIN
  -- Serialise stagers of one key: two events at once (two employees saved
  -- together) must not both find the key free.
  PERFORM pg_advisory_xact_lock(hashtextextended('company-suggestion:' || p_company_id::text || ':' || p_suggestion_key, 0));

  SELECT * INTO v_row
    FROM public.company_suggestions
   WHERE company_id = p_company_id AND suggestion_key = p_suggestion_key
   FOR UPDATE;

  IF v_row.id IS NOT NULL THEN
    IF v_row.state = 'declined' THEN
      RETURN jsonb_build_object('staged', false, 'reason', 'declined', 'suggestion_id', v_row.id);
    END IF;
    IF v_row.state = 'snoozed' AND v_row.snoozed_until > now() THEN
      RETURN jsonb_build_object('staged', false, 'reason', 'snoozed', 'suggestion_id', v_row.id,
                                'snoozed_until', v_row.snoozed_until);
    END IF;
    IF v_row.state = 'open' AND v_row.pending_operation_id IS NOT NULL THEN
      SELECT status INTO v_op_status FROM public.pending_operations WHERE id = v_row.pending_operation_id;
      IF v_op_status IN ('pending', 'committing') THEN
        RETURN jsonb_build_object('staged', false, 'reason', 'open', 'suggestion_id', v_row.id,
                                  'pending_operation_id', v_row.pending_operation_id);
      END IF;
    END IF;
  END IF;

  INSERT INTO public.pending_operations (
    company_id, user_id, operation_type, title, title_i18n, params, preview_data, actor_type, actor_label, risk_level
  )
  VALUES (
    p_company_id, p_user_id, p_operation_type, p_title, p_title_i18n,
    coalesce(p_params, '{}'::jsonb) || jsonb_build_object('suggestion_key', p_suggestion_key),
    coalesce(p_preview_data, '{}'::jsonb),
    'system', 'Accounted', p_risk_level
  )
  RETURNING id INTO v_op_id;

  INSERT INTO public.company_suggestions (company_id, suggestion_key, detector, state, rank, pending_operation_id)
  VALUES (p_company_id, p_suggestion_key, p_detector, 'open', coalesce(p_rank, 0), v_op_id)
  ON CONFLICT (company_id, suggestion_key) DO UPDATE
     SET detector = EXCLUDED.detector,
         state = 'open',
         rank = EXCLUDED.rank,
         pending_operation_id = EXCLUDED.pending_operation_id,
         snoozed_until = NULL,
         decided_at = NULL
  RETURNING * INTO v_row;

  RETURN jsonb_build_object('staged', true, 'suggestion_id', v_row.id, 'pending_operation_id', v_op_id);
END;
$$;

REVOKE ALL ON FUNCTION public.stage_company_suggestion(uuid, uuid, text, text, integer, text, text, jsonb, jsonb, text, jsonb)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.stage_company_suggestion(uuid, uuid, text, text, integer, text, text, jsonb, jsonb, text, jsonb)
  TO service_role;

NOTIFY pgrst, 'reload schema';
