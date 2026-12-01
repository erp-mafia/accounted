-- An Open Payments connection takes over the older rows of its bank when its
-- accounts are saved, not when its consent turns valid.
--
-- finalize_open_payments_consent made a valid consent's row await account
-- selection and, in the same call, superseded every older Open Payments row of
-- the bank reading the same accounts (supersede_bank_connections: revoked,
-- session nulled, transactions and cash rows moved off). That happened before
-- the person had chosen a single account. A company that connected a bank it
-- already had a working feed for, and closed the flow at the account step,
-- lost the working connection there; the half-made new one was then removed
-- with the close (disconnect_bank_connection), so no feed was left, and the
-- old consent could not be restored from the row.
--
-- Finalize now only makes the row await selection, adopting the Enable
-- Banking dedup scope as before. The older rows stay exactly as they are until
-- the selection is saved: lib/bank-feed/service.ts (saveSelection) then calls
-- supersede_bank_connections for the connection, as the switch from Enable
-- Banking already hands its row over at that step
-- (supersede_enable_banking_connection). The body is the one from migration
-- 20261101180000 (the newest, as in production) without the supersede; the
-- answer keeps its shape, with nothing superseded. Same signature, so the
-- grants stay as they are.
--
-- pg-test: covered-by tests/pg/bank-reconnect-keeps-feed.pg.test.ts

CREATE OR REPLACE FUNCTION public.finalize_open_payments_consent(p_company_id uuid, p_user_id uuid, p_connection_id uuid, p_consent_id text, p_consent_expires timestamp with time zone, p_accounts jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
DECLARE
  v_connection public.bank_connections; v_account jsonb; v_next jsonb := '[]';
  v_iban text; v_scopes text[]; v_kept jsonb;
BEGIN
  IF nullif(p_consent_id,'') IS NULL OR jsonb_typeof(p_accounts) IS DISTINCT FROM 'array'
    OR EXISTS(SELECT 1 FROM jsonb_array_elements(p_accounts) a WHERE jsonb_typeof(a) <> 'object'
      OR nullif(a->>'uid','') IS NULL OR coalesce(a->>'currency','') !~ '^[A-Z]{3}$'
      OR jsonb_typeof(a->'enabled') IS DISTINCT FROM 'boolean')
    OR EXISTS(SELECT 1 FROM jsonb_array_elements(p_accounts) a GROUP BY a->>'uid' HAVING count(*) > 1) THEN
    RAISE EXCEPTION 'BANK_CONSENT_INPUT_INVALID' USING ERRCODE = '22023';
  END IF;
  PERFORM public.lock_cash_account_company(p_company_id);
  IF p_user_id IS NULL OR (auth.uid() IS NOT NULL AND auth.uid() IS DISTINCT FROM p_user_id)
    OR NOT EXISTS(SELECT 1 FROM public.company_members WHERE company_id = p_company_id
      AND user_id = p_user_id AND role IN ('owner','admin','member')) THEN
    RAISE EXCEPTION 'BANK_CONSENT_ACTOR_DENIED' USING ERRCODE = '42501';
  END IF;
  PERFORM 1 FROM public.bank_connections WHERE company_id = p_company_id ORDER BY id FOR UPDATE;
  PERFORM 1 FROM public.cash_accounts WHERE company_id = p_company_id ORDER BY id FOR UPDATE;
  SELECT * INTO v_connection FROM public.bank_connections WHERE company_id = p_company_id AND id = p_connection_id;
  IF NOT FOUND OR v_connection.aggregator <> 'open_payments' THEN
    RAISE EXCEPTION 'BANK_CONNECTION_NOT_FOUND' USING ERRCODE = 'P0002';
  END IF;
  IF v_connection.session_id IS DISTINCT FROM p_consent_id OR v_connection.superseded_by IS NOT NULL THEN
    RAISE EXCEPTION 'BANK_CONSENT_CHANGED' USING ERRCODE = 'PT409';
  END IF;
  -- A second poll that also saw the consent valid finds the work done.
  IF v_connection.status IN ('pending_selection','active') THEN
    RETURN jsonb_build_object('connection_id',v_connection.id,'accounts',coalesce(v_connection.accounts_data,'[]'),
      'superseded','[]'::jsonb,'already_finalized',true);
  END IF;
  IF v_connection.status <> 'pending' THEN
    RAISE EXCEPTION 'BANK_CONSENT_CHANGED' USING ERRCODE = 'PT409';
  END IF;

  FOR v_account IN SELECT value FROM jsonb_array_elements(p_accounts) LOOP
    -- Selection and scope are owned here and by the account picker, never the caller.
    v_account := v_account - ARRAY['ledger_account','dedup_scope','claimed_by_company_id',
      'claimed_by_company_name','deselected_elsewhere'];
    v_iban := public.normalize_iban(v_account->>'iban');
    IF v_iban IS NOT NULL THEN
      SELECT array_agg(DISTINCT a->>'dedup_scope' ORDER BY a->>'dedup_scope') INTO v_scopes
      FROM public.bank_connections b CROSS JOIN LATERAL jsonb_array_elements(coalesce(b.accounts_data,'[]')) a
      WHERE b.company_id = p_company_id AND b.id <> p_connection_id AND b.aggregator <> 'open_payments'
        AND public.normalize_iban(a->>'iban') = v_iban
        AND upper(coalesce(nullif(a->>'currency',''),'SEK')) = upper(v_account->>'currency')
        AND nullif(a->>'dedup_scope','') IS NOT NULL;
      IF cardinality(v_scopes) = 1 THEN
        v_account := v_account || jsonb_build_object('dedup_scope',v_scopes[1]);
      END IF;
    END IF;
    v_next := v_next || jsonb_build_array(v_account);
  END LOOP;

  -- The selection step still needs three facts of the attempt: the Enable
  -- Banking row a switch replaces, the bank's extended history window, and
  -- whether this consent only lists accounts (Svea: a second consent naming
  -- the chosen accounts follows before anything can be read).
  v_kept := jsonb_strip_nulls(jsonb_build_object(
    'replace_connection_id', v_connection.consent_attempt->'replace_connection_id',
    'extended_history_days', v_connection.consent_attempt->'extended_history_days',
    'listing_only', v_connection.consent_attempt->'listing_only'));
  UPDATE public.bank_connections SET status = 'pending_selection', accounts_data = v_next,
    consent_expires = p_consent_expires, authorization_id = NULL, error_message = NULL,
    consent_attempt = CASE WHEN v_kept = '{}'::jsonb THEN NULL ELSE jsonb_build_object('selection', v_kept) END
    WHERE company_id = p_company_id AND id = p_connection_id;
  -- The older rows of the bank stay as they are: the connection takes them
  -- over when its accounts are saved (supersede_bank_connections, called by
  -- the selection step).
  RETURN jsonb_build_object('connection_id',p_connection_id,'accounts',v_next,
    'superseded','[]'::jsonb,'already_finalized',false);
END;
$function$;
