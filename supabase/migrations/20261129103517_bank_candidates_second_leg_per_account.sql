-- The second leg of a transfer is a bank match candidate on its own account.
--
-- What happened. A verifikat with lines on two accounts that both carry bank
-- rows (1930 to a savings account, a bank account to a card or payout
-- account) got one of its rows linked, never both. get_unlinked_gl_lines,
-- the bank matcher's candidate list (runReconciliation,
-- lib/reconciliation/bank-reconciliation.ts), dropped a verifikat once any
-- bank row of the company pointed at it or was linked to it, on whichever
-- account. The unattended sweep runs one cash account after the other, so
-- the first account's run took the verifikat and the second account's run
-- found nothing: that account's row stayed under Att bokföra beside the
-- verifikat that books it.
--
-- What changes. The list asks the question get_account_gl_lines_for_matching
-- has asked since 20260723160000 (#1026) and 20260828220000: does a bank row
-- of THIS account settle the verifikat? A row on another cash account settles
-- that account's line, never this one; a row with no cash account keeps
-- 20260828220000's rule. bank_account_unlinked_entries and
-- bank_account_unlinked_lines are now bank_account_candidate_entries and
-- bank_account_candidate_lines with p_include_matched false, less one shape:
-- a verifikat that a row of an account it has no line on holds (a link the
-- bank-anchor guard refuses today: older history, or a cash account moved to
-- another ledger after its rows were linked). Which of its lines such a row
-- books cannot be told, so it stays off this list, as before. For a company
-- with one cash account the answer is the same as before, line for line.
--
-- A new column, linked_elsewhere: bank rows hold the verifikat and none of
-- them is on this account, each on another account the verifikat has a line
-- on. That is the second leg. runReconciliation links such a line only when
-- nothing rivals it (no other open row fits it as well, no other verifikat
-- fits the row as well), which answers 20260723160000's note that surfacing
-- the second leg "could auto-link ambiguous amounts", and the Bokför guard
-- (detectLedgerDuplicateVoucher) names it on its row. The column changes the
-- return type, so the two functions that return it are dropped and created
-- again, with their grants.
--
-- get_bank_reconciliation_items narrows its ledger side the same way: its
-- inline narrowing named every verifikat a bank row points at, which would
-- hide the second leg from the listing the status counts. Its body is
-- verbatim from 20261101180100 otherwise.
--
-- pg-test: tests/pg/bank-second-leg-link.pg.test.ts

-- 1. The narrowing ----------------------------------------------------------

-- The verifikat of a window that can be on get_unlinked_gl_lines' list:
-- bank_account_candidate_entries' answer without the matched ones (posted or
-- reversed with a line on the account, not settled on it by a bank row's
-- pointer). A superset: the lines function decides.
CREATE OR REPLACE FUNCTION public.bank_account_unlinked_entries(
  p_company_id     uuid,
  p_account_number text,
  p_date_from      date,
  p_date_to        date
)
RETURNS uuid[]
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  -- The tenant guard is the candidate narrowing's own.
  SELECT public.bank_account_candidate_entries(p_company_id, p_account_number, p_date_from, p_date_to, false);
$$;

-- 2. The predicate -----------------------------------------------------------

DROP FUNCTION public.get_unlinked_gl_lines(uuid, text, date, date);
DROP FUNCTION public.bank_account_unlinked_lines(uuid, text, date, date, uuid[]);

-- bank_account_candidate_lines' lines with p_include_matched false, judged in
-- full (window, status, links, tenant guard), so an id list can only narrow
-- the answer, never widen it, less a verifikat a row of an account it has no
-- line on holds (see the top). The holders are the rows whose pointer names
-- the verifikat and the rows a voucher link ties to it. linked_elsewhere:
-- some row holds it and none of the rows on this account does
-- (linked_transaction_count 0).
CREATE FUNCTION public.bank_account_unlinked_lines(
  p_company_id     uuid,
  p_account_number text,
  p_date_from      date,
  p_date_to        date,
  p_entry_ids      uuid[]
)
RETURNS TABLE (
  line_id            UUID,
  journal_entry_id   UUID,
  debit_amount       NUMERIC,
  credit_amount      NUMERIC,
  line_description   TEXT,
  entry_date         DATE,
  voucher_number     INT,
  voucher_series     TEXT,
  entry_description  TEXT,
  source_type        TEXT,
  remaining_amount   NUMERIC,
  linked_elsewhere   BOOLEAN
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT
    g.line_id,
    g.journal_entry_id,
    g.debit_amount,
    g.credit_amount,
    g.line_description,
    g.entry_date,
    g.voucher_number,
    g.voucher_series,
    g.entry_description,
    g.source_type,
    g.remaining_amount,
    h.held AND g.linked_transaction_count = 0 AS linked_elsewhere
  FROM public.bank_account_candidate_lines(
    p_company_id, p_account_number, p_date_from, p_date_to, false, p_entry_ids
  ) g
  CROSS JOIN LATERAL (
    SELECT
      count(*) > 0 AS held,
      coalesce(bool_or(
        ca.ledger_account IS NOT NULL
        AND NOT EXISTS (
          SELECT 1
          FROM public.journal_entry_lines jl
          WHERE jl.journal_entry_id = g.journal_entry_id
            AND jl.account_number = ca.ledger_account
        )
      ), false) AS stray
    FROM (
      SELECT t.cash_account_id
      FROM public.transactions t
      WHERE t.journal_entry_id = g.journal_entry_id
        AND t.company_id = p_company_id
      UNION ALL
      SELECT t.cash_account_id
      FROM public.transaction_voucher_links l
      JOIN public.transactions t ON t.id = l.transaction_id
      WHERE l.journal_entry_id = g.journal_entry_id
        AND l.company_id = p_company_id
    ) holder
    LEFT JOIN public.cash_accounts ca ON ca.id = holder.cash_account_id
  ) h
  WHERE NOT h.stray
  ORDER BY g.entry_date, g.voucher_number;
$$;

CREATE FUNCTION public.get_unlinked_gl_lines(
  p_company_id      UUID,
  p_account_number  TEXT DEFAULT '1930',
  p_date_from       DATE DEFAULT NULL,
  p_date_to         DATE DEFAULT NULL
)
RETURNS TABLE (
  line_id            UUID,
  journal_entry_id   UUID,
  debit_amount       NUMERIC,
  credit_amount      NUMERIC,
  line_description   TEXT,
  entry_date         DATE,
  voucher_number     INT,
  voucher_series     TEXT,
  entry_description  TEXT,
  source_type        TEXT,
  remaining_amount   NUMERIC,
  linked_elsewhere   BOOLEAN
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  RETURN QUERY
  SELECT g.*
  FROM public.bank_account_unlinked_lines(
    p_company_id, p_account_number, p_date_from, p_date_to,
    public.bank_account_unlinked_entries(p_company_id, p_account_number, p_date_from, p_date_to)
  ) g;
END;
$$;

-- 3. The listing's ledger side -----------------------------------------------

CREATE OR REPLACE FUNCTION public.get_bank_reconciliation_items(p_company_id uuid, p_account_number text, p_currency text, p_cash_account_id uuid, p_include_unassigned boolean, p_date_from date, p_date_to date, p_with_rows boolean, p_with_ledger boolean, p_matched_offset integer, p_matched_limit integer, p_matched_after_open boolean DEFAULT false)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE
 SET search_path TO ''
AS $function$
DECLARE
  v_from date := p_date_from;
  v_lo date := coalesce(p_date_from, '-infinity'::date);
  v_hi date := coalesce(p_date_to, 'infinity'::date);
  v_indexed boolean := public.ledger_account_days_ready(p_company_id);
  v_ib_floor date;
  v_rows jsonb;
  v_history_start date;
  v_unlinked uuid[];
  v_lines jsonb;
  v_year_starts jsonb;
BEGIN
  -- The window get_bank_reconciliation_facts counts: an opening balance inside
  -- it restates everything before it, on the bank side and the ledger side.
  SELECT f.floor_date INTO v_ib_floor
  FROM public.account_ib_floor(p_company_id, p_account_number, p_date_to) f;
  IF v_ib_floor >= v_lo THEN
    v_from := v_ib_floor;
    v_lo := v_ib_floor;
  END IF;

  IF p_with_rows OR p_with_ledger THEN
    WITH company_tx AS MATERIALIZED (
      SELECT t.id, t.date, t.amount, t.journal_entry_id, t.potential_journal_entry_id, t.is_ignored,
             t.currency, t.cash_account_id
      FROM public.transactions t
      WHERE t.company_id = p_company_id
    ),
    tx AS MATERIALIZED (
      SELECT t.id, t.date, t.journal_entry_id, t.is_ignored
      FROM company_tx t
      WHERE t.currency = p_currency
        AND (
          p_cash_account_id IS NULL
          OR t.cash_account_id = p_cash_account_id
          OR (p_include_unassigned AND t.cash_account_id IS NULL)
        )
    ),
    links AS MATERIALIZED (
      SELECT l.id, l.transaction_id, l.journal_entry_id, l.role, l.created_at
      FROM public.transaction_voucher_links l
      WHERE l.company_id = p_company_id
    ),
    -- Live (posted or reversed) verifikat with a line on the account, and
    -- their dates.
    bank_entries AS MATERIALIZED (
      SELECT a.journal_entry_id AS id, a.entry_date
      FROM public.ledger_account_entries a
      WHERE v_indexed
        AND a.company_id = p_company_id
        AND a.fiscal_period_id IN (SELECT fp.id FROM public.fiscal_periods fp WHERE fp.company_id = p_company_id)
        AND a.account_number = p_account_number
      UNION ALL
      SELECT e.id, e.entry_date
      FROM public.journal_entries e
      WHERE NOT v_indexed
        AND e.id IN (
          SELECT tx.journal_entry_id FROM tx WHERE tx.journal_entry_id IS NOT NULL
          UNION
          SELECT k.journal_entry_id FROM links k
        )
        AND e.company_id = p_company_id
        AND e.status IN ('posted', 'reversed')
        AND EXISTS (
          SELECT 1 FROM public.journal_entry_lines l
          WHERE l.journal_entry_id = e.id AND l.account_number = p_account_number
        )
    ),
    link_anchor AS (
      SELECT k.transaction_id, max(be.entry_date) AS entry_date
      FROM links k
      JOIN bank_entries be ON be.id = k.journal_entry_id
      GROUP BY k.transaction_id
    ),
    unbooked AS MATERIALIZED (
      SELECT u.id
      FROM public.unbooked_bank_rows u
      WHERE u.company_id = p_company_id
    ),
    -- A row's first link, bank_line anchors before supplementary ones.
    first_link AS (
      SELECT DISTINCT ON (k.transaction_id) k.transaction_id, k.journal_entry_id
      FROM links k
      ORDER BY k.transaction_id, (k.role <> 'bank_line'), k.created_at, k.id
    ),
    listed AS (
      SELECT tx.id, tx.date, tx.journal_entry_id, tx.is_ignored,
             ub.id IS NULL AS linked,
             fl.journal_entry_id AS first_link_id,
             -- The status's anchor: the later of the pointer's verifikat and
             -- the linked ones, among those with a line on the account.
             CASE WHEN ub.id IS NULL THEN coalesce(greatest(bp.entry_date, la.entry_date), tx.date) ELSE tx.date END AS anchor_date
      FROM tx
      LEFT JOIN unbooked ub ON ub.id = tx.id
      LEFT JOIN bank_entries bp ON bp.id = tx.journal_entry_id
      LEFT JOIN link_anchor la ON la.transaction_id = tx.id
      LEFT JOIN first_link fl ON fl.transaction_id = tx.id
    ),
    member AS MATERIALIZED (
      SELECT x.id, x.date, x.is_ignored, x.linked,
             CASE WHEN x.linked THEN coalesce(x.journal_entry_id, x.first_link_id) END AS linked_journal_entry_id
      FROM listed x
      WHERE p_with_rows
        AND x.anchor_date >= v_lo
        AND x.anchor_date <= v_hi
    ),
    picked AS (
      SELECT m.*, false AS matched_slice
      FROM member m
      WHERE m.is_ignored OR NOT m.linked
      UNION ALL
      SELECT s.*, true
      FROM (
        SELECT m.*
        FROM member m
        WHERE NOT m.is_ignored AND m.linked
        ORDER BY m.date DESC, m.id
        OFFSET greatest(p_matched_offset, 0)
        LIMIT greatest(
          p_matched_limit - CASE WHEN p_matched_after_open
            THEN (SELECT count(*) FROM member o WHERE o.is_ignored OR NOT o.linked) ELSE 0 END,
          0
        )
      ) s
    ),
    -- The listing's columns, read for the rows it returns only.
    shown AS (
      SELECT p.matched_slice,
             jsonb_build_object(
               'id', t.id, 'date', t.date, 'description', t.description, 'merchant_name', t.merchant_name,
               'amount', t.amount, 'currency', t.currency, 'journal_entry_id', t.journal_entry_id,
               'potential_journal_entry_id', t.potential_journal_entry_id,
               'potential_match_method', t.potential_match_method,
               'potential_match_confidence', t.potential_match_confidence,
               'is_ignored', t.is_ignored, 'reconciliation_method', t.reconciliation_method,
               'linked', p.linked, 'linked_journal_entry_id', p.linked_journal_entry_id) AS row,
             p.date, p.id
      FROM picked p
      JOIN public.transactions t ON t.id = p.id AND t.company_id = p_company_id
    )
    SELECT
      CASE WHEN p_with_rows THEN jsonb_build_object(
        'open_rows', coalesce((
          SELECT jsonb_agg(x.row ORDER BY x.date DESC, x.id) FROM shown x WHERE NOT x.matched_slice
        ), '[]'::jsonb),
        'matched_count', (SELECT count(*) FROM member m WHERE NOT m.is_ignored AND m.linked),
        'matched_rows', coalesce((
          SELECT jsonb_agg(x.row ORDER BY x.date DESC, x.id) FROM shown x WHERE x.matched_slice
        ), '[]'::jsonb)
      ) END,
      -- The first day the bank side covers on this account (crm#1221),
      -- ignored rows included, as fetchBankHistoryStart reads it.
      CASE WHEN p_with_ledger THEN (SELECT min(tx.date) FROM tx) END,
      -- get_unlinked_gl_lines' narrowing (bank_account_unlinked_entries, that
      -- is bank_account_candidate_entries without the matched ones) on the
      -- rows already read: the window's verifikat on the account that no bank
      -- row of this account points at. A row on another cash account settles
      -- that account's line, not this one; a row with no cash account settles
      -- every account unless a primary cash account on another ledger claims
      -- such rows. The lines function judges each verifikat in full, and
      -- drops the reversed ones, the IB and the storno.
      CASE WHEN p_with_ledger AND v_indexed THEN (
        SELECT coalesce(array_agg(be.id ORDER BY be.id), '{}'::uuid[])
        FROM bank_entries be
        WHERE be.entry_date >= v_lo
          AND be.entry_date <= v_hi
          -- A hashed lookup; the subquery holds no NULL, so NOT IN is NOT EXISTS.
          AND be.id NOT IN (
            SELECT t.journal_entry_id
            FROM company_tx t
            LEFT JOIN public.cash_accounts ca ON ca.id = t.cash_account_id
            WHERE t.journal_entry_id IS NOT NULL
              AND (
                ca.ledger_account = p_account_number
                OR (
                  ca.ledger_account IS NULL
                  AND NOT EXISTS (
                    SELECT 1
                    FROM public.cash_accounts pca
                    WHERE pca.company_id = p_company_id
                      AND pca.is_primary
                      AND pca.ledger_account <> p_account_number
                  )
                )
              )
          )
      ) END
    INTO v_rows, v_history_start, v_unlinked;
  END IF;

  IF p_with_ledger THEN
    IF v_unlinked IS NULL THEN
      v_unlinked := public.bank_account_unlinked_entries(p_company_id, p_account_number, v_from, p_date_to);
    END IF;
    SELECT coalesce(jsonb_agg(to_jsonb(g) ORDER BY g.entry_date, g.voucher_number, g.line_id), '[]'::jsonb)
      INTO v_lines
    FROM public.bank_account_unlinked_lines(p_company_id, p_account_number, v_from, p_date_to, v_unlinked) g;

    IF jsonb_array_length(v_lines) > 0 THEN
      SELECT coalesce(jsonb_agg(fp.period_start), '[]'::jsonb) INTO v_year_starts
      FROM public.fiscal_periods fp
      WHERE fp.company_id = p_company_id;
    END IF;
  END IF;

  RETURN coalesce(v_rows, '{}'::jsonb) || jsonb_build_object(
    'history_start', v_history_start,
    'ledger_lines', coalesce(v_lines, '[]'::jsonb),
    'fiscal_year_starts', coalesce(v_year_starts, '[]'::jsonb)
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.bank_account_unlinked_entries(uuid, text, date, date) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.bank_account_unlinked_entries(uuid, text, date, date) TO authenticated, service_role;
REVOKE ALL ON FUNCTION public.bank_account_unlinked_lines(uuid, text, date, date, uuid[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.bank_account_unlinked_lines(uuid, text, date, date, uuid[]) TO authenticated, service_role;
REVOKE ALL ON FUNCTION public.get_unlinked_gl_lines(uuid, text, date, date) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_unlinked_gl_lines(uuid, text, date, date) TO authenticated, service_role;
REVOKE ALL ON FUNCTION public.get_bank_reconciliation_items(uuid, text, text, uuid, boolean, date, date, boolean, boolean, integer, integer, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_bank_reconciliation_items(uuid, text, text, uuid, boolean, date, date, boolean, boolean, integer, integer, boolean) TO authenticated, service_role;
