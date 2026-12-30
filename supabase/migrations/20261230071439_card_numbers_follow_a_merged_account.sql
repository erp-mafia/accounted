-- The numbers of the cards that pay from an account follow it when its row
-- merges into another one.
--
-- Why: a bank account may carry card numbers (20261229160500), and an account
-- that moves to a ledger account no row books on keeps them, since its row
-- moves in place. An account moved onto a ledger account another row of the
-- company books on is merged into that row instead, and its own row is
-- deleted, or left behind when booked transactions hold it. The numbers were
-- deleted with it, or stayed on an account that no longer is the one the card
-- pays from, and nothing said so.
--
-- What changes, in the loop of promote_psd2_cash_account that retires a row:
-- when the user picked the ledger account, the numbers of the account's own
-- row are added to the row that is kept and leave the retired one, in the
-- same transaction. A card that becomes a bank account hands none on, as
-- when it moves in place. A twin repair moves no numbers, as before: it
-- compares each row with the state its reviewed plan expects. Everything
-- else is the definition of 20261229160300, unchanged.
--
-- Who: the trigger cash_accounts_card_numbers_admin_only (20261229160500)
-- holds both writes, so a member whose save would move numbers is refused, as
-- one whose save would move the invoice payment details already is. A save
-- that moves no numbers is as before.
--
-- Same signature, so CREATE OR REPLACE keeps the grants (restated as its
-- newest copy states them). Schema only, no data UPDATE.
--
-- pg-test: tests/pg/bank-fed-company-card.pg.test.ts, tests/pg/bank-account-selection.pg.test.ts

-- public.promote_psd2_cash_account: last full definition in
-- 20261229160300_bank_card_chosen_at_connect. Changed: the card numbers of the
-- account's own row when it is retired.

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
    -- The ledger account says which kind the row is, as
    -- cash_accounts_card_shape holds it and as save_bank_account_selection
    -- sets it when an account moves in place.
    INSERT INTO public.cash_accounts(company_id, bank_connection_id, external_uid, currency, ledger_account, iban, kind)
    VALUES (p_company_id, v_connection_id, v_uid, v_currency, v_ledger, p_input->>'iban',
      CASE WHEN v_ledger ~ '^(248[0-9]|289[0469])$' THEN 'card' ELSE 'bank' END)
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
    -- The numbers of the cards that pay from the account move with it, after
    -- the keeper's own, when the user picked the ledger. They leave this
    -- row, which may stay: a number on two accounts names neither. A card
    -- that becomes a bank account hands none on, as in
    -- save_bank_account_selection. A session that is not owner or admin is
    -- refused by cash_accounts_card_numbers_admin_only.
    IF v_user_chosen AND v_retired.id = v_own.id AND v_retired.card_last4 IS NOT NULL THEN
      UPDATE public.cash_accounts t SET card_last4 = coalesce(t.card_last4, '{}') || ARRAY(
          SELECT u.n FROM unnest(v_retired.card_last4) WITH ORDINALITY u(n, i)
          WHERE u.n <> ALL (coalesce(t.card_last4, '{}')) ORDER BY u.i)
        WHERE t.company_id = p_company_id AND t.id = v_target AND (v_retired.kind = 'bank' OR t.kind = 'card');
      IF FOUND THEN
        UPDATE public.cash_accounts SET card_last4 = NULL WHERE company_id = p_company_id AND id = v_retired.id;
      END IF;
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
