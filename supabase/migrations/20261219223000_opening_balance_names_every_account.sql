-- An opening balance names every account the year opens on (#5524).
--
-- A verifikat marked as a year's ingående balans is no event in that year,
-- and a year that points at one opens on its lines alone. That is right for
-- the year's whole IB and wrong for an ordinary event on the first day (a
-- payment, an aktieägartillskott, a rättelse): the event is no longer counted,
-- and where the year points at it every account it does not name opens at
-- zero.
--
-- Two doors let that through: gnubok_create_voucher with is_opening_balance,
-- and "Märk som IB" (mark_entry_as_opening_balance). How the reports read a
-- year is not changed. What changes:
--
-- 1. opening_balance_accounts_left_out: the one rule. Which accounts the year
--    opens on, from the years before it, that a verifikat does not name.
--    Both doors refuse when there are any.
-- 2. mark_entry_as_opening_balance asks it, and refuses a year that already
--    has an opening balance, as every other door does.
-- 3. unmark_entry_as_opening_balance takes a mark away: the verifikat is an
--    ordinary one again and the year opens on the balances before it. Only
--    for a mark that came through one of the two doors, where the verifikat
--    leaves accounts out and agrees with the year's opening on none of those
--    it names. An opening balance the form, a SIE import or the year-end
--    carry wrote is corrected instead.
-- 4. enforce_journal_entry_immutability lets source_type go back from
--    opening_balance to manual, inside that function only and nothing else
--    with it. Amounts, accounts, date, number and text of a posted verifikat
--    change no more than before.
--
-- No verifikat and no year is changed by this migration.
--
-- pg-test: covered-by tests/pg/opening-balance-names-every-account.pg.test.ts

-- 1. The rule -----------------------------------------------------------------

CREATE FUNCTION public.opening_balance_accounts_left_out(
  p_company_id   uuid,
  p_period_start date,
  p_accounts     text[]
)
RETURNS TABLE (account_number text, balance numeric)
LANGUAGE sql
STABLE
SET search_path TO ''
AS $$
  SELECT o.account_number, round(o.debit - o.credit, 2)
    FROM public.compute_prior_opening_balances(p_company_id, p_period_start, NULL) o
   WHERE abs(o.debit - o.credit) >= 0.005
     AND NOT (o.account_number = ANY (COALESCE(p_accounts, '{}'::text[])))
$$;

REVOKE ALL ON FUNCTION public.opening_balance_accounts_left_out(uuid, date, text[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.opening_balance_accounts_left_out(uuid, date, text[]) TO authenticated, service_role;

COMMENT ON FUNCTION public.opening_balance_accounts_left_out(uuid, date, text[]) IS
  'The balance-sheet accounts a fiscal year starting on the given day opens on, from the years before it, that are not among the given accounts. An opening balance verifikat that leaves any out is refused (20261219223000). SECURITY INVOKER: compute_prior_opening_balances holds the tenant guard.';

-- The same question for a verifikat already marked: the accounts it leaves
-- out, when its mark can be taken away, and no rows when it cannot. It can
-- only when all of this holds:
--   * The mark came through one of the two doors, and each leaves its trace:
--     the approved proposal or the audit row. The opening balance form, a SIE
--     import and the year-end carry write a whole IB and leave neither. Theirs
--     may well name other accounts than the year before has in the books, where
--     that year holds only part of its bookkeeping.
--   * None of the accounts it names carries the balance the year opens on: a
--     real opening balance, also one that has fallen behind a later change in
--     the year before, agrees on most of them.
--   * No SIE import is unfinished: until it is, the years before are only
--     partly written, and what the year opens on is not known.
-- A closed or locked year is not asked about here: unmark_entry_as_opening_balance
-- refuses it, and the page offers nothing there.
CREATE FUNCTION public.marked_opening_balance_left_out(
  p_company_id uuid,
  p_entry_id   uuid
)
RETURNS TABLE (account_number text, balance numeric)
LANGUAGE sql
STABLE
SET search_path TO ''
AS $$
  WITH marked AS (
    SELECT e.id, fp.period_start
      FROM public.journal_entries e
      JOIN public.fiscal_periods fp ON fp.id = e.fiscal_period_id AND fp.company_id = e.company_id
     WHERE e.id = p_entry_id
       AND e.company_id = p_company_id
       AND e.source_type = 'opening_balance'
       AND e.status = 'posted'
       AND e.entry_date = fp.period_start
       AND e.import_batch_id IS NULL
       AND fp.import_hold IS NULL
       AND NOT EXISTS (SELECT 1 FROM public.sie_imports si
                        WHERE si.company_id = e.company_id
                          AND (si.opening_balance_entry_id = e.id
                               OR si.job_state NOT IN ('completed', 'undone', 'failed')))
       AND (EXISTS (SELECT 1 FROM public.pending_operations p
                     WHERE p.company_id = e.company_id
                       AND p.operation_type = 'create_voucher'
                       AND p.params ->> 'is_opening_balance' = 'true'
                       AND p.result_data ->> 'journal_entry_id' = e.id::text)
            OR EXISTS (SELECT 1 FROM public.audit_log a
                        WHERE a.company_id = e.company_id
                          AND a.table_name = 'journal_entries'
                          AND a.record_id = e.id
                          AND a.description LIKE 'Re-tagged source_type % -> opening_balance %'))
  ),
  named AS (
    SELECT l.account_number, sum(COALESCE(l.debit_amount, 0) - COALESCE(l.credit_amount, 0)) AS net
      FROM marked m
      JOIN public.journal_entry_lines l ON l.journal_entry_id = m.id
     GROUP BY l.account_number
  ),
  opens_on AS (
    SELECT o.account_number, o.balance
      FROM marked m
     CROSS JOIN LATERAL public.opening_balance_accounts_left_out(p_company_id, m.period_start, NULL) o
  )
  SELECT o.account_number, o.balance
    FROM opens_on o
   WHERE NOT EXISTS (SELECT 1 FROM named n WHERE n.account_number = o.account_number)
     AND NOT EXISTS (SELECT 1 FROM named n JOIN opens_on x USING (account_number) WHERE abs(n.net - x.balance) < 0.005)
$$;

REVOKE ALL ON FUNCTION public.marked_opening_balance_left_out(uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.marked_opening_balance_left_out(uuid, uuid) TO authenticated, service_role;

COMMENT ON FUNCTION public.marked_opening_balance_left_out(uuid, uuid) IS
  'The accounts a verifikat marked as opening balance leaves out, when its mark can be taken away (unmark_entry_as_opening_balance); no rows otherwise (20261219223000).';

-- 2. "Märk som IB" ------------------------------------------------------------
-- Body from 20261006121003; new: the two refusals before the tag.

CREATE OR REPLACE FUNCTION public.mark_entry_as_opening_balance(
  p_company_id uuid,
  p_entry_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $function$
DECLARE
  v_caller_role     text;
  v_entry           record;
  v_is_closed       boolean;
  v_locked_at       timestamptz;
  v_period_start    date;
  v_has_bank_line   boolean;
  v_old_source_type text;
  v_left_out        text;
  v_jwt_role        text := coalesce(nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role', '');
BEGIN
  -- Tenant guard: anon/authenticated may only act on their own companies;
  -- service_role / direct access (no JWT role) bypasses BY DESIGN.
  -- NULL-safe membership predicate (20260703180000): the raw
  -- NOT IN (SELECT user_company_ids()) pattern skips the deny branch on
  -- UNKNOWN and is ratchet-blocked by null-safe-tenant-guards.pg.test.
  IF v_jwt_role IN ('anon', 'authenticated')
     AND NOT public.caller_is_company_member(p_company_id) THEN
    RAISE EXCEPTION 'unauthorized: caller is not a member of company %', p_company_id
      USING ERRCODE = '42501';
  END IF;

  -- Owner/admin only (defense in depth alongside RLS; the function is SECURITY
  -- DEFINER so it must enforce tenancy + role itself).
  SELECT cm.role INTO v_caller_role
  FROM company_members cm
  WHERE cm.company_id = p_company_id
    AND cm.user_id = auth.uid();

  IF v_caller_role IS NULL OR v_caller_role NOT IN ('owner', 'admin') THEN
    RAISE EXCEPTION 'Only company owners and admins can re-tag opening balances';
  END IF;

  SELECT * INTO v_entry
  FROM journal_entries
  WHERE id = p_entry_id
    AND company_id = p_company_id
  FOR UPDATE;

  IF v_entry IS NULL THEN
    RAISE EXCEPTION 'Journal entry not found';
  END IF;

  IF v_entry.status <> 'posted' THEN
    RAISE EXCEPTION 'Only posted entries can be re-tagged as opening balance (current status: %)', v_entry.status;
  END IF;

  IF v_entry.source_type NOT IN ('manual', 'import') THEN
    RAISE EXCEPTION 'Only manual/import entries can be re-tagged as opening balance (current source_type: %)', v_entry.source_type;
  END IF;

  -- Must touch a bank/cash account. Re-tagging excludes the WHOLE entry from the
  -- reconciliation period movement, so it must genuinely be a bank-account IB.
  SELECT EXISTS (
    SELECT 1 FROM journal_entry_lines l
    WHERE l.journal_entry_id = p_entry_id
      AND l.account_number IN ('1910','1920','1930','1931','1932','1940','1941','1950')
  ) INTO v_has_bank_line;

  IF NOT v_has_bank_line THEN
    RAISE EXCEPTION 'Entry does not touch a bank/cash account (19xx); refusing to tag as opening balance';
  END IF;

  -- An entry with a linked bank transaction has a bank-feed counterpart and is
  -- therefore not an opening balance (a genuine IB predates the feed). It would
  -- also strand the linked transaction against an excluded entry, creating a
  -- permanent reconciliation difference. Unlink first if the tag is truly right.
  -- The pointer and the junction (1:N slices, bulk-book, residual) alike.
  IF EXISTS (
    SELECT 1 FROM transactions t
    WHERE t.journal_entry_id = p_entry_id
      AND t.company_id = p_company_id
  ) OR EXISTS (
    SELECT 1 FROM transaction_voucher_links l
    WHERE l.journal_entry_id = p_entry_id
      AND l.company_id = p_company_id
  ) THEN
    RAISE EXCEPTION 'Entry has linked bank transactions; unlink them before re-tagging as opening balance';
  END IF;

  -- FOR UPDATE: two marked at the same moment would each find the year without
  -- an opening balance below.
  SELECT is_closed, locked_at, period_start INTO v_is_closed, v_locked_at, v_period_start
  FROM fiscal_periods
  WHERE id = v_entry.fiscal_period_id
  FOR UPDATE;

  -- An opening balance is the position at the start of a fiscal year, so it
  -- is dated on that year's first day. A mid-year verifikat (a rättelse, a
  -- payment) is a movement in the year, never an IB.
  IF v_entry.entry_date IS DISTINCT FROM v_period_start THEN
    RAISE EXCEPTION 'Only an entry dated on the first day of its fiscal period can be re-tagged as opening balance (entry date %, period start %)',
      v_entry.entry_date, v_period_start;
  END IF;

  -- Respect period lock (mirror delete_last_voucher). enforce_period_lock would
  -- block the UPDATE anyway; we refuse first with a clearer message.
  IF v_is_closed THEN
    RAISE EXCEPTION 'Cannot re-tag an entry in a closed fiscal period';
  END IF;
  IF v_locked_at IS NOT NULL THEN
    RAISE EXCEPTION 'Cannot re-tag an entry in a locked fiscal period';
  END IF;

  -- An IB is no movement of its year, so only the year's whole IB may be
  -- tagged: the only one, and naming every account the year opens on.
  IF EXISTS (
    SELECT 1 FROM fiscal_periods fp
    WHERE fp.id = v_entry.fiscal_period_id
      AND (fp.opening_balances_set IS TRUE OR fp.opening_balance_entry_id IS NOT NULL)
  ) OR EXISTS (
    SELECT 1 FROM journal_entries e
    WHERE e.company_id = p_company_id
      AND e.fiscal_period_id = v_entry.fiscal_period_id
      AND e.source_type = 'opening_balance'
      AND e.status = 'posted'
  ) THEN
    RAISE EXCEPTION 'Fiscal period already has an opening balance';
  END IF;

  SELECT string_agg(o.account_number, ', ' ORDER BY o.account_number) INTO v_left_out
  FROM public.opening_balance_accounts_left_out(
    p_company_id, v_period_start,
    ARRAY(SELECT DISTINCT l.account_number FROM journal_entry_lines l WHERE l.journal_entry_id = p_entry_id)
  ) o;
  IF v_left_out IS NOT NULL THEN
    RAISE EXCEPTION 'Opening balance would leave out accounts the year opens on: %', v_left_out;
  END IF;

  v_old_source_type := v_entry.source_type;

  -- Transaction-local bypass consumed by the immutability carve-out
  -- (20260613120000).
  PERFORM set_config('gnubok.allow_source_type_retag', 'true', true);

  UPDATE journal_entries
  SET source_type = 'opening_balance'
  WHERE id = p_entry_id
    AND company_id = p_company_id;

  -- Provenance row (write_audit_log also logs old/new state via the AFTER trigger;
  -- this adds the human-readable reason, matching the delete_last_voucher pattern).
  INSERT INTO audit_log (user_id, company_id, action, table_name, record_id, actor_id, description)
  VALUES (
    v_entry.user_id,
    p_company_id,
    'UPDATE',
    'journal_entries',
    p_entry_id,
    auth.uid(),
    'Re-tagged source_type ' || v_old_source_type || ' -> opening_balance ' ||
    '(mark_entry_as_opening_balance RPC, caller: ' || auth.uid() || ')'
  );

  RETURN jsonb_build_object(
    'retagged', true,
    'entry_id', p_entry_id,
    'previous_source_type', v_old_source_type,
    'voucher_series', v_entry.voucher_series,
    'voucher_number', v_entry.voucher_number
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.mark_entry_as_opening_balance(uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.mark_entry_as_opening_balance(uuid, uuid) TO authenticated;

-- 3. The mark taken away ------------------------------------------------

-- p_support is for a correction support makes for a company, from the
-- database itself: who decided it. It stands in the audit log as support's,
-- never as a member's. A request through the API cannot send it.
CREATE FUNCTION public.unmark_entry_as_opening_balance(
  p_company_id uuid,
  p_entry_id uuid,
  p_support text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $function$
DECLARE
  v_caller_role     text;
  v_entry           record;
  v_period          record;
  v_locked_through  date;
  v_jwt_role        text := coalesce(nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role', '');
BEGIN
  -- Tenant guard and role, as in mark_entry_as_opening_balance.
  IF v_jwt_role IN ('anon', 'authenticated')
     AND NOT public.caller_is_company_member(p_company_id) THEN
    RAISE EXCEPTION 'unauthorized: caller is not a member of company %', p_company_id
      USING ERRCODE = '42501';
  END IF;

  IF p_support IS NOT NULL THEN
    IF v_jwt_role <> '' OR auth.uid() IS NOT NULL OR session_user = 'authenticator' THEN
      RAISE EXCEPTION 'unauthorized: a correction by support is made in the database'
        USING ERRCODE = '42501';
    END IF;
    IF btrim(p_support) = '' THEN
      RAISE EXCEPTION 'Say who decided the correction';
    END IF;
    -- The audit triggers' own rows say support too.
    PERFORM set_config('gnubok.actor_type', 'system', true);
    PERFORM set_config('gnubok.actor_label', left('Support: ' || btrim(p_support), 200), true);
  ELSE
    SELECT cm.role INTO v_caller_role
    FROM company_members cm
    WHERE cm.company_id = p_company_id
      AND cm.user_id = auth.uid();

    IF v_caller_role IS NULL OR v_caller_role NOT IN ('owner', 'admin') THEN
      RAISE EXCEPTION 'Only company owners and admins can re-tag opening balances';
    END IF;
  END IF;

  -- The lock every SIE job takes first: none starts while this one asks below
  -- whether any is unfinished.
  PERFORM pg_advisory_xact_lock(hashtextextended('sie-company:' || p_company_id::text, 0));

  SELECT * INTO v_entry
  FROM journal_entries
  WHERE id = p_entry_id
    AND company_id = p_company_id
  FOR UPDATE;

  IF v_entry IS NULL THEN
    RAISE EXCEPTION 'Journal entry not found';
  END IF;

  IF v_entry.status <> 'posted' OR v_entry.source_type <> 'opening_balance' THEN
    RAISE EXCEPTION 'Only a posted entry tagged as opening balance can be untagged (status %, source_type %)',
      v_entry.status, v_entry.source_type;
  END IF;

  SELECT fp.id, fp.is_closed, fp.locked_at INTO v_period
  FROM fiscal_periods fp
  WHERE fp.id = v_entry.fiscal_period_id
    AND fp.company_id = p_company_id
  FOR UPDATE;

  IF v_period.is_closed THEN
    RAISE EXCEPTION 'Cannot re-tag an entry in a closed fiscal period';
  END IF;
  SELECT cs.bookkeeping_locked_through INTO v_locked_through
  FROM company_settings cs
  WHERE cs.company_id = p_company_id;
  IF v_period.locked_at IS NOT NULL OR v_locked_through >= v_entry.entry_date THEN
    RAISE EXCEPTION 'Cannot re-tag an entry in a locked fiscal period';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM public.marked_opening_balance_left_out(p_company_id, p_entry_id)) THEN
    RAISE EXCEPTION 'Entry is the opening balance of its fiscal period, or a SIE import is unfinished; it cannot be untagged';
  END IF;

  -- The year lets go of the verifikat first. Two statements: the pointer of
  -- a year whose opening balance is set does not change
  -- (enforce_opening_balance_immutability), as when the IB is reversed.
  UPDATE fiscal_periods
  SET opening_balances_set = false
  WHERE id = v_period.id
    AND opening_balance_entry_id = p_entry_id;
  UPDATE fiscal_periods
  SET opening_balance_entry_id = NULL
  WHERE id = v_period.id
    AND opening_balance_entry_id = p_entry_id;

  -- manual, also for the rare one that was import before its mark: an import
  -- names its batch (guard_sie_entry_provenance) and these have none. The
  -- mark's own audit row keeps what it was.
  PERFORM set_config('gnubok.allow_source_type_retag', 'true', true);
  UPDATE journal_entries
  SET source_type = 'manual'
  WHERE id = p_entry_id
    AND company_id = p_company_id;
  PERFORM set_config('gnubok.allow_source_type_retag', 'false', true);

  INSERT INTO audit_log (user_id, company_id, action, table_name, record_id, actor_id, description, actor_type, actor_label)
  VALUES (
    v_entry.user_id,
    p_company_id,
    'UPDATE',
    'journal_entries',
    p_entry_id,
    auth.uid(),
    'Re-tagged source_type opening_balance -> manual (unmark_entry_as_opening_balance RPC, ' ||
    COALESCE('support: ' || btrim(p_support), 'caller: ' || auth.uid()) || ')',
    CASE WHEN p_support IS NULL THEN 'user' ELSE 'system' END,
    CASE WHEN p_support IS NULL THEN NULL ELSE left('Support: ' || btrim(p_support), 200) END
  );

  RETURN jsonb_build_object(
    'untagged', true,
    'entry_id', p_entry_id,
    'source_type', 'manual',
    'voucher_series', v_entry.voucher_series,
    'voucher_number', v_entry.voucher_number
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.unmark_entry_as_opening_balance(uuid, uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.unmark_entry_as_opening_balance(uuid, uuid, text) TO authenticated;

COMMENT ON FUNCTION public.unmark_entry_as_opening_balance(uuid, uuid, text) IS
  'Takes the opening balance mark off a posted verifikat that is not the whole IB of its year (owner/admin, open and unlocked year): the verifikat is an ordinary one again and the year opens on the balances before it. Refused for a real opening balance. p_support: a correction made by support, from the database only (20261219223000).';

-- 4. The immutability trigger lets the tag go back -----------------------------
-- Body from 20261120140000 with one branch added.

CREATE OR REPLACE FUNCTION public.enforce_journal_entry_immutability()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_last_number integer;
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF current_setting('gnubok.allow_delete', true) = 'true' THEN
      RETURN OLD;
    END IF;
    RAISE EXCEPTION 'Cannot delete journal entries (id: %, status: %). Use cancelled status instead.',
      OLD.id, OLD.status;
  END IF;

  IF OLD.status = 'draft' AND NEW.status IN ('draft', 'posted', 'cancelled') THEN
    IF NEW.status = 'posted' AND current_user IN ('anon', 'authenticated') THEN
      SELECT vs.last_number INTO v_last_number
      FROM public.voucher_sequences vs
      WHERE vs.company_id = NEW.company_id
        AND vs.fiscal_period_id = NEW.fiscal_period_id
        AND vs.voucher_series = NEW.voucher_series;
      IF NEW.voucher_number IS NULL OR NEW.voucher_number <= 0
         OR v_last_number IS NULL OR NEW.voucher_number > v_last_number THEN
        RAISE EXCEPTION 'journal_entries: voucher number % was not issued by the sequence; post through commit_journal_entry',
          NEW.voucher_number USING ERRCODE = '42501';
      END IF;
    END IF;
    RETURN NEW;
  END IF;

  IF OLD.status = 'posted' AND NEW.status IN ('reversed', 'cancelled') THEN
    IF NEW.status = 'reversed' THEN
      -- Unchanged from the live definition: the storno path sets
      -- reversed_by_id alongside the status, so this stays an enumerated list.
      IF NEW.description != OLD.description OR NEW.entry_date != OLD.entry_date
         OR NEW.fiscal_period_id != OLD.fiscal_period_id
         OR NEW.voucher_number != OLD.voucher_number
         OR NEW.commit_method IS DISTINCT FROM OLD.commit_method
         OR NEW.rubric_version IS DISTINCT FROM OLD.rubric_version
         OR NEW.source_voucher_series IS DISTINCT FROM OLD.source_voucher_series
         OR NEW.source_voucher_number IS DISTINCT FROM OLD.source_voucher_number THEN
        RAISE EXCEPTION 'Cannot modify fields of a posted entry during reversal (id: %)', OLD.id;
      END IF;
    ELSE
      -- cancelled: nothing but the status may move.
      IF (to_jsonb(NEW) - 'status' - 'updated_at') != (to_jsonb(OLD) - 'status' - 'updated_at') THEN
        RAISE EXCEPTION 'Cannot modify fields of a posted entry during cancellation (id: %)', OLD.id;
      END IF;
    END IF;
    RETURN NEW;
  END IF;

  -- Narrow un-reversal path: when delete_last_voucher removes a storno entry,
  -- it flips the original from 'reversed' back to 'posted'. No other fields
  -- may change, and the bypass flag must be set.
  IF OLD.status = 'reversed' AND NEW.status = 'posted'
     AND current_setting('gnubok.allow_delete', true) = 'true' THEN
    IF NEW.description != OLD.description OR NEW.entry_date != OLD.entry_date
       OR NEW.fiscal_period_id != OLD.fiscal_period_id
       OR NEW.voucher_number != OLD.voucher_number THEN
      RAISE EXCEPTION 'Cannot modify fields during un-reversal (id: %)', OLD.id;
    END IF;
    RETURN NEW;
  END IF;

  -- Notes-only annotation on a committed entry (posted/reversed/cancelled).
  IF OLD.status = NEW.status
     AND OLD.status IN ('posted', 'reversed', 'cancelled')
     AND (to_jsonb(NEW) - 'notes' - 'updated_at')
       = (to_jsonb(OLD) - 'notes' - 'updated_at') THEN
    RETURN NEW;
  END IF;

  -- Source-type re-tag of a mis-typed opening balance (mark_entry_as_opening_balance).
  IF OLD.status = NEW.status
     AND OLD.status = 'posted'
     AND current_setting('gnubok.allow_source_type_retag', true) = 'true'
     AND OLD.source_type IN ('manual', 'import')
     AND NEW.source_type = 'opening_balance'
     AND (to_jsonb(NEW) - 'source_type' - 'updated_at')
       = (to_jsonb(OLD) - 'source_type' - 'updated_at') THEN
    RETURN NEW;
  END IF;

  -- And back again: the mark was wrong (unmark_entry_as_opening_balance).
  IF OLD.status = NEW.status
     AND OLD.status = 'posted'
     AND current_setting('gnubok.allow_source_type_retag', true) = 'true'
     AND OLD.source_type = 'opening_balance'
     AND NEW.source_type = 'manual'
     AND (to_jsonb(NEW) - 'source_type' - 'updated_at')
       = (to_jsonb(OLD) - 'source_type' - 'updated_at') THEN
    RETURN NEW;
  END IF;

  -- Metadata rättelse of a posted verifikation (correct_entry_metadata).
  IF OLD.status = NEW.status
     AND OLD.status = 'posted'
     AND current_setting('gnubok.allow_metadata_rattelse', true) = 'true'
     AND (to_jsonb(NEW) - 'description' - 'entry_date' - 'updated_at')
       = (to_jsonb(OLD) - 'description' - 'entry_date' - 'updated_at') THEN
    RETURN NEW;
  END IF;

  -- Renumbering by support_remove_undone_sie_import (crm#1954): a posted
  -- verifikat of the one replacement import it names gets its old-system
  -- number. Only voucher_number (and updated_at) may change, and only while
  -- that function runs as its owner.
  IF OLD.status = 'posted' AND NEW.status = 'posted'
     AND coalesce(current_setting('gnubok.support_sie_renumber', true), '') <> '' THEN
    IF current_setting('gnubok.support_sie_renumber', true) = OLD.import_batch_id::text
       AND current_user = (SELECT pg_get_userbyid(p.proowner) FROM pg_proc p
         WHERE p.oid = to_regprocedure('public.support_remove_undone_sie_import(uuid,uuid,text,text,boolean)'))
       AND (to_jsonb(NEW) - 'voucher_number' - 'updated_at')
         = (to_jsonb(OLD) - 'voucher_number' - 'updated_at') THEN
      RETURN NEW;
    END IF;
  END IF;

  RAISE EXCEPTION 'Cannot modify a % journal entry (id: %). Committed entries are immutable per Bokforingslagen.',
    OLD.status, OLD.id;
END;
$$;

NOTIFY pgrst, 'reload schema';
