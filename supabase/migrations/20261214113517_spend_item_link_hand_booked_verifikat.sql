SELECT set_config('lock_timeout', '5s', true);

-- A card expense booked by hand: the expense is linked to the verifikat a
-- person booked, and nothing in the books changes.
-- pg-test: tests/pg/spend-link-hand-booked.pg.test.ts
--
-- Some expenses are never booked from Kortköp: representation with Swedish
-- VAT (the deduction is capped per person and occasion, ML 13 kap 24-25 §§,
-- which the expense does not say), reverse charge whose receipt has not
-- arrived, and an expense whose verifikat a plain storno reversed. A person
-- books those by hand. Until now the expense then waited for ever, or read
-- booked from a verifikat a storno had cancelled. This links the expense to
-- the verifikat the person booked:
--
--   * the link is a pointer on the expense (spend_items.journal_entry_id),
--     as a Kortköp booking's is: the verifikat, its lines and its number are
--     not touched (BFL 5 kap 5 §). Booked still means having a verifikat
--     (normalizeItemSummary);
--   * who linked and when: booked_by and booked_at on the expense, and an
--     audit_log row with the link before and after and the link's basis;
--   * the receipts become the verifikat's underlag through the document link
--     path the application already uses (lib/documents/link-document.ts),
--     never here: a receipt nothing holds is linked, one the reversed
--     verifikat holds gets a byte-identical copy (it stays that verifikat's
--     underlag, BFL 7 kap), and nothing is moved or deleted.
--
-- Which expense may take a link (spend_item_link_verdict, the one place the
-- rule is written; the write and the candidate list read it). What books or
-- booked it is the verifikat its link names and its own Kortköp verifikat
-- (source spend_item), which a deleted link leaves behind:
--   * one received and booked by none of them: ready or review, never
--     rejected or no_entry. A draft a failed booking cancelled books nothing;
--   * one each of whose verifikat a plain storno reversed, with no rättelse
--     in its place: released, as a webshop order is (lib/webshop-orders/
--     booking-status.ts isWebshopBookingReleased). One a rättelse corrected,
--     one still posted, or one a booking holds as a draft stays booked.
-- Which verifikat it may be linked to, fail-closed:
--   * the company's own, posted (not a draft, not reversed, not cancelled),
--     with no storno or rättelse standing against it;
--   * booked by hand: a verifikat a person wrote (manual), one booked from
--     the inbox (inbox_item), one imported from the company's earlier books
--     (import), or a rättelse of one of those. Never a storno, a Kortköp
--     verifikat, or the verifikat of an invoice, a salary run, a bank row or
--     any other register: those book something else;
--   * its rättelse chain links no other expense: one purchase booked by hand
--     and corrected is still one purchase (spend_items_one_per_journal_entry
--     below holds the verifikat itself);
--   * after each plain storno that released the expense, in that storno's
--     series and fiscal year and numbered after it. Radera senaste verifikat
--     deletes only the last verifikat of a series, and deleting a storno
--     posts the verifikat it reversed again: with the new verifikat after the
--     storno, the storno is never the last one while the new verifikat books
--     the expense, so the expense is never booked twice (the rule webshop
--     orders follow, #4109). Deleting the new verifikat clears the link
--     (ON DELETE SET NULL); the release is then read again from the Kortköp
--     verifikat, under the same rule.
--
-- 1. One expense per verifikat: the non-unique index of 20261127161000 is
--    replaced by a unique one. A Kortköp booking's draft is its expense's
--    own, so nothing it does meets the new rule. spend_items has no rows in
--    production while the family is dark.
-- 2. spend_items_freeze_booked, restated from 20261127161000 with three
--    rules added: a link names a verifikat of the expense's own company; a
--    set link moves only inside link_spend_item_to_entry, off a verifikat a
--    plain storno released, onto a posted one; and a booked expense that had
--    no receipt may take the ones a later export brings (the company's own
--    documents), which only adds underlag (lib/spend/sync.ts). Everything
--    else it held stays as it was.
-- 3. spend_item_amount_on_entry: whether a verifikat books the expense's
--    amount on one of its lines (a check the person sees, never a refusal on
--    its own).
-- 4. spend_item_link_chain_root: the verifikat a rättelse chain started as.
-- 5. spend_item_link_verdict, the rules above, read-only, for the preview,
--    the write and the candidates. SECURITY INVOKER: a member reads it under
--    their own row level security.
-- 6. spend_item_link_candidates, the verifikat a person is offered: near the
--    expense date, or the one a typed voucher number names.
-- 7. link_spend_item_to_entry, the write: the service role only, behind
--    the application's write doors, under a lock on the expense, on the
--    chain the verifikat belongs to and on every verifikat that books or
--    booked the expense, then the audit row with who acted
--    (service_request_actor).

-- 1. One expense per verifikat ----------------------------------------------

DROP INDEX IF EXISTS public.spend_items_journal_entry;

CREATE UNIQUE INDEX spend_items_one_per_journal_entry
  ON public.spend_items (journal_entry_id)
  WHERE journal_entry_id IS NOT NULL;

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

  IF OLD.journal_entry_id IS NULL THEN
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

-- 3. Whether a verifikat books the expense's amount -------------------------

CREATE OR REPLACE FUNCTION public.spend_item_amount_on_entry(
  p_entry_id uuid,
  p_amount numeric,
  p_currency text
)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
  -- A card purchase's verifikat carries its amount on the line against the
  -- card or the utlägg: in kronor, or in the expense's own currency.
  SELECT EXISTS (
    SELECT 1
      FROM public.journal_entry_lines l
     WHERE l.journal_entry_id = p_entry_id
       AND CASE
             WHEN upper(coalesce(p_currency, 'SEK')) = 'SEK'
               THEN l.debit_amount = abs(p_amount) OR l.credit_amount = abs(p_amount)
             ELSE upper(coalesce(l.currency, 'SEK')) = upper(p_currency)
               AND abs(coalesce(l.amount_in_currency, 0)) = abs(p_amount)
           END
  );
$$;

REVOKE ALL ON FUNCTION public.spend_item_amount_on_entry(uuid, numeric, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.spend_item_amount_on_entry(uuid, numeric, text) TO authenticated, service_role;

-- 4. The verifikat a rättelse chain started as ------------------------------

CREATE OR REPLACE FUNCTION public.spend_item_link_chain_root(
  p_company_id uuid,
  p_entry_id uuid
)
RETURNS TABLE (
  root_id uuid,
  root_source text
)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
  -- Up correction_of_id to the verifikat with none; NULL when the chain is
  -- broken or deeper than 50, which the rules read as not booked by hand.
  WITH RECURSIVE up AS (
    SELECT je.id, je.correction_of_id, je.source_type, 0 AS depth
      FROM public.journal_entries je
     WHERE je.id = p_entry_id AND je.company_id = p_company_id
    UNION ALL
    SELECT p.id, p.correction_of_id, p.source_type, up.depth + 1
      FROM public.journal_entries p
      JOIN up ON p.id = up.correction_of_id
     WHERE up.depth < 50 AND p.company_id = p_company_id
  )
  SELECT up.id, up.source_type
    FROM up
   WHERE up.correction_of_id IS NULL
   ORDER BY up.depth DESC
   LIMIT 1;
$$;

REVOKE ALL ON FUNCTION public.spend_item_link_chain_root(uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.spend_item_link_chain_root(uuid, uuid) TO authenticated, service_role;

-- 5. The rules: may this expense take this verifikat ------------------------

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
  SELECT i.status, i.ack_outcome, i.amount, i.currency, i.journal_entry_id
    INTO v_status, v_ack, v_amount, v_currency, v_pointer
    FROM public.spend_items i
   WHERE i.id = p_item_id AND i.company_id = p_company_id;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'item_not_found'::text, NULL::uuid, NULL::uuid, NULL::uuid, NULL::uuid[], NULL::boolean;
    RETURN;
  END IF;

  -- The expense's side: every verifikat that books or booked it, the one its
  -- link names and its own Kortköp verifikat (a deleted link leaves those).
  v_current := v_pointer;
  FOR v_booking IN
    SELECT je.id, je.status
      FROM public.journal_entries je
     WHERE je.company_id = p_company_id
       AND (je.id = v_pointer OR (je.source_type = 'spend_item' AND je.source_id = p_item_id))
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
  'Whether a card expense may be linked to a verifikat booked by hand (p_entry_id), or may take a link at all (p_entry_id NULL): ok, or why not, with the link it holds now and the verifikat a plain storno released. Read-only; the rules are in migration 20261214113517.';

-- 6. The verifikat a person is offered --------------------------------------

CREATE OR REPLACE FUNCTION public.spend_item_link_candidates(
  p_company_id uuid,
  p_item_id uuid,
  p_days integer DEFAULT 60,
  p_limit integer DEFAULT 50,
  p_voucher_series text DEFAULT NULL,
  p_voucher_number integer DEFAULT NULL
)
RETURNS TABLE (
  journal_entry_id uuid,
  entry_date date,
  voucher_series text,
  voucher_number integer,
  description text,
  source_type text,
  amount_matches boolean
)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
  WITH item AS (
    SELECT i.id, i.expense_date, i.amount, i.currency
      FROM public.spend_items i
     WHERE i.id = p_item_id AND i.company_id = p_company_id
  ),
  near AS (
    -- Cheap filters first: the voucher a person typed (any date; a series
    -- of NULL matches every series), else the days around the expense date,
    -- nearest with its amount first.
    SELECT je.id, je.entry_date, je.voucher_series, je.voucher_number, je.description, je.source_type,
           public.spend_item_amount_on_entry(je.id, item.amount, item.currency) AS amount_matches,
           abs(je.entry_date - item.expense_date) AS distance
      FROM item
      JOIN public.journal_entries je
        ON je.company_id = p_company_id
       AND je.status = 'posted'
       AND je.reverses_id IS NULL
       AND je.source_type IN ('manual', 'inbox_item', 'import', 'correction')
       AND CASE
             WHEN p_voucher_number IS NOT NULL THEN
               je.voucher_number = p_voucher_number
               AND (p_voucher_series IS NULL OR upper(je.voucher_series) = upper(p_voucher_series))
             ELSE
               je.entry_date BETWEEN item.expense_date - least(greatest(p_days, 0), 400)
                                 AND item.expense_date + least(greatest(p_days, 0), 400)
           END
     WHERE NOT EXISTS (SELECT 1 FROM public.spend_items o WHERE o.journal_entry_id = je.id)
     ORDER BY amount_matches DESC, distance, je.voucher_number
     LIMIT 200
  )
  SELECT near.id, near.entry_date, near.voucher_series, near.voucher_number, near.description, near.source_type, near.amount_matches
    FROM near
   CROSS JOIN LATERAL public.spend_item_link_verdict(p_company_id, p_item_id, near.id) v
   WHERE v.verdict = 'ok'
   ORDER BY near.amount_matches DESC, near.distance, near.voucher_number
   LIMIT least(greatest(p_limit, 1), 100);
$$;

REVOKE ALL ON FUNCTION public.spend_item_link_candidates(uuid, uuid, integer, integer, text, integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.spend_item_link_candidates(uuid, uuid, integer, integer, text, integer) TO authenticated, service_role;

COMMENT ON FUNCTION public.spend_item_link_candidates(uuid, uuid, integer, integer, text, integer) IS
  'The verifikat booked by hand a card expense may be linked to: near its date with its amount first, or the one a typed voucher number names; each passes spend_item_link_verdict. Read-only.';

-- 7. The write ---------------------------------------------------------------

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
  v_root uuid;
  v_verdict text;
  v_live uuid;
  v_released uuid;
  v_storno uuid;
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

  SELECT i.id, i.raw_sha256, i.journal_entry_id, i.booked_at, i.booked_by
    INTO v_item_id, v_raw_sha256, v_current, v_booked_at, v_booked_by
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
           OR (je.source_type = 'spend_item' AND je.source_id = p_item_id))
      FOR SHARE;

  SELECT v.verdict, v.current_entry_id, v.released_entry_id, v.storno_entry_id
    INTO v_verdict, v_live, v_released, v_storno
    FROM public.spend_item_link_verdict(p_company_id, p_item_id, p_entry_id) v;
  IF v_verdict IS DISTINCT FROM 'ok' THEN
    RETURN QUERY SELECT coalesce(v_verdict, 'item_not_found'), NULL::uuid, NULL::uuid;
    RETURN;
  END IF;

  BEGIN
    -- The claim a failed booking left on a cancelled draft goes first.
    IF v_current IS NOT NULL AND v_live IS NULL THEN
      UPDATE public.spend_items SET journal_entry_id = NULL WHERE id = p_item_id;
    END IF;
    -- spend_items_freeze_booked lets a released link move for this update only.
    PERFORM set_config('gnubok.spend_item_link', p_item_id::text, true);
    UPDATE public.spend_items
       SET journal_entry_id = p_entry_id,
           booked_at = now(),
           booked_by = p_user_id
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
    jsonb_build_object('journal_entry_id', v_current, 'booked_at', v_booked_at, 'booked_by', v_booked_by),
    jsonb_build_object(
      'journal_entry_id', p_entry_id,
      'booked_by', p_user_id,
      'link_basis', p_link_basis,
      'link_evidence', p_link_evidence,
      'released_entry_id', v_released,
      'storno_entry_id', v_storno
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
  'Links a card expense to the verifikat a person booked by hand, under the rules of spend_item_link_verdict, and writes who and when (booked_by, booked_at, audit_log with the acting credential). Changes no verifikat. Service role only: lib/spend/link-entry.ts.';

NOTIFY pgrst, 'reload schema';
