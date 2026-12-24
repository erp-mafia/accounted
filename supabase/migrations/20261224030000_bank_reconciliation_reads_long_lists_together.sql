-- The bank reconciliation of a company whose bank rows are linked to very many
-- verifikat: the long lists are read as sets.
--
-- pg-test: tests/pg/bank-reconciliation-linked-verifikat.pg.test.ts
--
-- What happened. get_bank_reconciliation_facts, get_bank_reconciliation_items
-- and get_unexplained_bank_legs first list the account's verifikat that may
-- still be open, and then judge each of them. The list leaves out the ones a
-- bank row points at (transactions.journal_entry_id), but not the ones bank
-- rows settle through transaction_voucher_links, where one row (a bulk
-- payout) covers hundreds of verifikat. For a company that links that way
-- nearly the whole ledger stayed on the list, and every verifikat on it was
-- read with an index probe for its lines and one for its header. Verifikat
-- ids are random, so each probe lands on its own index page: with a cold
-- cache the call ran past the authenticated role's 8 s statement timeout, and
-- the reconciliation did not answer. No index helps: the lines carry no
-- company_id, so one company's lines are never one index range by verifikat.
--
-- What changes.
--   1. bank_account_lines_of_entries(company, account, verifikat): the lines
--      of these verifikat on the account, each with its verifikat's header.
--      A short list is read by id, as before. A long one is read together
--      (bank_account_lines_read_together): the account's lines are one range
--      of idx_journal_entry_lines_account_id, the company's verifikat one
--      range of its date index, and the two are joined by hash.
--   2. bank_account_candidate_lines drops, from a long list, the verifikat
--      the company's links settle in full, before it reads any of them, and
--      reads the rest through 1. It does so for a company with more than 500
--      links whose sums in ledger_account_entries are filled
--      (ledger_entry_sums_ready). What it asks of each verifikat after that
--      is unchanged. Its tenant guard also stands first, so that nothing is
--      read for a company the caller is not a member of. And lines of one
--      date and voucher number come in the order of their ids; which of them
--      came first was open before.
--   3. get_unexplained_bank_legs leaves out the verifikat a link names before
--      it reads them, not after, and reads the rest through 1.
--   4. get_bank_reconciliation_facts and get_bank_reconciliation_items plan
--      each call for the company it is about (plan_cache_mode). On a pooled
--      connection Postgres goes over to one plan for every company after five
--      calls, and that plan looks up the header of every verifikat a link
--      names, one at a time, to tell which bank rows are booked.
--
-- Same rows out: the pg test holds both functions, and every read built on
-- them, equal to their previous bodies, over windows, accounts and callers.
--
-- Function bodies are restated from their newest definitions
-- (bank_account_candidate_lines 20261124150000, get_unexplained_bank_legs
-- 20261023094100) with only the changes above; signatures, security, SET
-- clauses and grants are unchanged.

-- 1. The lines of a list of verifikat ----------------------------------------

-- The long-list read of bank_account_lines_of_entries, called only by it:
-- nothing when the list is short, when the ledger summaries are not built for
-- the company, or when the account's lines or the company's verifikat are so
-- many more than the list asks for that reading it by id is the cheaper way.
--
-- Nested loops are off (as in get_observed_parties, 20261126011500): the rows
-- of one company and account are estimated far too low, and on such an estimate
-- the planner compares every verifikat with every line. Every join here can be
-- hashed. The setting is kept to this function, whose statements are few.
CREATE FUNCTION public.bank_account_lines_read_together(
  p_company_id     uuid,
  p_account_number text,
  p_entry_ids      uuid[]
)
RETURNS TABLE (
  line_id           uuid,
  journal_entry_id  uuid,
  debit_amount      numeric,
  credit_amount     numeric,
  line_description  text,
  entry_date        date,
  voucher_number    integer,
  voucher_series    text,
  entry_description text,
  source_type       text,
  status            text,
  correction_of_id  uuid
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO ''
SET enable_nestloop TO 'off'
AS $$
#variable_conflict use_column
DECLARE
  -- Read by its id, a verifikat takes index and table pages of its own, two to
  -- four of them; read together, ten or more rows share a page. From disk the
  -- two cost the same at about 20 lines or headers to each verifikat asked
  -- for. In memory reading together is the slower one well before that, by
  -- some hundredths of a second at most.
  v_most bigint := 20 * coalesce(cardinality(p_entry_ids), 0);
  v_account_id uuid;
  v_periods uuid[];
BEGIN
  IF coalesce(cardinality(p_entry_ids), 0) <= 500
     OR NOT public.ledger_account_days_ready(p_company_id)
  THEN
    RETURN;
  END IF;

  SELECT c.id INTO v_account_id
  FROM public.chart_of_accounts c
  WHERE c.company_id = p_company_id
    AND c.account_number = p_account_number;

  SELECT array_agg(fp.id) INTO v_periods
  FROM public.fiscal_periods fp
  WHERE fp.company_id = p_company_id;

  IF v_account_id IS NULL
     OR (
       SELECT coalesce(sum(d.line_count), 0)
       FROM public.ledger_account_days d
       WHERE d.company_id = p_company_id
         AND d.fiscal_period_id = ANY (v_periods)
         AND d.account_number = p_account_number
     ) > v_most
     OR (
       SELECT count(*)
       FROM (
         SELECT 1
         FROM public.journal_entries e
         WHERE e.company_id = p_company_id
           AND e.status IN ('posted', 'reversed')
         LIMIT v_most + 1
       ) counted
     ) > v_most
  THEN
    RETURN;
  END IF;

  RETURN QUERY
  WITH asked AS MATERIALIZED (
    SELECT a.journal_entry_id AS id, a.entry_date, a.line_count
    FROM public.ledger_account_entries a
    -- One named twice is answered twice: that is left to the read by id.
    JOIN (
      SELECT n.id FROM unnest(p_entry_ids) AS n(id) GROUP BY n.id HAVING count(*) = 1
    ) c ON c.id = a.journal_entry_id
    WHERE a.company_id = p_company_id
      AND a.fiscal_period_id = ANY (v_periods)
      AND a.account_number = p_account_number
  ),
  -- By account_id alone, one index range. With the account number beside it
  -- the planner also reads that number's index, which holds every company's.
  account_lines AS MATERIALIZED (
    SELECT l.id, l.journal_entry_id, l.account_number, l.debit_amount, l.credit_amount, l.line_description
    FROM public.journal_entry_lines l
    WHERE l.account_id = v_account_id
  ),
  -- account_id is not set on every line. A verifikat is answered here only
  -- when every line it has on the account (line_count) was found; the others
  -- are read by id.
  whole AS MATERIALIZED (
    SELECT k.id
    FROM asked k
    JOIN account_lines l ON l.journal_entry_id = k.id
    WHERE l.account_number = p_account_number
    GROUP BY k.id, k.line_count
    HAVING count(*) = k.line_count
  ),
  headers AS MATERIALIZED (
    SELECT e.id, e.entry_date, e.voucher_number, e.voucher_series, e.description, e.source_type, e.status,
           e.correction_of_id
    FROM public.journal_entries e
    WHERE e.company_id = p_company_id
      AND e.status IN ('posted', 'reversed')
      AND e.entry_date >= (SELECT min(k.entry_date) FROM asked k)
      AND e.entry_date <= (SELECT max(k.entry_date) FROM asked k)
  )
  SELECT l.id, l.journal_entry_id, l.debit_amount, l.credit_amount, l.line_description,
         e.entry_date, e.voucher_number, e.voucher_series, e.description, e.source_type, e.status,
         e.correction_of_id
  FROM whole w
  JOIN account_lines l ON l.journal_entry_id = w.id
  JOIN headers e ON e.id = w.id
  WHERE l.account_number = p_account_number;
END;
$$;

-- Called only inside the function below, as its owner.
REVOKE ALL ON FUNCTION public.bank_account_lines_read_together(uuid, text, uuid[]) FROM PUBLIC, anon, authenticated, service_role;

COMMENT ON FUNCTION public.bank_account_lines_read_together(uuid, text, uuid[]) IS
  'The long-list read of bank_account_lines_of_entries, called only by it: the verifikat it can answer from the account''s lines read as one range. The caller reads the rest by id.';

-- The lines of these verifikat on the account, each with the header of its
-- verifikat: the company's only, whatever their status or date.
CREATE FUNCTION public.bank_account_lines_of_entries(
  p_company_id     uuid,
  p_account_number text,
  p_entry_ids      uuid[]
)
RETURNS TABLE (
  line_id           uuid,
  journal_entry_id  uuid,
  debit_amount      numeric,
  credit_amount     numeric,
  line_description  text,
  entry_date        date,
  voucher_number    integer,
  voucher_series    text,
  entry_description text,
  source_type       text,
  status            text,
  correction_of_id  uuid
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO ''
AS $$
#variable_conflict use_column
BEGIN
  -- A signed-in caller reads its own companies only.
  IF coalesce(nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role', '')
       IN ('anon', 'authenticated')
     AND NOT public.caller_is_company_member(p_company_id)
  THEN
    RETURN;
  END IF;

  RETURN QUERY
  WITH together AS MATERIALIZED (
    SELECT t.*
    FROM public.bank_account_lines_read_together(p_company_id, p_account_number, p_entry_ids) t
  )
  SELECT t.*
  FROM together t
  UNION ALL
  SELECT l.id, c.id, l.debit_amount, l.credit_amount, l.line_description,
         e.entry_date, e.voucher_number, e.voucher_series, e.description, e.source_type, e.status,
         e.correction_of_id
  FROM unnest(p_entry_ids) AS c(id)
  CROSS JOIN LATERAL (
    SELECT x.id, x.debit_amount, x.credit_amount, x.line_description
    FROM public.journal_entry_lines x
    WHERE x.journal_entry_id = c.id
      AND x.account_number = p_account_number
    OFFSET 0
  ) l
  -- By its id alone, the company checked after. Asked for with the company, a
  -- verifikat of one the planner has no statistics for yet is looked for among
  -- all of that company's, once for each.
  CROSS JOIN LATERAL (
    SELECT x.company_id, x.entry_date, x.voucher_number, x.voucher_series, x.description, x.source_type,
           x.status, x.correction_of_id
    FROM public.journal_entries x
    WHERE x.id = c.id
    OFFSET 0
  ) e
  WHERE e.company_id = p_company_id
    -- A hashed lookup; together holds no NULL, so NOT IN is NOT EXISTS.
    AND c.id NOT IN (SELECT t.journal_entry_id FROM together t);
END;
$$;

REVOKE ALL ON FUNCTION public.bank_account_lines_of_entries(uuid, text, uuid[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.bank_account_lines_of_entries(uuid, text, uuid[]) TO authenticated, service_role;

COMMENT ON FUNCTION public.bank_account_lines_of_entries(uuid, text, uuid[]) IS
  'The lines of these verifikat on the account, each with the header of its verifikat. Reads a long list as sets and a short one by id; the rows are the same.';

-- 2. bank_account_candidate_lines --------------------------------------------

CREATE OR REPLACE FUNCTION public.bank_account_candidate_lines(
  p_company_id      uuid,
  p_account_number  text,
  p_date_from       date,
  p_date_to         date,
  p_include_matched boolean,
  p_entry_ids       uuid[]
)
RETURNS TABLE (
  line_id                  UUID,
  journal_entry_id         UUID,
  debit_amount             NUMERIC,
  credit_amount            NUMERIC,
  line_description         TEXT,
  entry_date               DATE,
  voucher_number           INT,
  voucher_series           TEXT,
  entry_description        TEXT,
  source_type              TEXT,
  linked_transaction_count INT,
  remaining_amount         NUMERIC
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
#variable_conflict use_column
DECLARE
  v_entry_ids uuid[] := p_entry_ids;
BEGIN
  -- The tenant guard below, up front too: the pass over the links must not
  -- run, or take its time, for a company the caller is not a member of.
  IF coalesce(nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role', '')
       IN ('anon', 'authenticated')
     AND NOT public.caller_is_company_member(p_company_id)
  THEN
    RETURN;
  END IF;

  -- A verifikat its bank rows settle in full through links is no candidate:
  -- every link is a bank_line row of this account in SEK, and what they
  -- allocate is the verifikat's net on it (r.remaining_amount below, 0). From
  -- a long list those are dropped together first, by one pass over the links
  -- and the sums of ledger_account_entries: judged one at a time below, each
  -- costs its own index pages. One whose sums are missing (NULL) stays, and
  -- is judged below as every other is. A company with few links has few to
  -- drop, and does without the pass.
  IF NOT p_include_matched
     AND cardinality(p_entry_ids) > 500
     AND public.ledger_entry_sums_ready(p_company_id)
     AND (
       SELECT count(*)
       FROM (SELECT 1 FROM public.transaction_voucher_links l WHERE l.company_id = p_company_id LIMIT 501) k
     ) > 500
  THEN
    SELECT array_agg(c.id) INTO v_entry_ids
    FROM unnest(p_entry_ids) AS c(id)
    -- A hashed lookup; x.id is never NULL, so NOT IN is NOT EXISTS.
    WHERE c.id NOT IN (
      WITH links AS MATERIALIZED (
        SELECT l.journal_entry_id, l.transaction_id, l.role, l.allocated_amount
        FROM public.transaction_voucher_links l
        WHERE l.company_id = p_company_id
      ),
      -- The bank rows on this account among those the links name. Each is
      -- looked up once, by its id: joined, the planner, which expects far
      -- more of them, may read the bank rows of every company instead.
      rows_here AS MATERIALIZED (
        SELECT b.id
        FROM (SELECT DISTINCT k.transaction_id AS id FROM links k) b
        CROSS JOIN LATERAL (
          SELECT 1
          FROM public.transactions t
          JOIN public.cash_accounts ca ON ca.id = t.cash_account_id
          WHERE t.id = b.id
            AND ca.ledger_account = p_account_number
            AND ca.currency = 'SEK'
          OFFSET 0
        ) t
      )
      SELECT x.id
      FROM (
        SELECT l.journal_entry_id AS id, true AS link, -l.allocated_amount AS amount,
               l.role = 'bank_line' AND l.transaction_id IN (SELECT h.id FROM rows_here h) AS here
        FROM links l
        UNION ALL
        SELECT a.journal_entry_id, false, a.debit - a.credit, true
        FROM public.ledger_account_entries a
        WHERE a.company_id = p_company_id
          AND a.fiscal_period_id = ANY (ARRAY(
            SELECT fp.id FROM public.fiscal_periods fp WHERE fp.company_id = p_company_id
          ))
          AND a.account_number = p_account_number
          AND (p_date_from IS NULL OR a.entry_date >= p_date_from)
          AND (p_date_to IS NULL OR a.entry_date <= p_date_to)
      ) x
      GROUP BY x.id
      HAVING bool_or(x.link)
        AND bool_and(x.here)
        AND count(x.amount) FILTER (WHERE NOT x.link) = 1
        AND abs(round(sum(x.amount), 2)) < 0.005
    );
  END IF;

  RETURN QUERY
  WITH hits AS MATERIALIZED (
    SELECT x.*
    FROM public.bank_account_lines_of_entries(p_company_id, p_account_number, v_entry_ids) x
  )
  SELECT
    jel.line_id,
    je.id AS journal_entry_id,
    jel.debit_amount,
    jel.credit_amount,
    jel.line_description,
    je.entry_date,
    je.voucher_number,
    je.voucher_series,
    je.description AS entry_description,
    je.source_type,
    (
      (
        SELECT count(*)
        FROM public.transactions t
        LEFT JOIN public.cash_accounts ca ON ca.id = t.cash_account_id
        WHERE t.journal_entry_id = je.id
          AND t.company_id = p_company_id
          AND (
            ca.ledger_account = p_account_number
            OR (
              ca.ledger_account IS NULL
              AND (
                (NOT EXISTS (
                SELECT 1
                FROM public.cash_accounts pca
                WHERE pca.company_id = p_company_id
                  AND pca.is_primary
                  AND pca.ledger_account <> p_account_number
              ))
                OR ((
                SELECT count(DISTINCT ca4.ledger_account)
                FROM public.journal_entry_lines jel2
                JOIN public.cash_accounts ca4
                  ON ca4.company_id = p_company_id
                 AND ca4.ledger_account = jel2.account_number
                WHERE jel2.journal_entry_id = je.id
              ) < 2)
                OR sign(t.amount) = 0
                OR sign((
                SELECT COALESCE(sum(jel3.debit_amount - jel3.credit_amount), 0)
                FROM public.journal_entry_lines jel3
                WHERE jel3.journal_entry_id = je.id
                  AND jel3.account_number = p_account_number
              )) = 0
                OR sign(t.amount) = sign((
                SELECT COALESCE(sum(jel3.debit_amount - jel3.credit_amount), 0)
                FROM public.journal_entry_lines jel3
                WHERE jel3.journal_entry_id = je.id
                  AND jel3.account_number = p_account_number
              ))
              )
            )
          )
      ) + (
        SELECT count(*)
        FROM public.transaction_voucher_links l
        JOIN public.transactions t ON t.id = l.transaction_id
        LEFT JOIN public.cash_accounts ca ON ca.id = t.cash_account_id
        WHERE l.journal_entry_id = je.id
          AND l.company_id = p_company_id
          AND t.journal_entry_id IS DISTINCT FROM je.id
          AND (
            ca.ledger_account = p_account_number
            OR (
              ca.ledger_account IS NULL
              AND (
                (NOT EXISTS (
                SELECT 1
                FROM public.cash_accounts pca
                WHERE pca.company_id = p_company_id
                  AND pca.is_primary
                  AND pca.ledger_account <> p_account_number
              ))
                OR ((
                SELECT count(DISTINCT ca4.ledger_account)
                FROM public.journal_entry_lines jel2
                JOIN public.cash_accounts ca4
                  ON ca4.company_id = p_company_id
                 AND ca4.ledger_account = jel2.account_number
                WHERE jel2.journal_entry_id = je.id
              ) < 2)
                OR sign(t.amount) = 0
                OR sign((
                SELECT COALESCE(sum(jel3.debit_amount - jel3.credit_amount), 0)
                FROM public.journal_entry_lines jel3
                WHERE jel3.journal_entry_id = je.id
                  AND jel3.account_number = p_account_number
              )) = 0
                OR sign(t.amount) = sign((
                SELECT COALESCE(sum(jel3.debit_amount - jel3.credit_amount), 0)
                FROM public.journal_entry_lines jel3
                WHERE jel3.journal_entry_id = je.id
                  AND jel3.account_number = p_account_number
              ))
              )
            )
          )
      )
    )::int AS linked_transaction_count,
    r.remaining_amount
  FROM hits jel
  -- The verifikat of the line, read with it.
  CROSS JOIN LATERAL (
    SELECT jel.journal_entry_id AS id, p_company_id AS company_id, jel.entry_date, jel.voucher_number,
           jel.voucher_series, jel.entry_description AS description, jel.source_type, jel.status,
           jel.correction_of_id
  ) je
  CROSS JOIN LATERAL (
    SELECT CASE
      WHEN count(*) > 0
        AND bool_and(COALESCE(
          l.role = 'bank_line' AND ca.ledger_account = p_account_number AND ca.currency = 'SEK',
          false))
      THEN round((
                SELECT COALESCE(sum(jel3.debit_amount - jel3.credit_amount), 0)
                FROM public.journal_entry_lines jel3
                WHERE jel3.journal_entry_id = je.id
                  AND jel3.account_number = p_account_number
              ) - sum(l.allocated_amount), 2)
    END AS remaining_amount
    FROM public.transaction_voucher_links l
    JOIN public.transactions t ON t.id = l.transaction_id
    LEFT JOIN public.cash_accounts ca ON ca.id = t.cash_account_id
    WHERE l.journal_entry_id = je.id
      AND l.company_id = p_company_id
  ) r
  WHERE je.company_id = p_company_id
    AND je.status = 'posted'
    -- An ingående balans is an opening_balance verifikat on a fiscal year's
    -- first day, account_ib_floor's rule. One labelled so on any other day
    -- (marked as IB before 20261006121003) is an ordinary verifikat.
    AND (
      je.source_type IS DISTINCT FROM 'opening_balance'
      OR NOT EXISTS (
        SELECT 1 FROM public.fiscal_periods fp
        WHERE fp.company_id = p_company_id
          AND fp.period_start = je.entry_date
      )
    )
    AND je.source_type IS DISTINCT FROM 'storno'
    -- A rättelse dated in a later open period for a verifikat whose own date
    -- took no write (lib/core/bookkeeping/storno-target.ts): the original
    -- stays posted with its bank row in its own year, and its storno and the
    -- corrected verifikat share one day in the open year. Where the pair
    -- cancels on this account, neither is bank work: the storno is out by
    -- its type above, the corrected verifikat by this.
    AND NOT (
      je.source_type = 'correction'
      AND EXISTS (
        SELECT 1
        FROM public.journal_entries o
        JOIN public.journal_entries s
          ON s.reverses_id = o.id
         AND s.company_id = p_company_id
         AND s.source_type = 'storno'
         AND s.status = 'posted'
         AND s.entry_date = je.entry_date
        WHERE o.id = je.correction_of_id
          AND o.company_id = p_company_id
          AND o.status = 'posted'
          AND (
            SELECT COALESCE(sum(pl.debit_amount - pl.credit_amount), 0)
            FROM public.journal_entry_lines pl
            WHERE pl.journal_entry_id IN (s.id, je.id)
              AND pl.account_number = p_account_number
          ) = 0
      )
    )
    AND (p_date_from IS NULL OR je.entry_date >= p_date_from)
    AND (p_date_to   IS NULL OR je.entry_date <= p_date_to)
    AND (
      p_include_matched
      OR (
        NOT EXISTS (
          SELECT 1
          FROM public.transactions t
          LEFT JOIN public.cash_accounts ca ON ca.id = t.cash_account_id
          WHERE t.journal_entry_id = je.id
            AND t.company_id = p_company_id
            AND (
              ca.ledger_account = p_account_number
              OR (
                ca.ledger_account IS NULL
                AND (
                  (NOT EXISTS (
                SELECT 1
                FROM public.cash_accounts pca
                WHERE pca.company_id = p_company_id
                  AND pca.is_primary
                  AND pca.ledger_account <> p_account_number
              ))
                  OR ((
                SELECT count(DISTINCT ca4.ledger_account)
                FROM public.journal_entry_lines jel2
                JOIN public.cash_accounts ca4
                  ON ca4.company_id = p_company_id
                 AND ca4.ledger_account = jel2.account_number
                WHERE jel2.journal_entry_id = je.id
              ) < 2)
                  OR sign(t.amount) = 0
                  OR sign((
                SELECT COALESCE(sum(jel3.debit_amount - jel3.credit_amount), 0)
                FROM public.journal_entry_lines jel3
                WHERE jel3.journal_entry_id = je.id
                  AND jel3.account_number = p_account_number
              )) = 0
                  OR sign(t.amount) = sign((
                SELECT COALESCE(sum(jel3.debit_amount - jel3.credit_amount), 0)
                FROM public.journal_entry_lines jel3
                WHERE jel3.journal_entry_id = je.id
                  AND jel3.account_number = p_account_number
              ))
                )
              )
            )
        )
        AND (
          NOT EXISTS (
            SELECT 1
            FROM public.transaction_voucher_links l
            JOIN public.transactions t ON t.id = l.transaction_id
            LEFT JOIN public.cash_accounts ca ON ca.id = t.cash_account_id
            WHERE l.journal_entry_id = je.id
              AND l.company_id = p_company_id
              AND (
                ca.ledger_account = p_account_number
                OR (
                  ca.ledger_account IS NULL
                  AND (
                    (NOT EXISTS (
                SELECT 1
                FROM public.cash_accounts pca
                WHERE pca.company_id = p_company_id
                  AND pca.is_primary
                  AND pca.ledger_account <> p_account_number
              ))
                    OR ((
                SELECT count(DISTINCT ca4.ledger_account)
                FROM public.journal_entry_lines jel2
                JOIN public.cash_accounts ca4
                  ON ca4.company_id = p_company_id
                 AND ca4.ledger_account = jel2.account_number
                WHERE jel2.journal_entry_id = je.id
              ) < 2)
                    OR sign(t.amount) = 0
                    OR sign((
                SELECT COALESCE(sum(jel3.debit_amount - jel3.credit_amount), 0)
                FROM public.journal_entry_lines jel3
                WHERE jel3.journal_entry_id = je.id
                  AND jel3.account_number = p_account_number
              )) = 0
                    OR sign(t.amount) = sign((
                SELECT COALESCE(sum(jel3.debit_amount - jel3.credit_amount), 0)
                FROM public.journal_entry_lines jel3
                WHERE jel3.journal_entry_id = je.id
                  AND jel3.account_number = p_account_number
              ))
                  )
                )
              )
          )
          OR abs(r.remaining_amount) >= 0.005
        )
      )
    )
    AND (
      coalesce(nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role', '')
        NOT IN ('anon', 'authenticated')
      OR je.company_id IN (SELECT public.user_company_ids())
    )
  -- The line last, so the order is one and the same however they were read.
  ORDER BY je.entry_date, je.voucher_number, jel.line_id;
END;
$$;

-- 3. get_unexplained_bank_legs ------------------------------------------------

CREATE OR REPLACE FUNCTION public.get_unexplained_bank_legs(
  p_company_id uuid,
  p_account_number text,
  p_low date,
  p_high date,
  p_own_transaction_ids uuid[]
)
RETURNS TABLE (
  journal_entry_id uuid,
  entry_date date,
  description text,
  voucher_series text,
  voucher_number integer,
  status text,
  source_type text,
  account_number text,
  debit_amount numeric,
  credit_amount numeric
)
LANGUAGE plpgsql
STABLE
SET search_path TO ''
AS $$
#variable_conflict use_column
DECLARE
  v_indexed boolean := p_account_number IS NOT NULL
    AND public.ledger_account_days_ready(p_company_id);
  v_ids uuid[];
BEGIN
  -- The common reasons a verifikat is explained, one scan each: a bank row
  -- other than the searched ones points at it, or a transaction_voucher_links
  -- row names it. They go before the per-verifikat checks of the payment
  -- tables, and before any verifikat is read.
  WITH explained AS MATERIALIZED (
    SELECT t.journal_entry_id AS id
    FROM public.transactions t
    WHERE t.company_id = p_company_id
      AND t.journal_entry_id IS NOT NULL
      AND t.id <> ALL (coalesce(p_own_transaction_ids, '{}'::uuid[]))
    UNION ALL
    SELECT k.journal_entry_id
    FROM public.transaction_voucher_links k
    WHERE k.company_id = p_company_id
  ),
  -- Posted and reversed verifikat with a line on the account; their status
  -- and source are read below, with the lines of the few nothing explains.
  candidates AS MATERIALIZED (
    SELECT a.journal_entry_id AS id
    FROM public.ledger_account_entries a
    WHERE v_indexed
      AND a.company_id = p_company_id
      AND a.fiscal_period_id IN (SELECT fp.id FROM public.fiscal_periods fp WHERE fp.company_id = p_company_id)
      AND a.account_number = p_account_number
      AND a.entry_date >= p_low
      AND a.entry_date <= p_high
    UNION ALL
    SELECT e.id
    FROM public.journal_entries e
    WHERE NOT v_indexed
      AND e.company_id = p_company_id
      AND e.status = 'posted'
      AND e.entry_date >= p_low
      AND e.entry_date <= p_high
      AND e.source_type NOT IN ('storno', 'correction', 'opening_balance')
      AND EXISTS (
        SELECT 1 FROM public.journal_entry_lines l
        WHERE l.journal_entry_id = e.id
          AND CASE WHEN p_account_number IS NOT NULL THEN l.account_number = p_account_number
                   ELSE l.account_number >= '1910' AND l.account_number <= '1949' END
      )
  ),
  -- As sets, so it is never one compared with every other, whatever the
  -- planner knows of the company. A verifikat is one candidate.
  unexplained AS MATERIALIZED (
    SELECT c.id FROM candidates c
    EXCEPT
    SELECT x.id FROM explained x
  )
  SELECT array_agg(c.id) INTO v_ids
  FROM unexplained c
  WHERE NOT EXISTS (
      SELECT 1 FROM public.invoice_payments ip
      WHERE ip.company_id = p_company_id AND ip.journal_entry_id = c.id AND ip.transaction_id IS NOT NULL
    )
    AND NOT EXISTS (
      SELECT 1 FROM public.supplier_invoice_payments sp
      WHERE sp.company_id = p_company_id AND sp.journal_entry_id = c.id AND sp.transaction_id IS NOT NULL
    );

  IF v_indexed THEN
    RETURN QUERY
    SELECT x.journal_entry_id, x.entry_date, x.entry_description, x.voucher_series, x.voucher_number, x.status,
           x.source_type, p_account_number, x.debit_amount, x.credit_amount
    FROM public.bank_account_lines_of_entries(p_company_id, p_account_number, v_ids) x
    -- Ordinary posted verifikat only: no storno, rättelse or IB.
    WHERE x.status = 'posted'
      AND x.source_type NOT IN ('storno', 'correction', 'opening_balance')
    ORDER BY x.line_id;
    RETURN;
  END IF;

  RETURN QUERY
  SELECT e.id, e.entry_date, e.description, e.voucher_series, e.voucher_number, e.status, e.source_type,
         l.account_number, l.debit_amount, l.credit_amount
  FROM unnest(coalesce(v_ids, '{}'::uuid[])) AS c(id)
  JOIN public.journal_entries e ON e.id = c.id
  JOIN public.journal_entry_lines l ON l.journal_entry_id = e.id
  WHERE CASE WHEN p_account_number IS NOT NULL THEN l.account_number = p_account_number
             ELSE l.account_number >= '1910' AND l.account_number <= '1949' END
  -- The order the detector read its legs in (fetchEntryLines: line id), so
  -- a verifikat with equal legs on two accounts keeps the same one.
  ORDER BY l.id;
END;
$$;

-- 4. get_bank_reconciliation_facts and get_bank_reconciliation_items ---------

-- A later CREATE OR REPLACE of either states this clause again, or drops it.
ALTER FUNCTION public.get_bank_reconciliation_facts(uuid, text, text, uuid, boolean, date, date)
  SET plan_cache_mode TO force_custom_plan;
ALTER FUNCTION public.get_bank_reconciliation_items(uuid, text, text, uuid, boolean, date, date, boolean, boolean, integer, integer, boolean)
  SET plan_cache_mode TO force_custom_plan;

REVOKE ALL ON FUNCTION public.bank_account_candidate_lines(uuid, text, date, date, boolean, uuid[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.bank_account_candidate_lines(uuid, text, date, date, boolean, uuid[]) TO authenticated, service_role;
REVOKE EXECUTE ON FUNCTION public.get_unexplained_bank_legs(uuid, text, date, date, uuid[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_unexplained_bank_legs(uuid, text, date, date, uuid[]) TO authenticated, service_role;

NOTIFY pgrst, 'reload schema';
