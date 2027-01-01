-- A verifikat booked net takes the bank rows that make up its net, together.
--
-- A day's takings are often booked with one line on the bank account: a
-- deposit of 4 000 and two refunds of 250 the same day as 3 500 in debet. The
-- bank has three rows. 20261006121001 asks of every bank_line slice that its
-- verifikat books something in the slice's direction, so the deposit linked and
-- the refunds were refused (BANK_ANCHOR_SETTLEMENT_CHANGED), although the three
-- rows together are exactly what the verifikat books.
--
-- The direction rule is restated for the set of slices, as 20261006121004 did
-- for the slices of one bank row:
--
--   when a bank_line slice goes in a direction its verifikat books nothing in
--   on the row's bank account, the verifikat is posted and the bank rows that
--   hold it on that account sum to its net there (half an ore).
--
-- A lone refund on a verifikat that only debits the account is still refused:
-- it does not sum to the net. Slices in a direction the verifikat books are
-- untouched, whatever they sum to, as before.
--
-- Four parts:
--   1. guard_cash_transaction_anchor asks of a slice whose bank row has a cash
--      account only that the verifikat has a line on its ledger. The direction
--      is judged by part 2. A bank row without a cash account names no account
--      to sum on, so its slice keeps the immediate direction check, as do the
--      pointer and the payment rows.
--   2. check_bank_net_group judges the direction at COMMIT (a deferred
--      constraint trigger), on the final state of every verifikat whose links
--      a write touched: the group is inserted, moved to a correction and
--      unlinked in one statement each. It does not see a pointer that is set
--      on the verifikat afterwards; the app's own reading refuses that one.
--   3. validate_journal_bank_anchors, asked when a verifikat is posted, judges
--      its slices the same way: part 1 for each, the sum for all. A draft is
--      posted with the lines it has by then, and deleting a correction and then
--      its storno posts the original again with the rows it had.
--   4. link_bank_net_group and unlink_bank_net_group write the links and the
--      rows' marks (reconciliation_method, is_business) in one transaction. A
--      link without its marks reads as a booking made from the row, which can
--      never be unlinked, so the two may not come apart.
--
-- A group is bank_line slices alone, on one cash account and in its currency.
-- Another row that holds the verifikat there, by its pointer, by an invoice or
-- supplier invoice payment row or without a cash account, refuses the group
-- even when the sum is right: it could let go of the verifikat later, and
-- nothing would judge what is left. The app's reading is
-- src/lib/transactions/voucher-bank-leg.ts: change one, change the other.
--
-- A write is judged on the cash account of its own bank row.
--
-- Not judged, as in 20261006121004: a slice that is deleted or moved away from
-- a verifikat that is no longer posted (storno, delete_last_voucher, an SIE
-- undo). One that is moved to such a verifikat is judged as on a posted one:
-- delete_last_voucher gives the rows of a deleted correction back to the
-- original before its storno is deleted too. Nor a verifikat with no line at
-- all on the bank row's present ledger, or a slice that is let go of when it and
-- all that is left go against the verifikat: the ledger of the cash account was
-- changed after the links, and they were never a group. Part 1 refuses to write
-- such a link, and one that is there already can still be removed.
--
-- The raise is the one the direction check has always given, PT409
-- BANK_ANCHOR_SETTLEMENT_CHANGED, so every caller reports it as before.
--
-- pg-test: tests/pg/bank-net-group.pg.test.ts, and the two functions through
-- the app in tests/tool-pg/bank-rows-on-their-net.tool.test.ts

-- The body of 20261006121001 with the one branch marked "net group".
CREATE OR REPLACE FUNCTION public.guard_cash_transaction_anchor()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = ''
AS $function$
DECLARE v_transaction public.transactions%ROWTYPE; v_ledger text; v_bank_line boolean := true; v_amount numeric;
BEGIN
  IF NEW.transaction_id IS NULL THEN RETURN NEW; END IF;
  IF TG_OP = 'UPDATE' AND NEW.company_id IS NOT DISTINCT FROM OLD.company_id
    AND NEW.transaction_id IS NOT DISTINCT FROM OLD.transaction_id
    AND NEW.journal_entry_id IS NOT DISTINCT FROM OLD.journal_entry_id
    AND (TG_TABLE_NAME <> 'transaction_voucher_links' OR (
      to_jsonb(NEW)->'role' IS NOT DISTINCT FROM to_jsonb(OLD)->'role'
      AND sign((to_jsonb(NEW)->>'allocated_amount')::numeric)
        IS NOT DISTINCT FROM sign((to_jsonb(OLD)->>'allocated_amount')::numeric)))
  THEN RETURN NEW; END IF;
  PERFORM public.observe_cash_account_company(NEW.company_id);
  PERFORM 1 FROM public.cash_accounts WHERE company_id = NEW.company_id ORDER BY id FOR SHARE NOWAIT;
  SELECT * INTO v_transaction FROM public.transactions
    WHERE company_id = NEW.company_id AND id = NEW.transaction_id FOR UPDATE NOWAIT;
  IF NOT FOUND THEN RAISE EXCEPTION 'BANK_ANCHOR_TRANSACTION_NOT_FOUND' USING ERRCODE = '23503'; END IF;
  v_ledger := public.bank_anchor_settlement_account(NEW.company_id, v_transaction.cash_account_id, v_transaction.currency);
  v_amount := v_transaction.amount;
  IF TG_TABLE_NAME = 'transaction_voucher_links' THEN
    v_bank_line := NEW.role = 'bank_line';
    -- The slice this verifikat settles, in its own direction: a 1:N split
    -- may net verifikat booked in both directions into one bank row.
    v_amount := NEW.allocated_amount;
    -- net group: 0 asks for any line on the ledger. The direction is judged
    -- at COMMIT, with the verifikat's other rows (check_bank_net_group).
    IF v_bank_line AND v_transaction.cash_account_id IS NOT NULL THEN v_amount := 0; END IF;
  END IF;
  PERFORM public.assert_bank_anchor_journal(NEW.company_id, v_transaction.id, NEW.journal_entry_id,
    v_ledger, v_amount, v_bank_line);
  RETURN NEW;
EXCEPTION WHEN lock_not_available THEN
  RAISE EXCEPTION 'CASH_ACCOUNT_OPERATION_BUSY' USING ERRCODE = 'PT409';
END;
$function$;

-- CREATE OR REPLACE keeps the ACL; re-asserted so this file stands alone.
REVOKE ALL ON FUNCTION public.guard_cash_transaction_anchor() FROM PUBLIC, anon, authenticated;

-- The body of 20261006121001 with the two places marked "net group".
CREATE OR REPLACE FUNCTION public.validate_journal_bank_anchors(p_company_id uuid, p_entry_id uuid)
RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path = ''
AS $function$
DECLARE v_transaction public.transactions%ROWTYPE; v_ledger text; v_slice numeric;
BEGIN
  PERFORM public.observe_cash_account_company(p_company_id);
  PERFORM 1 FROM public.cash_accounts WHERE company_id = p_company_id ORDER BY id FOR SHARE NOWAIT;
  FOR v_transaction IN
    SELECT t.* FROM public.transactions t WHERE t.company_id = p_company_id AND (
      t.journal_entry_id = p_entry_id
      OR t.id IN (SELECT transaction_id FROM public.transaction_voucher_links
          WHERE company_id = p_company_id AND journal_entry_id = p_entry_id AND role = 'bank_line'
        UNION SELECT transaction_id FROM public.invoice_payments
          WHERE company_id = p_company_id AND journal_entry_id = p_entry_id
        UNION SELECT transaction_id FROM public.supplier_invoice_payments
          WHERE company_id = p_company_id AND journal_entry_id = p_entry_id)
    ) ORDER BY t.id FOR UPDATE OF t NOWAIT
  LOOP
    v_ledger := public.bank_anchor_settlement_account(p_company_id, v_transaction.cash_account_id, v_transaction.currency);
    IF v_transaction.journal_entry_id = p_entry_id
       OR EXISTS (SELECT 1 FROM public.invoice_payments
         WHERE company_id = p_company_id AND journal_entry_id = p_entry_id AND transaction_id = v_transaction.id)
       OR EXISTS (SELECT 1 FROM public.supplier_invoice_payments
         WHERE company_id = p_company_id AND journal_entry_id = p_entry_id AND transaction_id = v_transaction.id)
    THEN
      PERFORM public.assert_bank_anchor_journal(p_company_id, v_transaction.id, p_entry_id, v_ledger, v_transaction.amount, true);
    END IF;
    FOR v_slice IN
      SELECT allocated_amount FROM public.transaction_voucher_links
        WHERE company_id = p_company_id AND journal_entry_id = p_entry_id
          AND transaction_id = v_transaction.id AND role = 'bank_line'
    LOOP
      -- net group: as in guard_cash_transaction_anchor.
      IF v_transaction.cash_account_id IS NOT NULL THEN v_slice := 0; END IF;
      PERFORM public.assert_bank_anchor_journal(p_company_id, v_transaction.id, p_entry_id, v_ledger, v_slice, true);
    END LOOP;
  END LOOP;
  -- net group: the direction, on the verifikat's rows together.
  PERFORM public.assert_bank_net_group(p_entry_id, NULL, NULL);
EXCEPTION WHEN lock_not_available THEN
  RAISE EXCEPTION 'CASH_ACCOUNT_OPERATION_BUSY' USING ERRCODE = 'PT409';
END;
$function$;

REVOKE ALL ON FUNCTION public.validate_journal_bank_anchors(uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.validate_journal_bank_anchors(uuid, uuid) TO authenticated, service_role;

-- The sum: raises when a slice goes against everything the verifikat books on
-- the row's bank account and the slices there are not exactly its net.
-- p_cash_account_id: the bank account to judge, NULL for all of them.
-- p_let_go: the amount of a slice that was taken away from this verifikat, NULL
-- when none was. That is nothing to judge once the verifikat no longer counts.
CREATE FUNCTION public.assert_bank_net_group(p_entry_id uuid, p_cash_account_id uuid, p_let_go numeric)
RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path = ''
AS $function$
DECLARE v_status text; v_group record; v_held numeric; v_slices_only boolean;
BEGIN
  -- The bank accounts with such a slice. None, for nearly every link: one read.
  FOR v_group IN
    SELECT s.cash_account_id, c.currency, b.net
      FROM (
        SELECT t.cash_account_id,
               bool_or(l.allocated_amount > 0) AS money_in,
               bool_or(l.allocated_amount < 0) AS money_out
          FROM public.transaction_voucher_links l
          JOIN public.transactions t ON t.id = l.transaction_id
         WHERE l.journal_entry_id = p_entry_id
           AND l.role = 'bank_line'
           AND t.cash_account_id IS NOT NULL
           AND (p_cash_account_id IS NULL OR t.cash_account_id = p_cash_account_id)
         GROUP BY t.cash_account_id
      ) s
      JOIN LATERAL (
        SELECT ca.ledger_account, COALESCE(ca.currency, 'SEK') AS currency
          FROM public.cash_accounts ca WHERE ca.id = s.cash_account_id
      ) c ON true
      JOIN LATERAL (
        -- COALESCE: an empty side of a line is 0, as in the direction check.
        SELECT COALESCE(bool_or(jl.debit_amount > 0), false) AS debits,
               COALESCE(bool_or(jl.credit_amount > 0), false) AS credits,
               -- The ledger columns are SEK. Another currency is the
               -- line's amount_in_currency, the side gives the sign; NULL
               -- when a line has none (ledgerLineAmountIn in the app).
               CASE
                 WHEN c.currency = 'SEK' THEN sum(COALESCE(jl.debit_amount, 0) - COALESCE(jl.credit_amount, 0))
                 WHEN bool_or(jl.currency IS DISTINCT FROM c.currency OR jl.amount_in_currency IS NULL) THEN NULL
                 ELSE sum(CASE WHEN jl.debit_amount > 0 THEN abs(jl.amount_in_currency)
                               WHEN jl.credit_amount > 0 THEN -abs(jl.amount_in_currency)
                               ELSE 0 END)
               END AS net
          FROM public.journal_entry_lines jl
         WHERE jl.journal_entry_id = p_entry_id
           AND jl.account_number = c.ledger_account
      ) b ON true
     WHERE (b.debits OR b.credits)
       AND ((s.money_in AND NOT b.debits) OR (s.money_out AND NOT b.credits))
       -- Let go of: judged when that slice or one that is left goes the
       -- verifikat's way. Slices that all go against it were never a group.
       AND (p_let_go IS NULL
            OR (b.debits AND (s.money_in OR p_let_go > 0))
            OR (b.credits AND (s.money_out OR p_let_go < 0)))
  LOOP
    IF v_status IS NULL THEN
      -- Every anchor write holds the verifikat FOR SHARE until it commits
      -- (assert_bank_anchor_journal), so this lock is refused while another
      -- one is on its way and the sum below reads every row that is linked.
      SELECT j.status INTO v_status FROM public.journal_entries j
       WHERE j.id = p_entry_id FOR NO KEY UPDATE NOWAIT;
      -- The verifikat was deleted (its links cascade with it).
      IF NOT FOUND THEN RETURN; END IF;
      IF p_let_go IS NOT NULL AND v_status <> 'posted' THEN RETURN; END IF;
    END IF;

    SELECT sum(h.slice),
           bool_and(h.slice IS NOT NULL AND t.cash_account_id IS NOT NULL
                    AND COALESCE(t.currency, 'SEK') = v_group.currency)
      INTO v_held, v_slices_only
      FROM (
        SELECT l.transaction_id, l.allocated_amount AS slice FROM public.transaction_voucher_links l
         WHERE l.journal_entry_id = p_entry_id AND l.role = 'bank_line'
        UNION ALL
        SELECT p.id, NULL::numeric FROM public.transactions p WHERE p.journal_entry_id = p_entry_id
        UNION ALL
        SELECT ip.transaction_id, NULL::numeric FROM public.invoice_payments ip WHERE ip.journal_entry_id = p_entry_id
        UNION ALL
        SELECT sp.transaction_id, NULL::numeric FROM public.supplier_invoice_payments sp WHERE sp.journal_entry_id = p_entry_id
      ) h
      JOIN public.transactions t ON t.id = h.transaction_id
     WHERE t.cash_account_id = v_group.cash_account_id
        OR (t.cash_account_id IS NULL AND COALESCE(t.currency, 'SEK') = v_group.currency);

    IF NOT v_slices_only OR v_group.net IS NULL OR abs(v_held - v_group.net) >= 0.005 THEN
      RAISE EXCEPTION 'BANK_ANCHOR_SETTLEMENT_CHANGED' USING ERRCODE = 'PT409';
    END IF;
  END LOOP;
END;
$function$;

-- Asked by validate_journal_bank_anchors as whoever posts the verifikat. It
-- reads what the caller may read, and writes nothing.
REVOKE ALL ON FUNCTION public.assert_bank_net_group(uuid, uuid, numeric) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.assert_bank_net_group(uuid, uuid, numeric) TO authenticated, service_role;

-- Runs as the owner: it has to see every row that holds the verifikat.
CREATE FUNCTION public.check_bank_net_group()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $function$
BEGIN
  IF TG_OP <> 'DELETE' AND NEW.role = 'bank_line' THEN
    PERFORM public.assert_bank_net_group(NEW.journal_entry_id,
      (SELECT t.cash_account_id FROM public.transactions t WHERE t.id = NEW.transaction_id), NULL);
  END IF;
  -- Let go of: deleted, or no longer this row's slice on this verifikat.
  IF TG_OP <> 'INSERT' AND OLD.role = 'bank_line' AND (TG_OP = 'DELETE'
     OR (OLD.journal_entry_id, OLD.transaction_id, OLD.role)
        IS DISTINCT FROM (NEW.journal_entry_id, NEW.transaction_id, NEW.role)) THEN
    PERFORM public.assert_bank_net_group(OLD.journal_entry_id,
      (SELECT t.cash_account_id FROM public.transactions t WHERE t.id = OLD.transaction_id), OLD.allocated_amount);
  END IF;
  RETURN NULL;
EXCEPTION WHEN lock_not_available THEN
  RAISE EXCEPTION 'CASH_ACCOUNT_OPERATION_BUSY' USING ERRCODE = 'PT409';
END;
$function$;

REVOKE ALL ON FUNCTION public.check_bank_net_group() FROM PUBLIC, anon, authenticated;

-- Every bank link is written to this table: wait at most 5 s for its lock.
SELECT set_config('lock_timeout', '5s', true);

CREATE CONSTRAINT TRIGGER bank_net_group_guard
  AFTER INSERT OR UPDATE OF transaction_id, journal_entry_id, allocated_amount, role OR DELETE
  ON public.transaction_voucher_links
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION public.check_bank_net_group();

-- Link the rows to the verifikat, each at its whole amount, and mark them as
-- linked by hand. The sum is judged at COMMIT (bank_net_group_guard). Runs as
-- the caller: the policies and triggers of both tables apply as to any write.
CREATE FUNCTION public.link_bank_net_group(
  p_company_id uuid,
  p_user_id uuid,
  p_transaction_ids uuid[],
  p_journal_entry_id uuid,
  p_link_basis text,
  p_link_evidence jsonb
) RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path = ''
AS $function$
DECLARE v_rows integer; v_free integer;
BEGIN
  -- Held until COMMIT: of two groups with a row in common, the second waits
  -- here and then finds the row taken. A row the caller may not update is not
  -- in it.
  PERFORM 1 FROM public.transactions
    WHERE company_id = p_company_id AND id = ANY (p_transaction_ids) ORDER BY id FOR UPDATE;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows <> cardinality(p_transaction_ids) THEN
    RAISE EXCEPTION 'BANK_ROW_NOT_WRITABLE' USING ERRCODE = '42501';
  END IF;
  SELECT count(*) INTO v_free FROM public.transactions t
   WHERE t.company_id = p_company_id AND t.id = ANY (p_transaction_ids)
     AND NOT t.is_ignored
     AND NOT EXISTS (SELECT 1 FROM public.transaction_voucher_links l WHERE l.transaction_id = t.id)
     AND NOT EXISTS (SELECT 1 FROM public.bank_row_anchors a
                      WHERE a.company_id = p_company_id AND a.transaction_id = t.id);
  IF v_free <> cardinality(p_transaction_ids) THEN
    RAISE EXCEPTION 'BANK_ROW_ALREADY_LINKED' USING ERRCODE = '23505';
  END IF;

  -- A pointer left here is on a verifikat that no longer counts.
  UPDATE public.transactions
     SET journal_entry_id = NULL, reconciliation_method = 'manual', is_business = true,
         potential_journal_entry_id = NULL, potential_match_method = NULL, potential_match_confidence = NULL
   WHERE company_id = p_company_id AND id = ANY (p_transaction_ids);
  INSERT INTO public.transaction_voucher_links
    (user_id, company_id, transaction_id, journal_entry_id, allocated_amount, role, link_basis, link_evidence)
  SELECT p_user_id, p_company_id, t.id, p_journal_entry_id, t.amount, 'bank_line', p_link_basis, p_link_evidence
    FROM public.transactions t
   WHERE t.company_id = p_company_id AND t.id = ANY (p_transaction_ids);
END;
$function$;

-- Let go of the rows of a group and clear their marks. Returns how many links
-- went: 0 when another request let go of them first.
CREATE FUNCTION public.unlink_bank_net_group(
  p_company_id uuid,
  p_transaction_ids uuid[],
  p_journal_entry_id uuid
) RETURNS integer LANGUAGE plpgsql SECURITY INVOKER SET search_path = ''
AS $function$
DECLARE v_rows integer; v_removed integer;
BEGIN
  PERFORM 1 FROM public.transactions
    WHERE company_id = p_company_id AND id = ANY (p_transaction_ids) ORDER BY id FOR UPDATE;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows <> cardinality(p_transaction_ids) THEN
    RAISE EXCEPTION 'BANK_ROW_NOT_WRITABLE' USING ERRCODE = '42501';
  END IF;

  DELETE FROM public.transaction_voucher_links
   WHERE company_id = p_company_id AND journal_entry_id = p_journal_entry_id
     AND transaction_id = ANY (p_transaction_ids);
  GET DIAGNOSTICS v_removed = ROW_COUNT;
  IF v_removed > 0 THEN
    -- A row that something else holds keeps its marks.
    UPDATE public.transactions t SET reconciliation_method = NULL, is_business = NULL
     WHERE t.company_id = p_company_id AND t.id = ANY (p_transaction_ids) AND t.journal_entry_id IS NULL
       AND NOT EXISTS (SELECT 1 FROM public.transaction_voucher_links l WHERE l.transaction_id = t.id);
  END IF;
  RETURN v_removed;
END;
$function$;

REVOKE ALL ON FUNCTION public.link_bank_net_group(uuid, uuid, uuid[], uuid, text, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.link_bank_net_group(uuid, uuid, uuid[], uuid, text, jsonb) TO authenticated, service_role;
REVOKE ALL ON FUNCTION public.unlink_bank_net_group(uuid, uuid[], uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.unlink_bank_net_group(uuid, uuid[], uuid) TO authenticated, service_role;

NOTIFY pgrst, 'reload schema';
