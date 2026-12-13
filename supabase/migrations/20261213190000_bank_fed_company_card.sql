-- A company card the bank connection reads: a card account read
-- through Open Payments or Enable Banking may book on the card's liability
-- account, like a card whose statement is imported as a file.
--
-- Migration 20261028090000 made a company card (cash_accounts kind 'card')
-- a statement-file account only: cash_accounts_card_shape refused a card with
-- an IBAN, a bank connection or a source other than 'manual'. Banks now hand
-- a credit card to the connection as one more account, so it was synced onto
-- a 19xx ledger as if it were a bank account, and a company whose books keep
-- that card's debt on 2890 or 2899 (the account Fortnox and Bokio give a
-- card) could not book or link its rows there.
--
--   cash_accounts_card_shape
--     A card still books on 2480-2489, 2890, 2894, 2896 or 2899 only, is
--     never a customer payee and never the primary account. It may now carry
--     an IBAN, a bank connection and the aggregator as its source. A bank
--     row still never books on a 2xxx account, so the ledger alone still
--     says which kind a row is.
--
--   save_bank_account_selection
--     The single writer of a synced account's ledger account accepts the
--     card ledgers beside 19xx. An account that moves onto a card ledger in
--     place becomes a card, and one that moves from a card ledger onto 19xx
--     a bank account again (its card fields cleared): the kind follows the
--     ledger in the same UPDATE, so the shape CHECK holds row by row. A row
--     parked during a swap waits on a free ledger of its own kind. Everything
--     else is the definition of 20261101180000, unchanged.
--
--   finalize_bank_callback
--     A renewal re-mirrors each account onto the ledger its row already has.
--     A card ledger is accepted there only for a mirror that names the row it
--     keeps (reuse_cash_account_id), so a renewal never creates a card row.
--     Everything else is the definition of 20261110120000, unchanged.
--
--   promote_psd2_cash_account
--     The save binds a synced account to the row that holds the ledger it
--     names. When that is another row and either row is a card, the binding
--     decides the account's kind or the card's ledger, which is owner or
--     admin only (cash_accounts_card_admin_only below): an end-user session
--     that is not owner or admin is refused, failing closed. A row that
--     already is this account passes: one this connection holds (a renewal
--     clears its uid first) or one with the account's IBAN (a renewal or a
--     reconnect on a new connection), so a member's renewal still carries a
--     card over. And an account no row of this connection holds, whose IBAN
--     and currency a card carries, is that card: such a session binds it to
--     that card only, never to another row or a new one. Everything else is
--     the definition of 20261102173000, unchanged.
--
--   cash_accounts_card_admin_only (new trigger)
--     Only an owner or admin decides that a synced account is a company card
--     and which liability account a synced card books on, as ledger-change.ts
--     does in the application. cash_accounts is member-writable and
--     save_bank_account_selection admits a member, so the database refuses
--     an end-user session that is not owner or admin that
--       * changes a row's kind;
--       * inserts or deletes a card with a bank connection or an IBAN;
--       * changes a card's IBAN (the account the card is);
--       * changes the currency or the liability account of a card with a
--         bank connection or an IBAN;
--       * binds a card to a connection and account the connection does not
--         list with the card's own IBAN and currency.
--     The service role, pg_cron and migrations (auth.uid() IS NULL) pass, as
--     for cash_accounts_payee_admin_only, and so do the cascades of a deleted
--     parent (trigger depth > 1), as for bank_connection_accounts_server_only.
--     A member's re-save that leaves a card where it is, a renewal that
--     carries it to the new connection, and a reconnect that binds a card a
--     disconnect released, all by the card's IBAN, still work. A card added
--     by hand (no connection, no IBAN) keeps the rules it had.
--
--   bank_connection_accounts_server_only
--     The binding rule above trusts what accounts_data lists. An end-user
--     session already could not add an account uid; now it cannot change the
--     IBAN or currency of an account already listed either. The server writes
--     both (the callback, session sharing, the Open Payments finalisation);
--     the account picker, the sync result, the supersession and the Svea
--     consent keep them. Everything else is the definition of 20261207021000,
--     unchanged.
--
-- The chart rows a card ledger needs are added by the application before the
-- save (lib/cash-accounts/ledger-change.ts), as when a card is created; the
-- chart rows both functions insert stay 19xx bank accounts only.
--
-- Same signatures, so CREATE OR REPLACE keeps the grants (restated for
-- promote_psd2_cash_account as its newest copy states them). Schema only,
-- no data UPDATE.
--
-- pg-test: tests/pg/bank-fed-company-card.pg.test.ts

-- The table lock first, waiting at most 500 ms a try, as 20261211063030
-- takes it, so the swap never queues the bank pages behind a long
-- transaction. The CHECK is wider than the one it replaces, so every row
-- passes it.
DO $$
BEGIN
  PERFORM set_config('lock_timeout', '500ms', true);
  FOR attempt IN 1..20 LOOP
    BEGIN
      LOCK TABLE public.cash_accounts IN ACCESS EXCLUSIVE MODE;
      EXIT;
    EXCEPTION WHEN lock_not_available THEN
      IF attempt = 20 THEN
        RAISE;
      END IF;
      PERFORM pg_sleep(1);
    END;
  END LOOP;

  ALTER TABLE public.cash_accounts DROP CONSTRAINT cash_accounts_card_shape;
  ALTER TABLE public.cash_accounts ADD CONSTRAINT cash_accounts_card_shape CHECK (
    CASE WHEN kind = 'card' THEN
           ledger_account ~ '^(248[0-9]|289[0469])$'
       AND NOT invoice_payee
       AND NOT is_primary
    ELSE ledger_account !~ '^2' AND card_issuer IS NULL AND card_last4 IS NULL
    END
  );
END;
$$;

COMMENT ON COLUMN public.cash_accounts.kind IS
  'bank: a bank, till or payment-provider clearing account (told apart by ledger range). card: a company card whose rows book against a liability account (2480-2489, 2890, 2894, 2896, 2899), from statement files or from a bank connection.';

-- public.save_bank_account_selection: last full definition in
-- 20261101180000_normalize_iban. Changed: the ledger check, the in-place
-- move (kind follows the ledger) and the parking slot of a swap.
CREATE OR REPLACE FUNCTION public.save_bank_account_selection(p_company_id uuid, p_user_id uuid, p_connection_id uuid, p_expected_token text, p_selections jsonb, p_chart_accounts jsonb DEFAULT '[]'::jsonb, p_initial_sync jsonb DEFAULT NULL::jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
DECLARE
  v_connection public.bank_connections;
  v_account jsonb; v_selection jsonb; v_next jsonb := '[]'; v_entry jsonb;
  v_chart public.chart_of_accounts; v_result jsonb; v_mirrors jsonb := '[]';
  v_enabled integer;
  v_move_ids uuid[]; v_move_ledgers text[]; v_keep_ids uuid[]; v_keep_ledgers text[];
  v_done uuid[]; v_park text;
  v_yield public.cash_accounts; v_carry_primary text; v_yielded jsonb := '[]';
BEGIN
  IF jsonb_typeof(p_selections) IS DISTINCT FROM 'array'
    OR jsonb_typeof(p_chart_accounts) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'BANK_SELECTION_INVALID' USING ERRCODE = '22023';
  END IF;
  -- The first-sync window the user picked: {requested_from, lookback_days}.
  -- CASE, not OR: the casts run only on values the shape checks passed.
  IF p_initial_sync IS NOT NULL AND (CASE
      WHEN jsonb_typeof(p_initial_sync) IS DISTINCT FROM 'object' THEN true
      WHEN jsonb_typeof(p_initial_sync->'lookback_days') IS DISTINCT FROM 'number'
        OR (p_initial_sync->>'lookback_days') !~ '^[0-9]{1,3}$'
        OR coalesce(p_initial_sync->>'requested_from', '') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' THEN true
      ELSE (p_initial_sync->>'lookback_days')::integer NOT BETWEEN 1 AND 365
        OR (p_initial_sync->>'requested_from')::date > current_date
    END) THEN
    RAISE EXCEPTION 'BANK_SELECTION_INVALID' USING ERRCODE = '22023';
  END IF;
  PERFORM public.lock_cash_account_company(p_company_id);
  IF p_user_id IS NULL OR (auth.uid() IS NOT NULL AND p_user_id IS DISTINCT FROM auth.uid())
    OR NOT EXISTS (SELECT 1 FROM public.company_members WHERE company_id = p_company_id AND user_id = p_user_id
      AND role IN ('owner','admin','member')) THEN
    RAISE EXCEPTION 'BANK_SELECTION_ACTOR_DENIED' USING ERRCODE = '42501';
  END IF;
  PERFORM 1 FROM public.bank_connections WHERE company_id = p_company_id ORDER BY id FOR UPDATE;
  PERFORM 1 FROM public.cash_accounts WHERE company_id = p_company_id ORDER BY id FOR UPDATE;
  SELECT * INTO v_connection FROM public.bank_connections WHERE company_id = p_company_id AND id = p_connection_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'BANK_CONNECTION_NOT_FOUND' USING ERRCODE = 'P0002'; END IF;
  IF p_expected_token IS DISTINCT FROM public.bank_configuration_token(p_company_id)
    OR v_connection.status NOT IN ('active','pending_selection')
    OR v_connection.session_id IS NULL OR v_connection.superseded_by IS NOT NULL THEN
    RAISE EXCEPTION 'BANK_CONFIGURATION_CHANGED' USING ERRCODE = 'PT409';
  END IF;
  IF jsonb_array_length(p_selections) <> jsonb_array_length(v_connection.accounts_data)
    OR EXISTS (SELECT 1 FROM jsonb_array_elements(p_selections) s
      WHERE jsonb_typeof(s) <> 'object' OR nullif(s->>'uid','') IS NULL
        OR jsonb_typeof(s->'enabled') IS DISTINCT FROM 'boolean'
        OR (SELECT count(*) FROM jsonb_array_elements(p_selections) x WHERE x->>'uid' = s->>'uid') <> 1
        OR (SELECT count(*) FROM jsonb_array_elements(v_connection.accounts_data) x WHERE x->>'uid' = s->>'uid') <> 1
        OR (s ? 'ledger_account' AND s->'ledger_account' <> 'null'::jsonb AND s->>'ledger_account' !~ '^(19[0-9]{2}|248[0-9]|289[0469])$')
        OR ((s->>'enabled')::boolean AND nullif(s->>'ledger_account','') IS NULL)) THEN
    RAISE EXCEPTION 'BANK_SELECTION_INVALID' USING ERRCODE = '22023';
  END IF;
  SELECT count(*) INTO v_enabled FROM jsonb_array_elements(p_selections) s WHERE (s->>'enabled')::boolean;
  IF v_enabled < 1 OR v_enabled > 50 OR EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_selections) s WHERE nullif(s->>'ledger_account','') IS NOT NULL
    GROUP BY s->>'ledger_account' HAVING count(*) > 1
  ) THEN RAISE EXCEPTION 'BANK_SELECTION_LEDGER_CONFLICT' USING ERRCODE = '23514'; END IF;

  -- Only selection fields come from the caller. Current provider identity,
  -- balance, cursor, dedup scope and accepted history stay authoritative.
  FOR v_account IN SELECT value FROM jsonb_array_elements(v_connection.accounts_data) LOOP
    SELECT value INTO v_selection FROM jsonb_array_elements(p_selections) s WHERE s->>'uid' = v_account->>'uid';
    v_entry := (v_account - 'ledger_account') || jsonb_build_object('enabled', (v_selection->>'enabled')::boolean);
    IF nullif(v_selection->>'ledger_account','') IS NOT NULL THEN
      v_entry := v_entry || jsonb_build_object('ledger_account', v_selection->>'ledger_account');
    END IF;
    IF (v_selection->>'enabled')::boolean THEN
      v_entry := v_entry - ARRAY['claimed_by_company_id','claimed_by_company_name','deselected_elsewhere','mirror_card_account'];
    END IF;
    v_next := v_next || jsonb_build_array(v_entry);
  END LOOP;

  -- Newly allocated chart rows are part of this transaction too. Existing
  -- chart names and metadata are preserved; unused injected rows are refused.
  FOR v_chart IN SELECT * FROM jsonb_populate_recordset(NULL::public.chart_of_accounts, p_chart_accounts) LOOP
    IF v_chart.account_number IS NULL OR v_chart.account_number !~ '^19[0-9]{2}$'
      OR v_chart.account_class IS DISTINCT FROM 1 OR v_chart.account_type IS DISTINCT FROM 'asset'
      OR v_chart.normal_balance IS DISTINCT FROM 'debit'
      OR NOT EXISTS (SELECT 1 FROM jsonb_array_elements(p_selections) s WHERE s->>'ledger_account' = v_chart.account_number) THEN
      RAISE EXCEPTION 'BANK_SELECTION_CHART_INVALID' USING ERRCODE = '22023';
    END IF;
    INSERT INTO public.chart_of_accounts(company_id,user_id,account_number,account_name,account_class,account_group,
      account_type,normal_balance,sru_code,k2_excluded,plan_type,is_active,is_system_account,description,sort_order)
    VALUES(p_company_id,p_user_id,v_chart.account_number,v_chart.account_name,1,v_chart.account_group,
      'asset','debit',v_chart.sru_code,coalesce(v_chart.k2_excluded,false),'full_bas',true,false,v_chart.description,v_chart.sort_order)
    ON CONFLICT(company_id,account_number) DO NOTHING;
  END LOOP;
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(p_selections) s WHERE nullif(s->>'ledger_account','') IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM public.chart_of_accounts c WHERE c.company_id = p_company_id AND c.account_number = s->>'ledger_account')) THEN
    RAISE EXCEPTION 'BANK_SELECTION_CHART_ACCOUNT_MISSING' USING ERRCODE = '23514';
  END IF;

  -- An account that yields its ledger (unchecked in this save, or unchecked
  -- in another live connection) to a checked account of another physical
  -- account gives up its row. Promotion cannot adopt that row, and detaching
  -- it would leave the other account's IBAN on the ledger. See the header.
  -- An unchecked account that asks for a ledger of its own is not yielding:
  -- the move step below relocates its row in place.
  FOR v_yield IN
    SELECT c.* FROM public.cash_accounts c
    WHERE c.company_id = p_company_id AND c.bank_connection_id IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM public.bank_connections b WHERE b.id = c.bank_connection_id AND b.status = 'revoked')
      AND ((c.bank_connection_id = p_connection_id AND EXISTS (SELECT 1 FROM jsonb_array_elements(p_selections) u
            WHERE u->>'uid' = c.external_uid AND NOT (u->>'enabled')::boolean
              AND nullif(u->>'ledger_account','') IS NULL))
        OR (c.bank_connection_id <> p_connection_id AND c.enabled = false))
      AND EXISTS (SELECT 1 FROM jsonb_array_elements(p_selections) s
        JOIN jsonb_array_elements(v_connection.accounts_data) a ON a->>'uid' = s->>'uid'
        WHERE (s->>'enabled')::boolean AND s->>'ledger_account' = c.ledger_account
          AND c.id IS DISTINCT FROM nullif(s->>'reuse_cash_account_id','')::uuid
          -- promote_psd2_cash_account's keeper identity rule, negated.
          AND (c.currency <> upper(a->>'currency')
            OR (public.normalize_iban(c.iban) IS NOT NULL
              AND public.normalize_iban(c.iban)
                IS DISTINCT FROM public.normalize_iban(a->>'iban'))))
    ORDER BY c.id
  LOOP
    IF EXISTS (SELECT 1 FROM public.transactions t WHERE t.company_id = p_company_id AND t.cash_account_id = v_yield.id)
      OR cardinality(public.cash_account_retirement_dependencies(p_company_id, v_yield.id)) > 0 THEN
      RAISE EXCEPTION 'BANK_SELECTION_YIELD_HAS_HISTORY' USING ERRCODE = '23514',
        DETAIL = public.cash_account_refusal_detail(p_company_id, v_yield.id, v_yield.ledger_account);
    END IF;
    IF v_yield.is_primary THEN v_carry_primary := v_yield.ledger_account; END IF;
    DELETE FROM public.cash_accounts WHERE company_id = p_company_id AND id = v_yield.id;
    v_yielded := v_yielded || jsonb_build_array(jsonb_build_object('id', v_yield.id,
      'ledger_account', v_yield.ledger_account, 'bank_connection_id', v_yield.bank_connection_id,
      'is_primary', v_yield.is_primary));
  END LOOP;

  -- A cash account row is the bank account (connection + uid), not its BAS
  -- number. An account of this connection that asks for another ledger keeps
  -- its row, transactions and primary flag; only ledger_account changes. That
  -- applies when the wanted ledger is free once every such move is done, which
  -- covers chains (A 1931->1930 while B 1935->1931) and swaps. A ledger held
  -- by any row that stays put (manual, another connection, a yielding row
  -- promotion can adopt) keeps the release and promotion rules below.
  SELECT coalesce(array_agg(c.id ORDER BY c.id), '{}'), coalesce(array_agg(s->>'ledger_account' ORDER BY c.id), '{}')
    INTO v_move_ids, v_move_ledgers
  FROM public.cash_accounts c
  JOIN jsonb_array_elements(p_selections) s ON s->>'uid' = c.external_uid
  WHERE c.company_id = p_company_id AND c.bank_connection_id = p_connection_id
    AND nullif(s->>'ledger_account','') IS NOT NULL AND s->>'ledger_account' <> c.ledger_account
    AND nullif(s->>'reuse_cash_account_id','') IS NULL;
  LOOP
    SELECT coalesce(array_agg(m.id ORDER BY m.id), '{}'), coalesce(array_agg(m.ledger ORDER BY m.id), '{}')
      INTO v_keep_ids, v_keep_ledgers
    FROM unnest(v_move_ids, v_move_ledgers) m(id, ledger)
    WHERE NOT EXISTS (SELECT 1 FROM public.cash_accounts h WHERE h.company_id = p_company_id
      AND h.ledger_account = m.ledger AND NOT (h.id = ANY(v_move_ids)));
    EXIT WHEN cardinality(v_keep_ids) = cardinality(v_move_ids);
    v_move_ids := v_keep_ids; v_move_ledgers := v_keep_ledgers;
  END LOOP;
  -- UNIQUE (company_id, ledger_account) is checked row by row, so a move runs
  -- once its ledger is free. Only a closed cycle (a swap) blocks every move;
  -- one of its rows then waits on an unused 19xx number for a round.
  WHILE cardinality(v_move_ids) > 0 LOOP
    WITH ready AS (
      SELECT m.id, m.ledger FROM unnest(v_move_ids, v_move_ledgers) m(id, ledger)
      WHERE NOT EXISTS (SELECT 1 FROM public.cash_accounts h WHERE h.company_id = p_company_id AND h.ledger_account = m.ledger)
    ), moved AS (
      UPDATE public.cash_accounts c SET ledger_account = r.ledger,
        kind = CASE WHEN r.ledger ~ '^(248[0-9]|289[0469])$' THEN 'card' ELSE 'bank' END,
        card_issuer = CASE WHEN r.ledger ~ '^(248[0-9]|289[0469])$' THEN c.card_issuer END,
        card_last4 = CASE WHEN r.ledger ~ '^(248[0-9]|289[0469])$' THEN c.card_last4 END
      FROM ready r
      WHERE c.company_id = p_company_id AND c.id = r.id RETURNING c.id
    ) SELECT coalesce(array_agg(id), '{}') INTO v_done FROM moved;
    IF cardinality(v_done) > 0 THEN
      SELECT coalesce(array_agg(m.id ORDER BY m.id), '{}'), coalesce(array_agg(m.ledger ORDER BY m.id), '{}')
        INTO v_move_ids, v_move_ledgers
      FROM unnest(v_move_ids, v_move_ledgers) m(id, ledger) WHERE NOT (m.id = ANY(v_done));
    ELSE
      SELECT p.slot INTO v_park FROM public.cash_accounts c,
        LATERAL (SELECT g::text AS slot, n FROM generate_series(1999, 1920, -1) WITH ORDINALITY s(g, n) WHERE c.kind = 'bank'
          UNION ALL SELECT l, n FROM unnest(ARRAY['2489','2488','2487','2486','2485','2484','2483','2482','2481','2480','2896','2894','2899','2890'])
            WITH ORDINALITY u(l, n) WHERE c.kind = 'card') p
      WHERE c.company_id = p_company_id AND c.id = v_move_ids[1]
        AND NOT EXISTS (SELECT 1 FROM public.cash_accounts h WHERE h.company_id = p_company_id AND h.ledger_account = p.slot)
      ORDER BY p.n
      LIMIT 1;
      IF v_park IS NULL THEN RAISE EXCEPTION 'BANK_SELECTION_LEDGER_CONFLICT' USING ERRCODE = '23514'; END IF;
      UPDATE public.cash_accounts SET ledger_account = v_park WHERE company_id = p_company_id AND id = v_move_ids[1];
    END IF;
  END LOOP;

  -- Derive releases under lock. A caller cannot ask to release an unrelated
  -- row or a live claim from another connection. Physical identity is checked
  -- again by the shared promotion function before any final binding changes.
  UPDATE public.cash_accounts c SET bank_connection_id = NULL, external_uid = NULL
  WHERE c.company_id = p_company_id AND c.bank_connection_id IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM public.bank_connections b WHERE b.id = c.bank_connection_id AND b.status = 'revoked')
    AND EXISTS (SELECT 1 FROM jsonb_array_elements(p_selections) s
      WHERE (s->>'enabled')::boolean AND s->>'ledger_account' = c.ledger_account
        AND c.id IS DISTINCT FROM nullif(s->>'reuse_cash_account_id','')::uuid
        AND ((c.bank_connection_id = p_connection_id AND c.external_uid IS DISTINCT FROM s->>'uid')
          OR (c.bank_connection_id <> p_connection_id AND c.enabled = false)));
  -- The window is saved with the activation, before any sync attempt, and
  -- only while the first import is still owed: persist_bank_sync_result
  -- keeps the same rule, and a renewal with the import done keeps its own.
  UPDATE public.bank_connections SET accounts_data = v_next,
    status = CASE WHEN status = 'pending_selection' THEN 'active' ELSE status END,
    initial_sync_requested_from = CASE WHEN p_initial_sync IS NOT NULL AND status = 'pending_selection'
        AND initial_sync_completed_at IS NULL
      THEN (p_initial_sync->>'requested_from')::date ELSE initial_sync_requested_from END,
    initial_sync_lookback_days = CASE WHEN p_initial_sync IS NOT NULL AND status = 'pending_selection'
        AND initial_sync_completed_at IS NULL
      THEN (p_initial_sync->>'lookback_days')::integer ELSE initial_sync_lookback_days END
  WHERE company_id = p_company_id AND id = p_connection_id;

  FOR v_account IN SELECT value FROM jsonb_array_elements(v_next) LOOP
    IF nullif(v_account->>'ledger_account','') IS NULL THEN CONTINUE; END IF;
    SELECT value INTO v_selection FROM jsonb_array_elements(p_selections) s WHERE s->>'uid' = v_account->>'uid';
    v_result := public.promote_psd2_cash_account(p_company_id, v_account || jsonb_build_object(
      'bank_connection_id', p_connection_id, 'external_uid', v_account->>'uid',
      'reuse_cash_account_id', v_selection->'reuse_cash_account_id', 'expected_session_id', v_connection.session_id,
      'user_chosen_ledger', true));
    v_mirrors := v_mirrors || jsonb_build_array(v_result);
  END LOOP;
  -- A deleted yielding row's primary flag follows its ledger.
  IF v_carry_primary IS NOT NULL THEN
    PERFORM public.set_cash_account_primary(p_company_id, (SELECT c.id FROM public.cash_accounts c
      WHERE c.company_id = p_company_id AND c.ledger_account = v_carry_primary));
  END IF;
  SELECT * INTO v_connection FROM public.bank_connections WHERE company_id = p_company_id AND id = p_connection_id;
  RETURN jsonb_build_object('status', v_connection.status, 'accounts', v_connection.accounts_data, 'mirrors', v_mirrors,
    'yielded', v_yielded);
END;
$function$;

-- public.finalize_bank_callback: last full definition in
-- 20261110120000_bank_renewal_releases_dropped_account. Changed: the mirror
-- ledger check.
CREATE OR REPLACE FUNCTION public.finalize_bank_callback(p_company_id uuid, p_user_id uuid, p_connection_id uuid, p_oauth_state text, p_expected_token text, p_session_id text, p_consent_expires timestamp with time zone, p_accounts jsonb, p_mirrors jsonb, p_chart_accounts jsonb, p_no_iban_pairs jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
DECLARE
  v_connection public.bank_connections; v_chart public.chart_of_accounts;
  v_account jsonb; v_prior jsonb; v_mirror jsonb; v_next jsonb := '[]'; v_supersede jsonb;
  v_iban text; v_currency text; v_count integer; v_preserve text[] := '{}';
  v_observations text[] := ARRAY['balance','available_balance','balance_updated_at','accepted_history_days'];
BEGIN
  IF nullif(p_oauth_state,'') IS NULL OR nullif(p_session_id,'') IS NULL
    OR jsonb_typeof(p_accounts) IS DISTINCT FROM 'array' OR jsonb_typeof(p_mirrors) IS DISTINCT FROM 'array'
    OR jsonb_typeof(p_chart_accounts) IS DISTINCT FROM 'array' OR jsonb_typeof(p_no_iban_pairs) IS DISTINCT FROM 'object'
    OR EXISTS(SELECT 1 FROM jsonb_array_elements(p_accounts) a WHERE jsonb_typeof(a) <> 'object'
      OR nullif(a->>'uid','') IS NULL OR coalesce(a->>'currency','') !~ '^[A-Z]{3}$'
      OR jsonb_typeof(a->'enabled') IS DISTINCT FROM 'boolean')
    OR EXISTS(SELECT 1 FROM jsonb_array_elements(p_accounts) a GROUP BY a->>'uid' HAVING count(*) > 1)
    OR EXISTS(SELECT 1 FROM jsonb_array_elements(p_mirrors) m WHERE jsonb_typeof(m) <> 'object'
      OR (coalesce(m->>'ledger_account','') !~ '^19[0-9]{2}$'
        AND (coalesce(m->>'ledger_account','') !~ '^(248[0-9]|289[0469])$' OR nullif(m->>'reuse_cash_account_id','') IS NULL))
      OR NOT EXISTS(SELECT 1 FROM jsonb_array_elements(p_accounts) a WHERE a->>'uid' = m->>'uid'))
    OR EXISTS(SELECT 1 FROM jsonb_array_elements(p_mirrors) m GROUP BY m->>'uid' HAVING count(*) > 1)
    OR EXISTS(SELECT 1 FROM jsonb_array_elements(p_mirrors) m GROUP BY m->>'ledger_account' HAVING count(*) > 1)
    OR EXISTS(SELECT 1 FROM jsonb_array_elements(p_accounts) a WHERE (a->>'enabled')::boolean
      AND NOT EXISTS(SELECT 1 FROM jsonb_array_elements(p_mirrors) m WHERE m->>'uid' = a->>'uid')) THEN
    RAISE EXCEPTION 'BANK_CALLBACK_INPUT_INVALID' USING ERRCODE = '22023';
  END IF;
  PERFORM public.lock_cash_account_company(p_company_id);
  IF p_user_id IS NULL OR (auth.uid() IS NOT NULL AND auth.uid() IS DISTINCT FROM p_user_id) OR NOT EXISTS(SELECT 1 FROM public.company_members WHERE company_id = p_company_id
    AND user_id = p_user_id AND role IN ('owner','admin','member')) THEN
    RAISE EXCEPTION 'BANK_CALLBACK_ACTOR_DENIED' USING ERRCODE = '42501';
  END IF;
  PERFORM 1 FROM public.bank_connections WHERE company_id = p_company_id ORDER BY id FOR UPDATE;
  PERFORM 1 FROM public.cash_accounts WHERE company_id = p_company_id ORDER BY id FOR UPDATE;
  SELECT * INTO v_connection FROM public.bank_connections WHERE company_id = p_company_id AND id = p_connection_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'BANK_CONNECTION_NOT_FOUND' USING ERRCODE = 'P0002'; END IF;
  IF v_connection.user_id IS DISTINCT FROM p_user_id OR v_connection.oauth_state IS DISTINCT FROM p_oauth_state
    OR v_connection.status NOT IN ('pending','expired','error') OR v_connection.superseded_by IS NOT NULL
    OR p_expected_token IS DISTINCT FROM public.bank_configuration_token(p_company_id) THEN
    RAISE EXCEPTION 'BANK_CALLBACK_CHANGED' USING ERRCODE = 'PT409';
  END IF;

  IF jsonb_typeof(coalesce(v_connection.accounts_data,'[]')) IS DISTINCT FROM 'array'
    OR EXISTS(SELECT 1 FROM jsonb_array_elements(coalesce(v_connection.accounts_data,'[]')) a
      WHERE jsonb_typeof(a) <> 'object' OR nullif(a->>'uid','') IS NULL OR coalesce(upper(a->>'currency'),'') !~ '^[A-Z]{3}$')
    OR EXISTS(SELECT 1 FROM jsonb_array_elements(coalesce(v_connection.accounts_data,'[]')) a GROUP BY a->>'uid' HAVING count(*) > 1)
    OR EXISTS(SELECT 1 FROM jsonb_each_text(p_no_iban_pairs) p WHERE NOT EXISTS(
      SELECT 1 FROM jsonb_array_elements(p_accounts) a WHERE a->>'uid' = p.key)) THEN
    RAISE EXCEPTION 'BANK_CALLBACK_PRIOR_INVALID' USING ERRCODE = 'PT409';
  END IF;

  -- The token excludes sync observations. Carry those from the CURRENT prior
  -- account using UID plus identity, then unique IBAN/currency, or the existing
  -- unambiguous no-IBAN pairing. Never copy observations across a reused UID
  -- that now names another physical account.
  FOR v_account IN SELECT value FROM jsonb_array_elements(p_accounts) LOOP
    v_iban := public.normalize_iban(v_account->>'iban');
    v_currency := v_account->>'currency'; v_prior := NULL;
    SELECT a INTO v_prior FROM jsonb_array_elements(coalesce(v_connection.accounts_data,'[]')) a
      WHERE a->>'uid' = v_account->>'uid' AND upper(a->>'currency') = v_currency
      AND (v_iban IS NULL OR public.normalize_iban(a->>'iban') IS NULL
        OR public.normalize_iban(a->>'iban') = v_iban);
    IF v_prior IS NULL AND v_iban IS NOT NULL THEN
      SELECT count(*) INTO v_count FROM jsonb_array_elements(coalesce(v_connection.accounts_data,'[]')) a
        WHERE upper(a->>'currency') = v_currency AND public.normalize_iban(a->>'iban') = v_iban;
      IF v_count > 1 THEN RAISE EXCEPTION 'BANK_CALLBACK_IDENTITY_AMBIGUOUS' USING ERRCODE = 'PT409'; END IF;
      SELECT a INTO v_prior FROM jsonb_array_elements(coalesce(v_connection.accounts_data,'[]')) a
        WHERE upper(a->>'currency') = v_currency AND public.normalize_iban(a->>'iban') = v_iban;
    END IF;
    IF v_prior IS NULL AND p_no_iban_pairs ? (v_account->>'uid') THEN
      SELECT a INTO v_prior FROM jsonb_array_elements(coalesce(v_connection.accounts_data,'[]')) a
        WHERE a->>'uid' = p_no_iban_pairs->>(v_account->>'uid');
      IF v_iban IS NOT NULL OR v_prior IS NULL OR upper(v_prior->>'currency') IS DISTINCT FROM v_currency
        OR public.normalize_iban(v_prior->>'iban') IS NOT NULL
        OR (SELECT count(*) FROM jsonb_each_text(p_no_iban_pairs) p WHERE p.value = v_prior->>'uid') <> 1
        OR (SELECT count(*) FROM jsonb_array_elements(coalesce(v_connection.accounts_data,'[]')) a
          WHERE upper(a->>'currency') = v_currency AND NOT EXISTS(SELECT 1 FROM jsonb_array_elements(p_accounts) n
            WHERE n->>'uid' = a->>'uid' OR (public.normalize_iban(n->>'iban')
              = public.normalize_iban(a->>'iban') AND upper(n->>'currency') = v_currency))) <> 1
        OR (SELECT count(*) FROM jsonb_array_elements(p_accounts) n
          WHERE upper(n->>'currency') = v_currency AND NOT EXISTS(SELECT 1 FROM jsonb_array_elements(coalesce(v_connection.accounts_data,'[]')) a
            WHERE a->>'uid' = n->>'uid' OR (public.normalize_iban(n->>'iban')
              = public.normalize_iban(a->>'iban') AND upper(a->>'currency') = v_currency))) <> 1 THEN
        RAISE EXCEPTION 'BANK_CALLBACK_PAIRING_CHANGED' USING ERRCODE = 'PT409';
      END IF;
    END IF;
    IF v_prior IS NULL AND EXISTS(SELECT 1 FROM jsonb_array_elements(coalesce(v_connection.accounts_data,'[]')) a
      WHERE a->>'uid' = v_account->>'uid') THEN
      RAISE EXCEPTION 'BANK_CALLBACK_IDENTITY_CHANGED' USING ERRCODE = 'PT409';
    END IF;
    v_account := v_account - v_observations - 'ledger_account';
    IF v_prior IS NOT NULL THEN
      v_account := v_account || coalesce((SELECT jsonb_object_agg(key,value) FROM jsonb_each(v_prior) WHERE key = ANY(v_observations)),'{}');
      v_account := v_account || jsonb_build_object('enabled',coalesce((v_prior->>'enabled')::boolean,true),
        'dedup_scope',coalesce(nullif(v_prior->>'dedup_scope',''),public.normalize_iban(v_prior->>'iban'),v_prior->>'uid'));
      IF v_iban IS NULL AND nullif(v_prior->>'iban','') IS NOT NULL THEN
        v_account := v_account || jsonb_build_object('iban',v_prior->>'iban');
      END IF;
      IF nullif(v_prior->>'dedup_scope','') IS NOT NULL THEN v_preserve := array_append(v_preserve,v_account->>'uid'); END IF;
    END IF;
    SELECT m INTO v_mirror FROM jsonb_array_elements(p_mirrors) m WHERE m->>'uid' = v_account->>'uid';
    IF v_mirror IS NOT NULL THEN v_account := v_account || jsonb_build_object('ledger_account',v_mirror->>'ledger_account'); END IF;
    v_next := v_next || jsonb_build_array(v_account);
  END LOOP;
  IF EXISTS(SELECT 1 FROM jsonb_array_elements(v_next) a WHERE (a->>'enabled')::boolean
    AND NOT EXISTS(SELECT 1 FROM jsonb_array_elements(p_mirrors) m WHERE m->>'uid' = a->>'uid')) THEN
    RAISE EXCEPTION 'BANK_CALLBACK_MIRROR_MISSING' USING ERRCODE = 'PT409';
  END IF;

  FOR v_chart IN SELECT * FROM jsonb_populate_recordset(NULL::public.chart_of_accounts,p_chart_accounts) LOOP
    IF v_chart.account_number IS NULL OR v_chart.account_number !~ '^19[0-9]{2}$'
      OR v_chart.account_class IS DISTINCT FROM 1 OR v_chart.account_type IS DISTINCT FROM 'asset'
      OR v_chart.normal_balance IS DISTINCT FROM 'debit'
      OR NOT EXISTS(SELECT 1 FROM jsonb_array_elements(p_mirrors) m WHERE m->>'ledger_account' = v_chart.account_number) THEN
      RAISE EXCEPTION 'BANK_CALLBACK_CHART_INVALID' USING ERRCODE = '22023';
    END IF;
    INSERT INTO public.chart_of_accounts(company_id,user_id,account_number,account_name,account_class,account_group,
      account_type,normal_balance,sru_code,k2_excluded,plan_type,is_active,is_system_account,description,sort_order)
    VALUES(p_company_id,p_user_id,v_chart.account_number,v_chart.account_name,1,v_chart.account_group,
      'asset','debit',v_chart.sru_code,coalesce(v_chart.k2_excluded,false),'full_bas',true,false,v_chart.description,v_chart.sort_order)
    ON CONFLICT(company_id,account_number) DO NOTHING;
  END LOOP;
  IF EXISTS(SELECT 1 FROM jsonb_array_elements(p_mirrors) m WHERE NOT EXISTS(
    SELECT 1 FROM public.chart_of_accounts c WHERE c.company_id = p_company_id AND c.account_number = m->>'ledger_account')) THEN
    RAISE EXCEPTION 'BANK_CALLBACK_CHART_ACCOUNT_MISSING' USING ERRCODE = '23514';
  END IF;
  UPDATE public.bank_connections SET session_id = p_session_id, status = 'pending_selection', accounts_data = v_next,
    consent_expires = p_consent_expires, oauth_state = NULL, error_message = NULL
    WHERE company_id = p_company_id AND id = p_connection_id;
  v_supersede := public.supersede_bank_connections(p_company_id,p_user_id,p_connection_id,
    public.bank_configuration_token(p_company_id),p_session_id,v_preserve);
  v_next := v_supersede->'accounts';

  -- Refuse an automatic takeover of a claim that the supersession decision
  -- did not release. Clear validated own reuse UIDs together so permutations
  -- do not collide halfway through promotion. All changes still roll back.
  IF EXISTS(SELECT 1 FROM jsonb_array_elements(p_mirrors) m JOIN public.cash_accounts c
    ON c.id = nullif(m->>'reuse_cash_account_id','')::uuid LEFT JOIN public.bank_connections b ON b.id = c.bank_connection_id
    WHERE c.company_id <> p_company_id OR (c.bank_connection_id <> p_connection_id AND b.status <> 'revoked')) THEN
    RAISE EXCEPTION 'BANK_CALLBACK_MIRROR_CLAIMED' USING ERRCODE = 'PT409';
  END IF;
  UPDATE public.cash_accounts SET external_uid = NULL WHERE company_id = p_company_id AND bank_connection_id = p_connection_id
    AND id IN (SELECT nullif(m->>'reuse_cash_account_id','')::uuid FROM jsonb_array_elements(p_mirrors) m);
  FOR v_mirror IN SELECT value FROM jsonb_array_elements(p_mirrors) LOOP
    SELECT a INTO v_account FROM jsonb_array_elements(v_next) a WHERE a->>'uid' = v_mirror->>'uid';
    PERFORM public.promote_psd2_cash_account(p_company_id,v_account || jsonb_build_object(
      'bank_connection_id',p_connection_id,'external_uid',v_account->>'uid',
      'reuse_cash_account_id',v_mirror->'reuse_cash_account_id','expected_session_id',p_session_id));
  END LOOP;

  -- Every account the new consent lists was re-keyed above. A row still bound
  -- here under any other uid is an account the consent left out: release it
  -- as disconnect_bank_connection does, keeping the row and all its history.
  UPDATE public.cash_accounts c SET bank_connection_id = NULL, external_uid = NULL
    WHERE c.company_id = p_company_id AND c.bank_connection_id = p_connection_id
    AND NOT EXISTS(SELECT 1 FROM jsonb_array_elements(p_accounts) a WHERE a->>'uid' = c.external_uid);
  RETURN jsonb_build_object('connection',jsonb_build_object('id',p_connection_id,'company_id',p_company_id,
      'user_id',p_user_id,'bank_name',v_connection.bank_name), 'old_session_id',v_connection.session_id,
    'accounts',(SELECT accounts_data FROM public.bank_connections WHERE company_id = p_company_id AND id = p_connection_id),
    'superseded',v_supersede->'superseded');
END;
$function$;

-- public.promote_psd2_cash_account: last full definition in
-- 20261102173000_bank_move_carries_payee. Changed: the owner/admin check
-- before another row is taken over.
CREATE OR REPLACE FUNCTION public.promote_psd2_cash_account(p_company_id uuid, p_input jsonb, p_retire_cash_account_ids uuid[] DEFAULT '{}'::uuid[])
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
DECLARE
  v_connection_id uuid := (p_input->>'bank_connection_id')::uuid;
  v_uid text := nullif(p_input->>'external_uid', '');
  v_currency text := upper(p_input->>'currency');
  v_ledger text := p_input->>'ledger_account';
  v_iban text := public.normalize_iban(p_input->>'iban');
  v_reuse uuid := nullif(p_input->>'reuse_cash_account_id', '')::uuid;
  v_connection public.bank_connections;
  v_holder public.cash_accounts;
  v_own public.cash_accounts;
  v_retired public.cash_accounts;
  v_target uuid;
  v_entry jsonb;
  v_entry_count integer;
  v_retire_ids uuid[];
  v_moved integer := 0;
  v_count integer;
  v_primary boolean := false;
  v_retirement jsonb := '[]';
  v_outcome text;
  v_row_iban text;
  -- Set by save_bank_account_selection only: the user picked this ledger for
  -- the account in the bank picker. Every other caller keeps the strict rules.
  v_user_chosen boolean := coalesce(p_input->'user_chosen_ledger' = 'true'::jsonb, false);
  v_dependencies text[];
  v_carry_payee boolean;
BEGIN
  IF jsonb_typeof(p_input) IS DISTINCT FROM 'object' OR p_company_id IS NULL
    OR v_connection_id IS NULL OR v_uid IS NULL OR v_currency IS NULL
    OR v_currency !~ '^[A-Z]{3}$' OR v_ledger IS NULL OR v_ledger !~ '^[0-9]{4}$'
  THEN
    RAISE EXCEPTION 'CASH_ACCOUNT_PROMOTION_INVALID_INPUT' USING ERRCODE = '22023';
  END IF;

  -- Identity writers serialize per company. Connection-before-cash matches
  -- the bank insertion RPC; no provider HTTP request holds these locks.
  PERFORM public.lock_cash_account_company(p_company_id);
  PERFORM 1 FROM public.bank_connections WHERE company_id = p_company_id ORDER BY id FOR UPDATE;
  SELECT * INTO v_connection FROM public.bank_connections
    WHERE company_id = p_company_id AND id = v_connection_id;
  IF NOT FOUND OR v_connection.status NOT IN ('active', 'error', 'pending_selection')
    OR v_connection.superseded_by IS NOT NULL OR v_connection.session_id IS NULL
  THEN
    RAISE EXCEPTION 'CASH_ACCOUNT_CONNECTION_CHANGED' USING ERRCODE = 'PT409';
  END IF;
  IF p_input ? 'expected_session_id'
    AND v_connection.session_id IS DISTINCT FROM p_input->>'expected_session_id'
  THEN
    RAISE EXCEPTION 'CASH_ACCOUNT_SESSION_CHANGED' USING ERRCODE = 'PT409';
  END IF;
  SELECT count(*) INTO v_entry_count FROM jsonb_array_elements(v_connection.accounts_data) a
    WHERE a->>'uid' = v_uid;
  SELECT a INTO v_entry FROM jsonb_array_elements(v_connection.accounts_data) a WHERE a->>'uid' = v_uid;
  IF v_entry_count <> 1 OR upper(v_entry->>'currency') IS DISTINCT FROM v_currency
    OR (nullif(v_entry->>'iban', '') IS NOT NULL AND
      public.normalize_iban(v_entry->>'iban') IS DISTINCT FROM v_iban)
  THEN
    RAISE EXCEPTION 'CASH_ACCOUNT_IDENTITY_CHANGED' USING ERRCODE = 'PT409';
  END IF;

  PERFORM 1 FROM public.cash_accounts WHERE company_id = p_company_id ORDER BY id FOR UPDATE;
  SELECT * INTO v_holder FROM public.cash_accounts
    WHERE company_id = p_company_id AND ledger_account = v_ledger;
  SELECT * INTO v_own FROM public.cash_accounts
    WHERE company_id = p_company_id AND bank_connection_id = v_connection_id AND external_uid = v_uid;

  IF v_reuse IS NOT NULL AND v_holder.id IS DISTINCT FROM v_reuse THEN
    RAISE EXCEPTION 'CASH_ACCOUNT_KEEPER_CHANGED' USING ERRCODE = 'PT409';
  END IF;
  -- An account no row of this connection holds, whose IBAN and currency a
  -- card carries, is that card: an end-user session that is not owner or
  -- admin binds it to that card only, never to another row or a new one
  -- (cash_accounts_card_admin_only, 20261213190000).
  IF v_own.id IS NULL AND v_iban IS NOT NULL
    AND EXISTS (SELECT 1 FROM public.cash_accounts c
      WHERE c.company_id = p_company_id AND c.kind = 'card' AND upper(c.currency) = v_currency
        AND public.normalize_iban(c.iban) = v_iban AND c.id IS DISTINCT FROM v_holder.id)
    AND auth.uid() IS NOT NULL AND NOT public.user_is_company_admin(p_company_id)
  THEN
    RAISE EXCEPTION 'CASH_ACCOUNT_CARD_ADMIN_ONLY' USING ERRCODE = '42501',
      HINT = 'Only an owner or admin makes an account a company card, moves or rebinds a card the bank connection reads, or makes it a bank account again.';
  END IF;
  IF v_holder.id IS NOT NULL THEN
    v_row_iban := public.normalize_iban(v_holder.iban);
    IF v_holder.currency <> v_currency OR (v_row_iban IS NOT NULL AND v_row_iban IS DISTINCT FROM v_iban) THEN
      RAISE EXCEPTION 'CASH_ACCOUNT_KEEPER_IDENTITY_CONFLICT' USING ERRCODE = '23514',
        DETAIL = public.cash_account_refusal_detail(p_company_id, v_holder.id, v_ledger);
    END IF;
    IF v_holder.bank_connection_id IS NOT NULL AND v_holder.id IS DISTINCT FROM v_own.id
      AND v_holder.id IS DISTINCT FROM v_reuse
      AND NOT EXISTS (SELECT 1 FROM public.bank_connections b
        WHERE b.company_id = p_company_id AND b.id = v_holder.bank_connection_id AND b.status = 'revoked')
    THEN
      RAISE EXCEPTION 'CASH_ACCOUNT_LEDGER_CLAIMED' USING ERRCODE = '23505',
        DETAIL = public.cash_account_refusal_detail(p_company_id, v_holder.id, v_ledger);
    END IF;
    -- Taking another row over decides the account's kind, or the card's
    -- ledger, when either row is a card: owner or admin only, as
    -- cash_accounts_card_admin_only (20261213190000). A row that already is
    -- this account passes: one this connection holds, or one with its IBAN.
    IF (v_holder.kind = 'card' OR v_own.kind = 'card')
      AND v_holder.id IS DISTINCT FROM v_own.id
      AND NOT (v_own.id IS NULL AND (v_holder.bank_connection_id IS NOT DISTINCT FROM v_connection_id
        OR (v_iban IS NOT NULL AND public.normalize_iban(v_holder.iban) IS NOT DISTINCT FROM v_iban)))
      AND auth.uid() IS NOT NULL AND NOT public.user_is_company_admin(p_company_id)
    THEN
      RAISE EXCEPTION 'CASH_ACCOUNT_CARD_ADMIN_ONLY' USING ERRCODE = '42501',
        HINT = 'Only an owner or admin makes an account a company card, moves or rebinds a card the bank connection reads, or makes it a bank account again.';
    END IF;
    v_target := v_holder.id;
  ELSIF v_own.id IS NOT NULL THEN
    -- Changing the BAS number on an existing row would change the meaning of
    -- its historical bindings. Only a genuinely unused row can change slots.
    IF EXISTS (SELECT 1 FROM public.transactions WHERE company_id = p_company_id AND cash_account_id = v_own.id)
      OR cardinality(public.cash_account_retirement_dependencies(p_company_id, v_own.id)) > 0
      OR EXISTS (SELECT 1 FROM public.journal_entry_lines l JOIN public.journal_entries e ON e.id = l.journal_entry_id
        WHERE e.company_id = p_company_id AND e.status IN ('posted', 'reversed') AND l.account_number = v_own.ledger_account)
    THEN
      RAISE EXCEPTION 'CASH_ACCOUNT_LEDGER_IN_USE' USING ERRCODE = '23514';
    END IF;
    v_target := v_own.id;
  ELSE
    INSERT INTO public.cash_accounts(company_id, bank_connection_id, external_uid, currency, ledger_account, iban)
    VALUES (p_company_id, v_connection_id, v_uid, v_currency, v_ledger, p_input->>'iban')
    RETURNING id INTO v_target;
  END IF;

  SELECT coalesce(array_agg(DISTINCT id ORDER BY id), '{}') INTO v_retire_ids
  FROM unnest(coalesce(p_retire_cash_account_ids, '{}') || ARRAY[v_own.id]) id
  WHERE id IS NOT NULL AND id <> v_target;
  IF EXISTS (SELECT 1 FROM unnest(v_retire_ids) AS requested(id) WHERE NOT EXISTS (
    SELECT 1 FROM public.cash_accounts c WHERE c.id = requested.id AND c.company_id = p_company_id))
  THEN
    RAISE EXCEPTION 'CASH_ACCOUNT_RETIREMENT_CHANGED' USING ERRCODE = 'PT409';
  END IF;
  -- Lock every source transaction before evaluating any anchor predicate.
  PERFORM 1 FROM public.transactions WHERE company_id = p_company_id AND cash_account_id = ANY(v_retire_ids)
    ORDER BY id FOR UPDATE;
  FOR v_retired IN SELECT * FROM public.cash_accounts WHERE company_id = p_company_id AND id = ANY(v_retire_ids) ORDER BY id LOOP
    -- The account's own row (same connection and uid) is the account itself.
    -- When the user picked the ledger it only has to pass the keeper rule (no
    -- IBAN, or the same one), so an account without an IBAN can move as well.
    IF v_retired.currency <> v_currency OR (CASE WHEN v_user_chosen AND v_retired.id = v_own.id
        THEN public.normalize_iban(v_retired.iban) IS NOT NULL
          AND public.normalize_iban(v_retired.iban) IS DISTINCT FROM v_iban
        ELSE v_iban IS NULL
          OR public.normalize_iban(v_retired.iban) IS DISTINCT FROM v_iban END)
    THEN
      RAISE EXCEPTION 'CASH_ACCOUNT_RETIREMENT_IDENTITY_CONFLICT' USING ERRCODE = '23514',
        DETAIL = public.cash_account_refusal_detail(p_company_id, v_retired.id, v_ledger);
    END IF;
    -- A sign-off is append-only history: it never holds back a move the user
    -- asked for and stays, unchanged, under the retired row's key. Reconciliation
    -- attachments (underlag) and invoice ties still refuse, as everywhere else.
    v_dependencies := public.cash_account_retirement_dependencies(p_company_id, v_retired.id);
    v_carry_payee := false;
    IF v_user_chosen AND v_retired.id = v_own.id THEN
      v_dependencies := array_remove(v_dependencies, 'reconciliation');
      -- The payee details and the payee default describe this bank account,
      -- so they move with it onto the keeper (crm#1445), when the keeper has
      -- none of its own, the ledger may be printed as payee (BAS 1920-1999)
      -- and the caller may change the payee: the rules of
      -- cash_accounts_payee_admin_only. Issued invoices naming the row still
      -- refuse.
      IF v_dependencies && ARRAY['invoice-configuration', 'invoice-default']
        AND v_ledger ~ '^19[2-9][0-9]$'
        AND (auth.uid() IS NULL OR public.user_is_company_admin(p_company_id))
        AND NOT (public.cash_account_retirement_dependencies(p_company_id, v_target)
          && ARRAY['invoice-configuration', 'invoice-default'])
      THEN
        v_dependencies := array_remove(array_remove(v_dependencies, 'invoice-configuration'), 'invoice-default');
        v_carry_payee := true;
      END IF;
    END IF;
    IF cardinality(v_dependencies) > 0 THEN
      RAISE EXCEPTION 'CASH_ACCOUNT_RETIREMENT_HAS_DEPENDENCIES' USING ERRCODE = '23514',
        DETAIL = public.cash_account_refusal_detail(p_company_id, v_retired.id, v_ledger, v_dependencies);
    END IF;
    IF v_retired.id IS DISTINCT FROM v_own.id AND EXISTS (
      SELECT 1 FROM public.bank_connections b, LATERAL jsonb_array_elements(b.accounts_data) a
      WHERE b.company_id = p_company_id AND b.id = v_retired.bank_connection_id
        AND b.status IN ('active', 'error', 'pending_selection') AND b.superseded_by IS NULL
        AND a->>'uid' = v_retired.external_uid
    ) THEN
      RAISE EXCEPTION 'CASH_ACCOUNT_RETIREMENT_STILL_LIVE' USING ERRCODE = '23514',
        DETAIL = public.cash_account_refusal_detail(p_company_id, v_retired.id, v_ledger);
    END IF;
    v_primary := v_primary OR v_retired.is_primary;
    IF v_carry_payee THEN
      UPDATE public.cash_accounts t SET invoice_payee = s.invoice_payee,
          payee_iban = s.payee_iban, bank_name = s.bank_name, clearing_number = s.clearing_number,
          account_number = s.account_number, bankgiro = s.bankgiro, plusgiro = s.plusgiro, swish = s.swish,
          bic = s.bic, bank_code = s.bank_code, foreign_account_number = s.foreign_account_number
        FROM public.cash_accounts s
        WHERE t.company_id = p_company_id AND t.id = v_target AND s.company_id = p_company_id AND s.id = v_retired.id;
      -- Before the row lets go of the flag: clearing it drops the defaults it still holds.
      UPDATE public.invoice_payee_defaults SET cash_account_id = v_target
        WHERE company_id = p_company_id AND cash_account_id = v_retired.id;
      UPDATE public.cash_accounts SET invoice_payee = false, payee_iban = NULL, bank_name = NULL,
          clearing_number = NULL, account_number = NULL, bankgiro = NULL, plusgiro = NULL, swish = NULL,
          bic = NULL, bank_code = NULL, foreign_account_number = NULL
        WHERE company_id = p_company_id AND id = v_retired.id;
    END IF;
    UPDATE public.transactions t SET cash_account_id = v_target
      WHERE t.company_id = p_company_id AND t.cash_account_id = v_retired.id
        AND public.cash_transaction_is_movable(p_company_id, t.id);
    GET DIAGNOSTICS v_count = ROW_COUNT;
    v_moved := v_moved + v_count;
    IF v_retired.bank_connection_id IS NULL THEN
      v_outcome := 'kept-manual';
    ELSIF EXISTS (SELECT 1 FROM public.transactions WHERE company_id = p_company_id AND cash_account_id = v_retired.id) THEN
      UPDATE public.cash_accounts SET bank_connection_id = NULL, external_uid = NULL
        WHERE company_id = p_company_id AND id = v_retired.id;
      v_outcome := 'demoted-to-manual';
    ELSE
      DELETE FROM public.cash_accounts WHERE company_id = p_company_id AND id = v_retired.id;
      v_outcome := 'deleted';
    END IF;
    v_retirement := v_retirement || jsonb_build_array(jsonb_build_object('id', v_retired.id,
      'ledger_account', v_retired.ledger_account, 'outcome', v_outcome, 'moved', v_count));
  END LOOP;

  UPDATE public.cash_accounts c SET
    bank_connection_id = v_connection_id, external_uid = v_uid, currency = v_currency, ledger_account = v_ledger,
    iban = coalesce(p_input->>'iban', c.iban), bban = coalesce(nullif(p_input->>'bban', ''), c.bban),
    name = coalesce(p_input->>'name', c.name), enabled = coalesce((p_input->>'enabled')::boolean, c.enabled),
    source = v_connection.aggregator
    WHERE c.company_id = p_company_id AND c.id = v_target;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'CASH_ACCOUNT_KEEPER_CHANGED' USING ERRCODE = 'PT409';
  END IF;
  -- A stale configuration response must not replace a newer balance.
  IF nullif(p_input->>'balance_updated_at', '') IS NOT NULL THEN
    UPDATE public.cash_accounts c SET
      balance = CASE WHEN p_input ? 'balance' THEN (p_input->>'balance')::numeric ELSE c.balance END,
      available_balance = CASE WHEN p_input ? 'available_balance' THEN (p_input->>'available_balance')::numeric ELSE c.available_balance END,
      balance_updated_at = (p_input->>'balance_updated_at')::timestamptz
    WHERE c.company_id = p_company_id AND c.id = v_target
      AND (c.balance_updated_at IS NULL OR c.balance_updated_at <= (p_input->>'balance_updated_at')::timestamptz);
  END IF;
  IF v_primary THEN
    PERFORM public.set_cash_account_primary(p_company_id, v_target);
  END IF;
  UPDATE public.bank_connections b SET accounts_data = (
    SELECT jsonb_agg(CASE WHEN a->>'uid' = v_uid THEN
      a || jsonb_build_object('ledger_account', v_ledger, 'enabled', c.enabled) ELSE a END ORDER BY n)
    FROM jsonb_array_elements(b.accounts_data) WITH ORDINALITY x(a, n)
    CROSS JOIN public.cash_accounts c WHERE c.company_id = p_company_id AND c.id = v_target
  ) WHERE b.company_id = p_company_id AND b.id = v_connection_id;

  RETURN jsonb_build_object('cashAccountId', v_target, 'moved', v_moved, 'retired', v_retirement);
END;
$function$;
REVOKE ALL ON FUNCTION public.promote_psd2_cash_account(uuid, jsonb, uuid[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.promote_psd2_cash_account(uuid, jsonb, uuid[]) TO authenticated, service_role;


-- public.cash_accounts_card_admin_only: the owner/admin rule for a bank-fed
-- card, held in the database (see the header).
CREATE OR REPLACE FUNCTION public.cash_accounts_card_admin_only()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_company uuid;
  v_decides boolean;
BEGIN
  -- Only an end-user session is held here: the service role, pg_cron,
  -- migrations and the cascades of a deleted parent (trigger depth > 1) pass.
  IF auth.uid() IS NULL OR pg_trigger_depth() > 1 THEN
    IF TG_OP = 'DELETE' THEN
      RETURN OLD;
    END IF;
    RETURN NEW;
  END IF;
  IF TG_OP = 'DELETE' THEN
    v_company := OLD.company_id;
    v_decides := OLD.kind = 'card'
      AND (OLD.bank_connection_id IS NOT NULL OR public.normalize_iban(OLD.iban) IS NOT NULL);
  ELSIF TG_OP = 'INSERT' THEN
    v_company := NEW.company_id;
    v_decides := NEW.kind = 'card'
      AND (NEW.bank_connection_id IS NOT NULL OR public.normalize_iban(NEW.iban) IS NOT NULL);
  ELSE
    v_company := NEW.company_id;
    v_decides := NEW.kind IS DISTINCT FROM OLD.kind
      OR (NEW.kind = 'card' AND (
        -- The account the card is.
        public.normalize_iban(NEW.iban) IS DISTINCT FROM public.normalize_iban(OLD.iban)
        -- The currency and the liability account of a card a connection
        -- reads, or one that carries an IBAN (a card a disconnect released).
        OR ((NEW.bank_connection_id IS NOT NULL OR OLD.bank_connection_id IS NOT NULL
            OR public.normalize_iban(OLD.iban) IS NOT NULL)
          AND (upper(NEW.currency) IS DISTINCT FROM upper(OLD.currency)
            OR NEW.ledger_account IS DISTINCT FROM OLD.ledger_account))
        -- A new binding, unless the connection lists the card's own account
        -- there: its IBAN and currency under that uid.
        OR (NEW.bank_connection_id IS NOT NULL
          AND (NEW.bank_connection_id IS DISTINCT FROM OLD.bank_connection_id
            OR (NEW.external_uid IS NOT NULL AND NEW.external_uid IS DISTINCT FROM OLD.external_uid))
          AND NOT EXISTS (
            SELECT 1 FROM public.bank_connections b,
              jsonb_array_elements(CASE WHEN jsonb_typeof(b.accounts_data) = 'array' THEN b.accounts_data ELSE '[]'::jsonb END) a
            WHERE b.company_id = NEW.company_id AND b.id = NEW.bank_connection_id
              AND a->>'uid' = NEW.external_uid AND upper(a->>'currency') = upper(NEW.currency)
              AND public.normalize_iban(a->>'iban') = public.normalize_iban(NEW.iban)))));
  END IF;
  IF v_decides AND NOT public.user_is_company_admin(v_company) THEN
    RAISE EXCEPTION 'CASH_ACCOUNT_CARD_ADMIN_ONLY' USING ERRCODE = '42501',
      HINT = 'Only an owner or admin makes an account a company card, moves or rebinds a card the bank connection reads, or makes it a bank account again.';
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.cash_accounts_card_admin_only() FROM PUBLIC, anon, authenticated;

CREATE TRIGGER cash_accounts_card_admin_only
  BEFORE INSERT OR DELETE OR UPDATE OF kind, ledger_account, bank_connection_id, external_uid, iban, currency
  ON public.cash_accounts
  FOR EACH ROW EXECUTE FUNCTION public.cash_accounts_card_admin_only();

-- public.bank_connection_accounts_server_only: last full definition in
-- 20261207021000_bank_connection_accounts_server_only. Changed: an account
-- already on the connection keeps its IBAN and currency for an end-user
-- session too. They name the bank account the uid is read from, and the
-- trigger above binds a card where the connection lists the card's own IBAN.
-- The server writes them (callback, session sharing, the Open Payments
-- finalisation); the picker, the sync result and the Svea consent keep them.
CREATE OR REPLACE FUNCTION public.bank_connection_accounts_server_only()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_old_accounts jsonb := '[]'::jsonb;
BEGIN
  IF NOT public.jwt_caller_is_end_user() OR pg_trigger_depth() > 1 THEN
    RETURN NEW;
  END IF;

  IF NEW.session_id IS NOT NULL
     AND NEW.aggregator IS DISTINCT FROM 'open_payments'
     AND (TG_OP = 'INSERT' OR NEW.session_id IS DISTINCT FROM OLD.session_id) THEN
    RAISE EXCEPTION 'bank_connections.session_id is written by the server only'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF TG_OP = 'UPDATE' AND jsonb_typeof(OLD.accounts_data) = 'array' THEN
    v_old_accounts := OLD.accounts_data;
  END IF;

  IF jsonb_typeof(NEW.accounts_data) = 'array' AND EXISTS (
    SELECT 1
      FROM jsonb_array_elements(NEW.accounts_data) AS account
     WHERE NOT EXISTS (
       SELECT 1
         FROM jsonb_array_elements(v_old_accounts) AS known
        WHERE known->>'uid' IS NOT DISTINCT FROM account->>'uid'
     )
  ) THEN
    RAISE EXCEPTION 'bank_connections.accounts_data: a connection''s bank accounts are written by the server only'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF jsonb_typeof(NEW.accounts_data) = 'array' AND EXISTS (
    SELECT 1
      FROM jsonb_array_elements(NEW.accounts_data) AS account
      JOIN jsonb_array_elements(v_old_accounts) AS known ON known->>'uid' = account->>'uid'
     WHERE public.normalize_iban(known->>'iban') IS DISTINCT FROM public.normalize_iban(account->>'iban')
        OR upper(known->>'currency') IS DISTINCT FROM upper(account->>'currency')
  ) THEN
    RAISE EXCEPTION 'bank_connections.accounts_data: a bank account''s IBAN and currency are written by the server only'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  RETURN NEW;
END;
$$;
