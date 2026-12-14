SELECT set_config('lock_timeout', '5s', true);

-- A card expense keeps every verifikat that booked it, whatever happens to
-- the one it is linked to now.
-- pg-test: tests/pg/spend-link-hand-booked.pg.test.ts
--
-- 20261214113517 lets a person link a card expense to a verifikat they
-- booked by hand, after a plain storno released the verifikat that booked
-- it before. The release was read only from the verifikat itself, and the
-- link was the only thing that held the expense as booked:
--   * deleting the linked verifikat (Radera senaste verifikat) cleared the
--     link (ON DELETE SET NULL). The expense then read as never booked, and
--     the next export could rewrite the answer its Kortköp verifikat and
--     that verifikat's storno were booked from (BFL 7 kap: the underlag
--     stays as it was);
--   * a verifikat booked by hand that a storno released was forgotten once
--     the link moved on: with the next verifikat deleted, the expense could
--     be linked anywhere, and deleting the first storno posted the first
--     verifikat again beside the new one, booking the purchase twice.
--
-- 1. spend_items.released_entry_ids: the verifikat a plain storno released,
--    recorded when link_spend_item_to_entry moves the link off them. Written
--    there only, and it only grows.
-- 2. spend_items_freeze_booked, restated from 20261214113517: an expense is
--    booked while a link names a verifikat, a release is recorded, or it has
--    a Kortköp verifikat of its own that is not a cancelled draft. What it
--    was booked from stays as it was in each of those states, not only while
--    the link is set. A link may still be set where none is (a booking's
--    claim, a link by hand), and the rest of the rules hold as they were.
-- 3. spend_item_link_verdict, restated: the recorded releases are read with
--    the link and the expense's own Kortköp verifikat, so a new link still
--    comes after every storno that ever released the expense.
-- 4. link_spend_item_to_entry, restated: records the releases the link moves
--    off, and names them in its audit row.
-- 5. spend_item_entry_delete_refusal: the verifikat a card expense keeps,
--    as one rule, by the registered name Radera senaste verifikat refuses
--    it with. Read by delete_last_voucher and, with the caller's rights, by
--    the verifikat page, so the page offers no delete the database refuses:
--      * JOURNAL_ENTRY_DELETE_SPEND_ITEM_LINK: the verifikat a card expense
--        is linked to, once the expense was booked before it (a release is
--        recorded, or it has a Kortköp verifikat of its own besides this one
--        that is not a cancelled draft). Deleted, it would leave the expense
--        linked to nothing while what booked it before still stands; a
--        storno corrects it (BFL 5 kap 5 §). A first booking (a Kortköp
--        verifikat, or a first link by hand) is deleted as before: the
--        expense is then booked by nothing, and may be booked again;
--      * JOURNAL_ENTRY_DELETE_SPEND_ITEM_STORNO: a storno of a verifikat
--        that released a card expense (the release is recorded, or it is the
--        expense's own Kortköp verifikat and the link names another verifikat
--        or none). Deleted, it would post the released verifikat again beside
--        the one that books the expense now. A storno is never reversed, so
--        it stays, and a wrong booking is corrected by a storno of the
--        verifikat the expense is linked to.
--    A storno of the verifikat the link still names is deleted as before:
--    that verifikat stands posted again and books the expense, as it did.
-- 6. delete_last_voucher, restated from
--    20261211075112_delete_last_voucher_follows_lock_date: raises those two
--    by their registered names (PT409), as the K3 transition's refusal is
--    raised. Only that check and its variable are added: the signature,
--    SECURITY DEFINER, search_path and the grants are restated exactly
--    (authenticated, service_role; not PUBLIC or anon), and it has no
--    comment. delete_last_voucher is none of migration 017's enforcement
--    objects.
--
-- Nothing here writes to a verifikat or its lines. spend_items has no rows
-- in production while the family is dark.

-- 1. The releases a link moved off ------------------------------------------

ALTER TABLE public.spend_items
  ADD COLUMN released_entry_ids uuid[] NOT NULL DEFAULT '{}';

COMMENT ON COLUMN public.spend_items.released_entry_ids IS
  'The verifikat a plain storno released, recorded when link_spend_item_to_entry moved the link off them. Only grows; read by spend_item_link_verdict, spend_items_freeze_booked and spend_item_entry_delete_refusal.';

-- 2. The freeze of a booked expense, restated ------------------------------

CREATE OR REPLACE FUNCTION public.spend_items_freeze_booked()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_new_company uuid;
  v_new_status text;
  v_old_status text;
BEGIN
  -- A link names a verifikat of the expense's own company, whoever writes it.
  IF NEW.journal_entry_id IS NOT NULL AND NEW.journal_entry_id IS DISTINCT FROM OLD.journal_entry_id THEN
    SELECT je.company_id, je.status
      INTO v_new_company, v_new_status
      FROM public.journal_entries je
     WHERE je.id = NEW.journal_entry_id;
    IF v_new_company IS DISTINCT FROM NEW.company_id THEN
      RAISE EXCEPTION 'spend_items %: the verifikat belongs to another company', OLD.id
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  -- The releases are recorded by link_spend_item_to_entry alone, which names
  -- the expense in gnubok.spend_item_link for its own update, and none is
  -- ever dropped.
  IF NEW.released_entry_ids IS DISTINCT FROM OLD.released_entry_ids
     AND (coalesce(current_setting('gnubok.spend_item_link', true), '') IS DISTINCT FROM OLD.id::text
          OR NOT (OLD.released_entry_ids <@ NEW.released_entry_ids)) THEN
    RAISE EXCEPTION 'spend_items %: the verifikat its link was released from stay recorded', OLD.id
      USING ERRCODE = 'check_violation';
  END IF;

  -- Never booked: no link, no release recorded, and no Kortköp verifikat of
  -- its own but a cancelled draft. It may still change as a new export says.
  IF OLD.journal_entry_id IS NULL
     AND cardinality(OLD.released_entry_ids) = 0
     AND NOT EXISTS (
       SELECT 1 FROM public.journal_entries je
        WHERE je.company_id = OLD.company_id
          AND je.source_type = 'spend_item'
          AND je.source_id = OLD.id
          AND je.status <> 'cancelled'
     ) THEN
    RETURN NEW;
  END IF;

  IF NEW.expense IS DISTINCT FROM OLD.expense
     OR NEW.raw_body IS DISTINCT FROM OLD.raw_body
     OR NEW.raw_content_type IS DISTINCT FROM OLD.raw_content_type
     OR NEW.raw_sha256 IS DISTINCT FROM OLD.raw_sha256
     OR NEW.amount IS DISTINCT FROM OLD.amount
     OR NEW.currency IS DISTINCT FROM OLD.currency
     OR NEW.expense_date IS DISTINCT FROM OLD.expense_date
     OR NEW.kind IS DISTINCT FROM OLD.kind
     OR (NEW.document_ids IS DISTINCT FROM OLD.document_ids AND NOT (
          -- Receipts a later export brings to an expense booked without one:
          -- the company's own documents, added as underlag.
          cardinality(OLD.document_ids) = 0
          AND NOT EXISTS (
            SELECT 1 FROM unnest(NEW.document_ids) AS d(id)
             WHERE NOT EXISTS (
               SELECT 1 FROM public.document_attachments da
                WHERE da.id = d.id AND da.company_id = NEW.company_id
             )
          )
        ))
     OR NEW.external_id IS DISTINCT FROM OLD.external_id
     OR NEW.provider IS DISTINCT FROM OLD.provider
     OR NEW.connection_id IS DISTINCT FROM OLD.connection_id
     OR NEW.company_id IS DISTINCT FROM OLD.company_id THEN
    RAISE EXCEPTION 'spend_items % is booked: its expense and archived answer cannot change', OLD.id
      USING ERRCODE = 'check_violation';
  END IF;

  -- A link set where none was: a booking's claim, or a link by hand. The
  -- company check above and spend_items_one_per_journal_entry hold it.
  IF OLD.journal_entry_id IS NULL THEN
    RETURN NEW;
  END IF;

  -- A set link moves only inside link_spend_item_to_entry, which names the
  -- expense in gnubok.spend_item_link for its own update, and only off a
  -- verifikat a plain storno released (reversed, no rättelse in its place)
  -- onto a posted one. Anything else would book the expense a second time.
  IF NEW.journal_entry_id IS DISTINCT FROM OLD.journal_entry_id AND NEW.journal_entry_id IS NOT NULL THEN
    SELECT je.status INTO v_old_status FROM public.journal_entries je WHERE je.id = OLD.journal_entry_id;
    IF coalesce(current_setting('gnubok.spend_item_link', true), '') IS DISTINCT FROM OLD.id::text
       OR v_old_status IS DISTINCT FROM 'reversed'
       OR v_new_status IS DISTINCT FROM 'posted'
       OR EXISTS (
         SELECT 1 FROM public.journal_entries c
          WHERE c.correction_of_id = OLD.journal_entry_id
            AND c.status <> 'cancelled'
       ) THEN
      RAISE EXCEPTION 'spend_items % is already linked to a verifikat', OLD.id
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  IF NEW.journal_entry_id IS NULL AND EXISTS (
    SELECT 1 FROM public.journal_entries je
     WHERE je.id = OLD.journal_entry_id AND je.status IN ('posted', 'reversed')
  ) THEN
    RAISE EXCEPTION 'spend_items % points at a posted verifikat: correct it with storno, never by unlinking', OLD.id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.spend_items_freeze_booked() FROM PUBLIC, anon, authenticated;

-- 3. The rules, restated: the recorded releases read with the rest ----------

CREATE OR REPLACE FUNCTION public.spend_item_link_verdict(
  p_company_id uuid,
  p_item_id uuid,
  p_entry_id uuid
)
RETURNS TABLE (
  verdict text,
  current_entry_id uuid,
  released_entry_id uuid,
  storno_entry_id uuid,
  released_entry_ids uuid[],
  amount_matches boolean
)
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_status text;
  v_ack text;
  v_amount numeric;
  v_currency text;
  v_pointer uuid;
  v_recorded uuid[];
  v_current uuid;
  v_booking record;
  v_storno uuid;
  v_released uuid[] := '{}';
  v_stornos uuid[] := '{}';
  v_released_one uuid;
  v_storno_one uuid;
  v_target record;
  v_root uuid;
  v_root_source text;
BEGIN
  SELECT i.status, i.ack_outcome, i.amount, i.currency, i.journal_entry_id, i.released_entry_ids
    INTO v_status, v_ack, v_amount, v_currency, v_pointer, v_recorded
    FROM public.spend_items i
   WHERE i.id = p_item_id AND i.company_id = p_company_id;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'item_not_found'::text, NULL::uuid, NULL::uuid, NULL::uuid, NULL::uuid[], NULL::boolean;
    RETURN;
  END IF;

  -- The expense's side: every verifikat that books or booked it, the one its
  -- link names, the ones a link moved off (recorded), and its own Kortköp
  -- verifikat (a deleted link leaves those).
  v_current := v_pointer;
  FOR v_booking IN
    SELECT je.id, je.status
      FROM public.journal_entries je
     WHERE je.company_id = p_company_id
       AND (je.id = v_pointer
            OR je.id = ANY (v_recorded)
            OR (je.source_type = 'spend_item' AND je.source_id = p_item_id))
     ORDER BY je.created_at, je.id
  LOOP
    IF v_booking.status = 'cancelled' THEN
      -- The claim of a booking that never committed: no booking.
      IF v_booking.id = v_pointer THEN
        v_current := NULL;
      END IF;
      CONTINUE;
    END IF;
    v_storno := NULL;
    IF v_booking.status = 'reversed' AND NOT EXISTS (
      SELECT 1 FROM public.journal_entries c
       WHERE c.correction_of_id = v_booking.id
         AND c.company_id = p_company_id
         AND c.status <> 'cancelled'
    ) THEN
      -- Released by a plain storno: the one that stands against it.
      SELECT s.id INTO v_storno
        FROM public.journal_entries s
       WHERE s.reverses_id = v_booking.id
         AND s.company_id = p_company_id
         AND s.status = 'posted'
       ORDER BY s.voucher_number, s.id
       LIMIT 1;
    END IF;
    IF v_storno IS NULL THEN
      -- Posted, a draft in flight, or reversed with a rättelse that books it.
      RETURN QUERY SELECT 'already_booked'::text, v_booking.id, NULL::uuid, NULL::uuid, NULL::uuid[], NULL::boolean;
      RETURN;
    END IF;
    v_released := v_released || v_booking.id;
    v_stornos := v_stornos || v_storno;
    -- The one shown: the verifikat the link names when it is released, else the latest.
    IF v_released_one IS NULL OR v_released_one IS DISTINCT FROM v_pointer THEN
      v_released_one := v_booking.id;
      v_storno_one := v_storno;
    END IF;
  END LOOP;

  IF cardinality(v_released) = 0 AND v_status IN ('rejected', 'no_entry') THEN
    RETURN QUERY SELECT 'not_bookable'::text, NULL::uuid, NULL::uuid, NULL::uuid, NULL::uuid[], NULL::boolean;
    RETURN;
  END IF;
  -- Received means its receipts are stored and the provider is answered.
  IF v_ack IS DISTINCT FROM 'received' THEN
    RETURN QUERY SELECT 'not_received'::text, v_current, v_released_one, v_storno_one, v_released, NULL::boolean;
    RETURN;
  END IF;

  -- No verifikat named: only whether the expense may take one.
  IF p_entry_id IS NULL THEN
    RETURN QUERY SELECT 'ok'::text, v_current, v_released_one, v_storno_one, v_released, NULL::boolean;
    RETURN;
  END IF;

  -- The verifikat's side.
  SELECT je.id, je.status, je.source_type, je.reverses_id, je.voucher_series, je.voucher_number, je.fiscal_period_id
    INTO v_target
    FROM public.journal_entries je
   WHERE je.id = p_entry_id AND je.company_id = p_company_id;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'entry_not_found'::text, v_current, v_released_one, v_storno_one, v_released, NULL::boolean;
    RETURN;
  END IF;
  IF v_target.status IS DISTINCT FROM 'posted' THEN
    RETURN QUERY SELECT 'entry_not_posted'::text, v_current, v_released_one, v_storno_one, v_released, NULL::boolean;
    RETURN;
  END IF;

  -- Booked by hand. A rättelse counts by what its chain started as; a storno never.
  SELECT r.root_id, r.root_source INTO v_root, v_root_source
    FROM public.spend_item_link_chain_root(p_company_id, p_entry_id) r;
  IF v_target.reverses_id IS NOT NULL
     OR v_target.source_type NOT IN ('manual', 'inbox_item', 'import', 'correction')
     OR v_root IS NULL
     OR v_root_source NOT IN ('manual', 'inbox_item', 'import') THEN
    RETURN QUERY SELECT 'entry_not_hand_booked'::text, v_current, v_released_one, v_storno_one, v_released, NULL::boolean;
    RETURN;
  END IF;

  -- A storno or a rättelse stands against it: it no longer books the purchase
  -- on its own. A moved storno leaves it 'posted' (storno-service.ts).
  IF EXISTS (
    SELECT 1 FROM public.journal_entries c
     WHERE c.company_id = p_company_id
       AND (c.reverses_id = p_entry_id OR c.correction_of_id = p_entry_id)
       AND c.status <> 'cancelled'
  ) THEN
    RETURN QUERY SELECT 'entry_corrected'::text, v_current, v_released_one, v_storno_one, v_released, NULL::boolean;
    RETURN;
  END IF;

  -- One purchase booked by hand and corrected is still one purchase: no
  -- other expense may name any verifikat of its rättelse chain.
  IF EXISTS (
    WITH RECURSIVE chain AS (
      SELECT v_root AS id, 0 AS depth
      UNION ALL
      SELECT c.id, chain.depth + 1
        FROM public.journal_entries c
        JOIN chain ON c.correction_of_id = chain.id
       WHERE c.company_id = p_company_id AND chain.depth < 50
    )
    SELECT 1
      FROM public.spend_items o
      JOIN chain ON o.journal_entry_id = chain.id
     WHERE o.company_id = p_company_id
       AND o.id <> p_item_id
  ) THEN
    RETURN QUERY SELECT 'entry_taken'::text, v_current, v_released_one, v_storno_one, v_released, NULL::boolean;
    RETURN;
  END IF;

  -- After each storno that released the expense: in its series and fiscal
  -- year, numbered after it.
  IF EXISTS (
    SELECT 1 FROM public.journal_entries s
     WHERE s.id = ANY (v_stornos)
       AND (s.voucher_series IS DISTINCT FROM v_target.voucher_series
            OR s.fiscal_period_id IS DISTINCT FROM v_target.fiscal_period_id
            OR v_target.voucher_number IS NULL
            OR s.voucher_number IS NULL
            OR v_target.voucher_number <= s.voucher_number)
  ) THEN
    RETURN QUERY SELECT 'entry_before_storno'::text, v_current, v_released_one, v_storno_one, v_released, NULL::boolean;
    RETURN;
  END IF;

  RETURN QUERY SELECT 'ok'::text, v_current, v_released_one, v_storno_one, v_released,
    public.spend_item_amount_on_entry(p_entry_id, v_amount, v_currency);
END;
$$;

REVOKE ALL ON FUNCTION public.spend_item_link_verdict(uuid, uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.spend_item_link_verdict(uuid, uuid, uuid) TO authenticated, service_role;

COMMENT ON FUNCTION public.spend_item_link_verdict(uuid, uuid, uuid) IS
  'Whether a card expense may be linked to a verifikat booked by hand (p_entry_id), or may take a link at all (p_entry_id NULL): ok, or why not, with the link it holds now and the verifikat a plain storno released, the recorded ones included. Read-only; the rules are in migrations 20261214113517 and 20261214161513.';

-- 4. The write, restated: the releases it moves off are recorded ------------

CREATE OR REPLACE FUNCTION public.link_spend_item_to_entry(
  p_company_id uuid,
  p_item_id uuid,
  p_entry_id uuid,
  p_user_id uuid,
  p_expected_raw_sha256 text,
  p_current_entry_id uuid,
  p_link_basis text,
  p_link_evidence jsonb
)
RETURNS TABLE (
  outcome text,
  released_entry_id uuid,
  storno_entry_id uuid
)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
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
       AND cm.role NOT IN ('viewer', 'invoicer')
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
$$;

REVOKE ALL ON FUNCTION public.link_spend_item_to_entry(uuid, uuid, uuid, uuid, text, uuid, text, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.link_spend_item_to_entry(uuid, uuid, uuid, uuid, text, uuid, text, jsonb) TO service_role;

COMMENT ON FUNCTION public.link_spend_item_to_entry(uuid, uuid, uuid, uuid, text, uuid, text, jsonb) IS
  'Links a card expense to the verifikat a person booked by hand, under the rules of spend_item_link_verdict, records the verifikat a storno released that the link moves off (released_entry_ids), and writes who and when (booked_by, booked_at, audit_log with the acting credential). Changes no verifikat. Service role only: lib/spend/link-entry.ts.';

-- 5. The verifikat a card expense keeps, as one rule -----------------------

CREATE OR REPLACE FUNCTION public.spend_item_entry_delete_refusal(p_company_id uuid, p_entry_id uuid)
RETURNS text
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
  SELECT CASE
    -- The verifikat a card expense is linked to, once the expense was booked
    -- before it: a release is recorded, or a Kortköp verifikat of its own
    -- besides this one is not a cancelled draft.
    WHEN EXISTS (
      SELECT 1
        FROM public.spend_items si
       WHERE si.company_id = p_company_id
         AND si.journal_entry_id = p_entry_id
         AND (cardinality(si.released_entry_ids) > 0
              OR EXISTS (
                SELECT 1
                  FROM public.journal_entries o
                 WHERE o.company_id = p_company_id
                   AND o.source_type = 'spend_item'
                   AND o.source_id = si.id
                   AND o.status <> 'cancelled'
                   AND o.id <> p_entry_id
              ))
    ) THEN 'JOURNAL_ENTRY_DELETE_SPEND_ITEM_LINK'
    -- A storno of a verifikat that released a card expense: the release is
    -- recorded, or the verifikat is the expense's own Kortköp verifikat and
    -- the link names another verifikat or none.
    WHEN EXISTS (
      SELECT 1
        FROM public.journal_entries s
       WHERE s.id = p_entry_id
         AND s.company_id = p_company_id
         AND s.reverses_id IS NOT NULL
         AND (EXISTS (
                SELECT 1
                  FROM public.spend_items si
                 WHERE si.company_id = p_company_id
                   AND s.reverses_id = ANY (si.released_entry_ids)
              )
              OR EXISTS (
                SELECT 1
                  FROM public.journal_entries o
                  JOIN public.spend_items si
                    ON si.id = o.source_id
                   AND si.company_id = p_company_id
                 WHERE o.id = s.reverses_id
                   AND o.company_id = p_company_id
                   AND o.source_type = 'spend_item'
                   AND si.journal_entry_id IS DISTINCT FROM o.id
              ))
    ) THEN 'JOURNAL_ENTRY_DELETE_SPEND_ITEM_STORNO'
  END
$$;

REVOKE ALL ON FUNCTION public.spend_item_entry_delete_refusal(uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.spend_item_entry_delete_refusal(uuid, uuid) TO authenticated, service_role;

COMMENT ON FUNCTION public.spend_item_entry_delete_refusal(uuid, uuid) IS
  'Why Radera senaste verifikat refuses this verifikat for a card expense, by the registered name delete_last_voucher raises, or NULL: JOURNAL_ENTRY_DELETE_SPEND_ITEM_LINK for the verifikat a card expense booked before is linked to, JOURNAL_ENTRY_DELETE_SPEND_ITEM_STORNO for a storno of a verifikat that released one. Read by delete_last_voucher and, with the caller''s rights, by the verifikat page (lib/core/bookkeeping/voucher-delete-guard.ts).';

-- 6. Radera senaste verifikat, restated: a card expense's verifikat stays ---

CREATE OR REPLACE FUNCTION public.delete_last_voucher(p_company_id uuid, p_entry_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_entry            record;
  v_period           record;
  v_max_voucher      integer;
  v_ref_count        integer;
  v_caller_role      text;
  v_snapshot         jsonb;
  v_lines_snapshot   jsonb;
  v_is_period_ib     boolean := false;
  v_claim_ids        uuid[];
  v_removed_payments jsonb := '[]'::jsonb;
  v_touched_invoices uuid[];
  v_register_effects jsonb := '{}'::jsonb;
  v_original_source_type text;
  v_original_source_id   uuid;
  v_row_id               uuid;
  v_row_entry_id         uuid;
  v_row_ignored          boolean;
  v_row_elsewhere        boolean := false;
  v_returned_tax_row_ids uuid[];
  v_tax_row_id           uuid;
  v_relinked_invoice_id  uuid;
  v_root_source_type     text;
  v_root_source_id       uuid;
  v_corrected_status     text;
  v_released_invoice_ids uuid[];
  v_lock_date            date;
  v_spend_refusal        text;
BEGIN
  SELECT cm.role INTO v_caller_role
  FROM company_members cm
  WHERE cm.company_id = p_company_id
    AND cm.user_id = auth.uid();

  IF v_caller_role IS NULL OR v_caller_role NOT IN ('owner', 'admin') THEN
    RAISE EXCEPTION 'Only company owners and admins can delete vouchers';
  END IF;

  SELECT * INTO v_entry
  FROM journal_entries
  WHERE id = p_entry_id
    AND company_id = p_company_id
  FOR UPDATE;

  IF v_entry IS NULL THEN
    RAISE EXCEPTION 'Journal entry not found';
  END IF;

  IF v_entry.status NOT IN ('posted', 'draft') THEN
    RAISE EXCEPTION 'Only posted or draft entries can be deleted (current status: %)', v_entry.status;
  END IF;

  SELECT jsonb_agg(to_jsonb(l)) INTO v_lines_snapshot
  FROM journal_entry_lines l
  WHERE l.journal_entry_id = p_entry_id;

  v_snapshot := to_jsonb(v_entry) || jsonb_build_object('lines', COALESCE(v_lines_snapshot, '[]'::jsonb));

  IF v_entry.status = 'draft' THEN
    PERFORM set_config('gnubok.allow_delete', 'true', true);

    UPDATE document_attachments
    SET journal_entry_id = NULL
    WHERE journal_entry_id = p_entry_id;

    DELETE FROM journal_entries WHERE id = p_entry_id;

    PERFORM set_config('gnubok.allow_delete', '', true);

    INSERT INTO audit_log (user_id, company_id, action, table_name, record_id, actor_id, old_state, description)
    VALUES (
      v_entry.user_id,
      p_company_id,
      'DELETE',
      'journal_entries',
      p_entry_id,
      auth.uid(),
      v_snapshot,
      'Deleted draft journal entry (delete_last_voucher RPC, caller: ' || auth.uid() || ')'
    );

    RETURN jsonb_build_object(
      'deleted', true,
      'voucher_series', v_entry.voucher_series,
      'voucher_number', v_entry.voucher_number,
      'was_draft', true
    );
  END IF;

  SELECT * INTO v_period
  FROM fiscal_periods
  WHERE id = v_entry.fiscal_period_id
  FOR UPDATE;

  IF v_period.is_closed THEN
    RAISE EXCEPTION 'Cannot delete voucher in a closed fiscal period';
  END IF;

  IF v_period.locked_at IS NOT NULL THEN
    RAISE EXCEPTION 'Cannot delete voucher in a locked fiscal period';
  END IF;

  PERFORM 1 FROM voucher_sequences
  WHERE company_id = p_company_id
    AND fiscal_period_id = v_entry.fiscal_period_id
    AND voucher_series = v_entry.voucher_series
  FOR UPDATE;

  SELECT MAX(voucher_number) INTO v_max_voucher
  FROM journal_entries
  WHERE company_id = p_company_id
    AND fiscal_period_id = v_entry.fiscal_period_id
    AND voucher_series = v_entry.voucher_series
    AND status NOT IN ('cancelled', 'draft');

  IF v_entry.voucher_number != v_max_voucher THEN
    RAISE EXCEPTION 'Kan bara radera det sista verifikatet i serien. % har nummer % men senaste är %',
      v_entry.voucher_series, v_entry.voucher_number, v_max_voucher;
  END IF;

  SELECT COUNT(*) INTO v_ref_count
  FROM journal_entries
  WHERE company_id = p_company_id
    AND status != 'cancelled'
    AND (reverses_id = p_entry_id OR correction_of_id = p_entry_id);

  IF v_ref_count > 0 THEN
    RAISE EXCEPTION 'Cannot delete: other entries reference this voucher (% references)',
      v_ref_count;
  END IF;

  -- Half of a month end's currency revaluation pair is undone only whole,
  -- by a storno of each half on its own date: the two turn each other back
  -- across the month end, and the half left after a delete would stand
  -- alone (is_month_end_revaluation_half). A draft of one was deleted above
  -- as any draft is.
  IF public.is_month_end_revaluation_half(p_entry_id) THEN
    RAISE EXCEPTION 'Verifikatet är ena halvan av valutaomvärderingen per månadsskifte och dess återföring, som tar ut varandra över månadsskiftet, och raderas inte ensamt. Makulera båda verifikaten, vart och ett på sitt eget datum.'
      USING ERRCODE = 'P0001',
            HINT = 'fx_monthly_revaluation_pair',
            DETAIL = p_entry_id::text;
  END IF;

  -- The verifikat a K3 transition was booked with, which k3_transitions
  -- names once commit_k3_transition has posted it, is corrected by a storno
  -- (BFL 5 kap. 5 §), never deleted: the delete would take the transition
  -- and its split records with it (ON DELETE CASCADE) and leave the
  -- components the splits made on the assets (K3 35.18). The storno opens
  -- the transition again with its splits (see the file header).
  IF EXISTS (
    SELECT 1
    FROM k3_transitions t
    WHERE t.company_id = p_company_id
      AND t.journal_entry_id = p_entry_id
  ) THEN
    RAISE EXCEPTION 'JOURNAL_ENTRY_DELETE_K3_TRANSITION'
      USING ERRCODE = 'PT409',
            HINT = 'Reverse the transition voucher (storno): the transition opens again with its component splits and is booked again.',
            DETAIL = p_entry_id::text;
  END IF;

  -- A card expense keeps every verifikat that booked it
  -- (spend_item_entry_delete_refusal, see the file header): the verifikat it
  -- is linked to once it was booked before, corrected by a storno, and a
  -- storno of a verifikat that released it, which stays. A first booking,
  -- and a storno of the verifikat the link still names, are deleted as
  -- before.
  v_spend_refusal := public.spend_item_entry_delete_refusal(p_company_id, p_entry_id);
  IF v_spend_refusal = 'JOURNAL_ENTRY_DELETE_SPEND_ITEM_LINK' THEN
    RAISE EXCEPTION 'JOURNAL_ENTRY_DELETE_SPEND_ITEM_LINK'
      USING ERRCODE = 'PT409',
            HINT = 'Reverse the voucher (storno) instead: the card expense can then be linked to a voucher booked after the storno.',
            DETAIL = p_entry_id::text;
  ELSIF v_spend_refusal = 'JOURNAL_ENTRY_DELETE_SPEND_ITEM_STORNO' THEN
    RAISE EXCEPTION 'JOURNAL_ENTRY_DELETE_SPEND_ITEM_STORNO'
      USING ERRCODE = 'PT409',
            HINT = 'The storno stays, as a storno is never reversed. If the card expense is booked wrong, reverse the voucher it is linked to now.',
            DETAIL = p_entry_id::text;
  END IF;

  -- The company's lock date, as enforce_company_lock_date reads it for a new
  -- verifikat. Read after the lock on the fiscal year's row above: see the
  -- file header.
  SELECT cs.bookkeeping_locked_through INTO v_lock_date
  FROM company_settings cs
  WHERE cs.company_id = p_company_id;

  IF v_lock_date IS NOT NULL AND v_entry.entry_date <= v_lock_date THEN
    RAISE EXCEPTION 'Bokföringen är låst t.o.m. %: använd rättelseverifikat (storno).', v_lock_date;
  END IF;

  -- A correction carries the pointer of the utlagg correctEntry moved off the
  -- original. Returned here, ahead of the register checks: they read a claim
  -- that names this verifikat as its own, refused when paid out and removed
  -- with the verifikat, and this claim's verifikat is the original again. A
  -- refusal further down rolls this back with everything else.
  IF v_entry.correction_of_id IS NOT NULL THEN
    UPDATE expense_claims
    SET journal_entry_id = v_entry.correction_of_id
    WHERE company_id = p_company_id
      AND journal_entry_id = p_entry_id;
  END IF;

  -- ===== Registers that hang on this verifikat (see the file header) =====
  -- Refusals first, mutations after: nothing below may change a row before
  -- every reason to refuse the whole delete has been checked.

  -- Utlagg, by the forward FK and by the entry's own source link (covers a
  -- failed back-link write). Locked: create_expense_payout_batch and
  -- settle_expense_claims_via_salary_run lock the same rows, so payout state
  -- cannot appear between this check and the delete.
  SELECT array_agg(c.id) INTO v_claim_ids
  FROM (
    SELECT ec.id
    FROM expense_claims ec
    WHERE ec.company_id = p_company_id
      AND (
        ec.journal_entry_id = p_entry_id
        OR (v_entry.source_type = 'expense_claim' AND ec.id = v_entry.source_id)
      )
    FOR UPDATE
  ) c;

  IF v_claim_ids IS NOT NULL THEN
    -- Money that has moved outranks the delete. Refuse here, while the
    -- verifikat still exists, instead of leaving a paid claim without one.
    IF EXISTS (
      SELECT 1 FROM expense_claims ec
      WHERE ec.id = ANY (v_claim_ids)
        AND (ec.status = 'paid' OR ec.payout_batch_id IS NOT NULL)
    ) THEN
      RAISE EXCEPTION 'Verifikatet kan inte raderas: utlägget är redan utbetalt eller ligger i en utbetalning. Ångra utbetalningen först.';
    END IF;

    -- Any payslip line, draft included: deleting a verifikat is not a request
    -- to change a salary run. The register's own delete handles a draft line.
    IF EXISTS (
      SELECT 1 FROM salary_line_items sli
      WHERE sli.source_expense_claim_id = ANY (v_claim_ids)
    ) THEN
      RAISE EXCEPTION 'Verifikatet kan inte raderas: utlägget ligger på ett lönebesked. Ta bort raden från lönebeskedet först.';
    END IF;
  END IF;

  -- Supplier payment rows on this entry, by FK. Removed by id and kept whole
  -- in the snapshot: the table has no audit trigger of its own.
  WITH removed AS (
    DELETE FROM supplier_invoice_payments sip
    WHERE sip.company_id = p_company_id
      AND sip.journal_entry_id = p_entry_id
    RETURNING sip.*
  )
  SELECT COALESCE(jsonb_agg(to_jsonb(r)), '[]'::jsonb) INTO v_removed_payments
  FROM removed r;

  -- Revert each invoice by exactly its removed share. An invoice whose
  -- payment verifikat this is but that has no payment row (cash payment:
  -- always a full payment) is reverted in full, as the TS sync does.
  WITH share AS (
    SELECT (p ->> 'supplier_invoice_id')::uuid AS invoice_id,
           SUM((p ->> 'amount')::numeric)      AS amount
    FROM jsonb_array_elements(v_removed_payments) p
    GROUP BY 1
  ),
  target AS (
    SELECT si.id,
           -- A row of an invoice below zero is negative (20261210002000):
           -- its revert stays on that side of zero, as every other does.
           CASE WHEN COALESCE(s.amount, si.paid_amount) < 0
                THEN LEAST(ROUND(si.paid_amount - COALESCE(s.amount, si.paid_amount), 2), 0)
                ELSE GREATEST(ROUND(si.paid_amount - COALESCE(s.amount, si.paid_amount), 2), 0)
           END AS new_paid
    FROM supplier_invoices si
    LEFT JOIN share s ON s.invoice_id = si.id
    WHERE si.company_id = p_company_id
      AND (s.invoice_id IS NOT NULL OR si.payment_journal_entry_id = p_entry_id)
    FOR UPDATE OF si
  ),
  reverted AS (
    UPDATE supplier_invoices si
    SET paid_amount      = t.new_paid,
        remaining_amount = ROUND(si.total - t.new_paid, 2),
        -- Back to what the row's own facts say. 'approved' only if someone
        -- attested it: a privately paid invoice is inserted as 'paid' and was
        -- never approved, so claiming 'approved' would invent an attest.
        status = CASE
          WHEN t.new_paid <> 0 THEN 'partially_paid'
          WHEN si.due_date IS NOT NULL AND si.due_date < CURRENT_DATE THEN 'overdue'
          WHEN si.approved_at IS NOT NULL THEN 'approved'
          ELSE 'registered'
        END,
        paid_at = CASE WHEN t.new_paid <> 0 THEN si.paid_at ELSE NULL END,
        payment_journal_entry_id = CASE
          WHEN si.payment_journal_entry_id = p_entry_id THEN NULL
          ELSE si.payment_journal_entry_id
        END,
        -- "Paid with private funds" describes a payment. With nothing paid
        -- it is no longer true, and the row is an ordinary unpaid invoice.
        paid_with_private_funds = CASE WHEN t.new_paid <> 0 THEN si.paid_with_private_funds ELSE false END
    FROM target t
    WHERE si.id = t.id
    RETURNING si.id
  )
  SELECT array_agg(id) INTO v_touched_invoices FROM reverted;

  -- Release the bank lines: the pointer FK clears itself on delete, but
  -- supplier_invoice_id / category / is_business do not, and they keep the
  -- line out of the inbox. Only lines tied to this entry or its payment rows.
  UPDATE transactions t
  SET journal_entry_id    = NULL,
      supplier_invoice_id = NULL,
      is_business         = NULL,
      category            = NULL
  WHERE t.company_id = p_company_id
    AND v_touched_invoices IS NOT NULL
    AND t.supplier_invoice_id = ANY (v_touched_invoices)
    AND (
      t.journal_entry_id = p_entry_id
      OR t.id IN (
        SELECT (p ->> 'transaction_id')::uuid
        FROM jsonb_array_elements(v_removed_payments) p
        WHERE p ->> 'transaction_id' IS NOT NULL
      )
    );

  -- Eligibility was settled above, under lock. salary_line_items is
  -- ON DELETE RESTRICT, so a line that appeared anyway still refuses here.
  IF v_claim_ids IS NOT NULL THEN
    DELETE FROM expense_claims ec
    WHERE ec.company_id = p_company_id
      AND ec.id = ANY (v_claim_ids);
  END IF;

  v_register_effects := jsonb_build_object(
    'removed_expense_claim_ids',       COALESCE(to_jsonb(v_claim_ids), '[]'::jsonb),
    'removed_supplier_payments',       v_removed_payments,
    'reverted_supplier_invoice_ids',   COALESCE(to_jsonb(v_touched_invoices), '[]'::jsonb)
  );
  v_snapshot := v_snapshot || jsonb_build_object('register_effects', v_register_effects);

  -- The original the rättelse chain starts from: the verifikat this storno
  -- reverses or this correction corrects, followed over correction_of_id to
  -- the one that corrects nothing, at most 10 hops counted from the
  -- verifikat the storno reverses or from this correction, as
  -- correctedOriginalOf (lib/core/bookkeeping/correction-chain.ts) walks it
  -- for the reversal hooks. A verifikat that is not a correction is its own
  -- root. A chain that does not end within the hops gives no root.
  IF COALESCE(v_entry.correction_of_id, v_entry.reverses_id) IS NOT NULL THEN
    WITH RECURSIVE chain AS (
      SELECT e.id, e.correction_of_id, e.source_type, e.source_id,
             CASE WHEN v_entry.correction_of_id IS NOT NULL THEN 1 ELSE 0 END AS hops
      FROM journal_entries e
      WHERE e.id = COALESCE(v_entry.correction_of_id, v_entry.reverses_id)
        AND e.company_id = p_company_id
      UNION ALL
      SELECT p.id, p.correction_of_id, p.source_type, p.source_id, c.hops + 1
      FROM chain c
      JOIN journal_entries p
        ON p.id = c.correction_of_id
       AND p.company_id = p_company_id
      WHERE c.hops < 10
    )
    SELECT c.source_type, c.source_id
    INTO v_root_source_type, v_root_source_id
    FROM chain c
    WHERE c.correction_of_id IS NULL
    LIMIT 1;
  END IF;

  IF v_entry.reverses_id IS NOT NULL THEN
    -- Deleting a storno brings its original back as posted. When the original
    -- booked a bank row, that row was released when it was un-booked (pointer,
    -- is_business and category cleared). Without the row the original is a
    -- posted verifikat its bank row does not know about: the row waits in
    -- Att bokfora and a second booking books the money twice.
    SELECT o.source_type, o.source_id
    INTO v_original_source_type, v_original_source_id
    FROM journal_entries o
    WHERE o.id = v_entry.reverses_id
      AND o.company_id = p_company_id;

    IF v_original_source_type = 'bank_transaction' AND v_original_source_id IS NOT NULL THEN
      SELECT t.id, t.journal_entry_id, t.is_ignored
      INTO v_row_id, v_row_entry_id, v_row_ignored
      FROM transactions t
      WHERE t.id = v_original_source_id
        AND t.company_id = p_company_id
      FOR UPDATE;

      IF v_row_id IS NOT NULL THEN
        v_row_elsewhere :=
          (v_row_entry_id IS NOT NULL AND v_row_entry_id <> v_entry.reverses_id)
          OR EXISTS (SELECT 1 FROM transaction_voucher_links l
                     WHERE l.transaction_id = v_row_id AND l.journal_entry_id <> v_entry.reverses_id)
          OR EXISTS (SELECT 1 FROM invoice_payments ip
                     WHERE ip.transaction_id = v_row_id AND ip.journal_entry_id IS DISTINCT FROM v_entry.reverses_id)
          OR EXISTS (SELECT 1 FROM supplier_invoice_payments sp
                     WHERE sp.transaction_id = v_row_id AND sp.journal_entry_id IS DISTINCT FROM v_entry.reverses_id);

        -- The row was booked again after the storno: bringing the original
        -- back would book the same money twice. Refused before anything moves.
        IF v_row_elsewhere THEN
          RAISE EXCEPTION 'Verifikatet kan inte raderas: bankraden som det makulerade verifikatet bokade är bokförd igen. Radera eller makulera den nya bokningen först.';
        END IF;
      END IF;
    END IF;

    -- The same for a supplier invoice: the original is its registration, or
    -- a correction of it, and the invoice was booked on another verifikat
    -- that stands since the storno (Bokför after the storno cleared the
    -- pointer). Bringing the original back would book the purchase twice.
    -- Refused before anything moves.
    IF v_original_source_type IN ('supplier_invoice_registered', 'correction')
       AND v_root_source_type = 'supplier_invoice_registered'
       AND v_root_source_id IS NOT NULL
       AND EXISTS (
         SELECT 1
         FROM supplier_invoices si
         JOIN journal_entries b
           ON b.id = si.registration_journal_entry_id
          AND b.company_id = p_company_id
          AND b.status = 'posted'
         WHERE si.id = v_root_source_id
           AND si.company_id = p_company_id
           AND si.registration_journal_entry_id <> v_entry.reverses_id
       ) THEN
      RAISE EXCEPTION 'Verifikatet kan inte raderas: leverantörsfakturan som det makulerade verifikatet bokade är bokförd igen. Radera eller makulera den nya bokningen först.';
    END IF;

    PERFORM set_config('gnubok.allow_delete', 'true', true);
    UPDATE journal_entries
    SET status = 'posted', reversed_by_id = NULL
    WHERE id = v_entry.reverses_id
      AND company_id = p_company_id;

    -- The row follows its verifikat back, in the state the booking flows
    -- leave it in ('uncategorized' is the column default; the verifikat is the
    -- booking truth). A row the user ignored stays as the user left it.
    IF v_row_id IS NOT NULL AND v_row_entry_id IS NULL AND NOT COALESCE(v_row_ignored, false) THEN
      UPDATE transactions
      SET journal_entry_id = v_entry.reverses_id,
          is_business      = true,
          category         = 'uncategorized'
      WHERE id = v_row_id
        AND company_id = p_company_id
        AND journal_entry_id IS NULL;

      v_snapshot := jsonb_set(
        v_snapshot, '{register_effects,reanchored_transaction_id}', to_jsonb(v_row_id), true
      );
    END IF;

    -- A tax account booking ('tax_account', or 'system' from before that
    -- type) names its skattekonto row in source_id, and reverseEntry cleared
    -- the row's pointer. The row names the original again, and its proposal
    -- goes with the link as Koppla writes it. A row linked elsewhere or
    -- ignored since stays as it is. A 'system' verifikat that is not a tax
    -- account booking (a disposal, a component replacement) names no tax row
    -- and matches nothing.
    IF v_original_source_type IN ('tax_account', 'system') AND v_original_source_id IS NOT NULL THEN
      UPDATE skattekonto_transactions
      SET journal_entry_id           = v_entry.reverses_id,
          suggested_journal_entry_id = NULL,
          suggested_at               = NULL
      WHERE id = v_original_source_id
        AND company_id = p_company_id
        AND journal_entry_id IS NULL
        AND is_ignored = false
      RETURNING id INTO v_tax_row_id;

      IF v_tax_row_id IS NOT NULL THEN
        v_snapshot := jsonb_set(
          v_snapshot, '{register_effects,reanchored_tax_account_row_id}', to_jsonb(v_tax_row_id), true
        );
      END IF;
    END IF;

    -- A supplier invoice's registration names the invoice in source_id, and
    -- the storno cleared the invoice's pointer to it. The invoice names the
    -- original again, the pointer alone as Bokför's hand-back writes it. An
    -- invoice that names another verifikat (one that stands refused the
    -- delete above), or retired ('reversed': the undo of a failed
    -- registration), stays as it is. The original is the
    -- registration itself or a correction of it: the reversal hook follows a
    -- correction to its registration and clears the pointer the same way, so
    -- the invoice is the one the chain's root names.
    IF v_original_source_type IN ('supplier_invoice_registered', 'correction')
       AND v_root_source_type = 'supplier_invoice_registered'
       AND v_root_source_id IS NOT NULL THEN
      UPDATE supplier_invoices
      SET registration_journal_entry_id = v_entry.reverses_id
      WHERE id = v_root_source_id
        AND company_id = p_company_id
        AND registration_journal_entry_id IS NULL
        AND status <> 'reversed'
        AND reversed_at IS NULL
      RETURNING id INTO v_relinked_invoice_id;

      IF v_relinked_invoice_id IS NOT NULL THEN
        v_snapshot := jsonb_set(
          v_snapshot, '{register_effects,reanchored_supplier_invoice_id}', to_jsonb(v_relinked_invoice_id), true
        );
      END IF;
    END IF;
  END IF;

  -- #2364: a correction carries the bank anchors correctEntry moved off the
  -- original. Return them before the FKs drop them with the row (pointer:
  -- ON DELETE SET NULL, junction: ON DELETE CASCADE), so the original, once
  -- its storno is deleted too, still explains its bank rows.
  --
  -- It carries the pointers of the records it books the same way: the invoice
  -- (invoices.journal_entry_id, supplier_invoices.registration_journal_entry_id)
  -- and the inbox item it was booked from
  -- (invoice_inbox_items.created_journal_entry_id), all ON DELETE SET NULL.
  -- Returned to the original too, so each names the verifikat that books it
  -- once the storno is deleted as well. The utlagg went back above.
  IF v_entry.correction_of_id IS NOT NULL THEN
    UPDATE transactions
    SET journal_entry_id = v_entry.correction_of_id
    WHERE company_id = p_company_id
      AND journal_entry_id = p_entry_id;

    DELETE FROM transaction_voucher_links l
    WHERE l.company_id = p_company_id
      AND l.journal_entry_id = p_entry_id
      AND EXISTS (
        SELECT 1 FROM transaction_voucher_links x
        WHERE x.transaction_id = l.transaction_id
          AND x.journal_entry_id = v_entry.correction_of_id
      );

    UPDATE transaction_voucher_links
    SET journal_entry_id = v_entry.correction_of_id
    WHERE company_id = p_company_id
      AND journal_entry_id = p_entry_id;

    UPDATE invoices
    SET journal_entry_id = v_entry.correction_of_id
    WHERE company_id = p_company_id
      AND journal_entry_id = p_entry_id;

    -- A correction of a registration whose storno still stands: the
    -- registration stays reversed after this delete, and a supplier invoice
    -- never names a reversed registration (the reversal hook clears the
    -- pointer after a storno of it or of its correction). The invoice the
    -- registration was booked from (the chain root's source_id) names
    -- nothing instead, so it reads not booked and Bokför books it, and
    -- deleting the storno later hands it back (the storno branch above, by
    -- that same source_id). Any other invoice that names the correction is
    -- handed back to the verifikat it corrects, as before.
    SELECT o.status INTO v_corrected_status
    FROM journal_entries o
    WHERE o.id = v_entry.correction_of_id
      AND o.company_id = p_company_id;

    IF v_corrected_status IS DISTINCT FROM 'posted'
       AND v_root_source_type = 'supplier_invoice_registered'
       AND v_root_source_id IS NOT NULL THEN
      WITH released AS (
        UPDATE supplier_invoices
        SET registration_journal_entry_id = NULL
        WHERE id = v_root_source_id
          AND company_id = p_company_id
          AND registration_journal_entry_id = p_entry_id
        RETURNING id
      )
      SELECT array_agg(id) INTO v_released_invoice_ids FROM released;

      IF v_released_invoice_ids IS NOT NULL THEN
        v_snapshot := jsonb_set(
          v_snapshot, '{register_effects,released_supplier_invoice_ids}', to_jsonb(v_released_invoice_ids), true
        );
      END IF;
    END IF;

    UPDATE supplier_invoices
    SET registration_journal_entry_id = v_entry.correction_of_id
    WHERE company_id = p_company_id
      AND registration_journal_entry_id = p_entry_id;

    UPDATE invoice_inbox_items
    SET created_journal_entry_id = v_entry.correction_of_id
    WHERE company_id = p_company_id
      AND created_journal_entry_id = p_entry_id;

    -- The tax account rows the correction took over from the original
    -- (lib/skatteverket/handlers/tax-row-follows-correction.ts) go back the
    -- same way, the pointer alone as that move wrote it.
    WITH returned AS (
      UPDATE skattekonto_transactions
      SET journal_entry_id = v_entry.correction_of_id
      WHERE company_id = p_company_id
        AND journal_entry_id = p_entry_id
      RETURNING id
    )
    SELECT array_agg(id) INTO v_returned_tax_row_ids FROM returned;

    IF v_returned_tax_row_ids IS NOT NULL THEN
      v_snapshot := jsonb_set(
        v_snapshot, '{register_effects,returned_tax_account_row_ids}', to_jsonb(v_returned_tax_row_ids), true
      );
    END IF;
  END IF;

  v_is_period_ib := (v_period.opening_balance_entry_id = p_entry_id);
  IF v_is_period_ib THEN
    UPDATE fiscal_periods
    SET opening_balances_set = false
    WHERE id = v_entry.fiscal_period_id;

    UPDATE fiscal_periods
    SET opening_balance_entry_id = NULL
    WHERE id = v_entry.fiscal_period_id;
  END IF;

  UPDATE sie_imports
  SET opening_balance_entry_id = NULL
  WHERE opening_balance_entry_id = p_entry_id;

  PERFORM set_config('gnubok.allow_delete', 'true', true);

  UPDATE document_attachments
  SET journal_entry_id = NULL
  WHERE journal_entry_id = p_entry_id;

  DELETE FROM journal_entries WHERE id = p_entry_id;

  PERFORM set_config('gnubok.allow_delete', '', true);

  UPDATE voucher_sequences
  SET last_number = GREATEST(last_number - 1, 0)
  WHERE company_id = p_company_id
    AND fiscal_period_id = v_entry.fiscal_period_id
    AND voucher_series = v_entry.voucher_series;

  INSERT INTO audit_log (user_id, company_id, action, table_name, record_id, actor_id, old_state, description)
  VALUES (
    v_entry.user_id,
    p_company_id,
    'DELETE',
    'journal_entries',
    p_entry_id,
    auth.uid(),
    v_snapshot,
    'Deleted voucher ' || v_entry.voucher_series || v_entry.voucher_number ||
    CASE WHEN v_is_period_ib THEN ' (was period IB)' ELSE '' END ||
    ' (delete_last_voucher RPC, caller: ' || auth.uid() || ')'
  );

  RETURN jsonb_build_object(
    'deleted', true,
    'voucher_series', v_entry.voucher_series,
    'voucher_number', v_entry.voucher_number,
    'was_period_ib', v_is_period_ib
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.delete_last_voucher(uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.delete_last_voucher(uuid, uuid) TO authenticated, service_role;

NOTIFY pgrst, 'reload schema';
