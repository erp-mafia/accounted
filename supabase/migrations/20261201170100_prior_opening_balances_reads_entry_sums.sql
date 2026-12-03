-- compute_prior_opening_balances: the left-out lines read from the locator's
-- sums.
--
-- What happened. A derived opening balance (a fiscal year without a linked
-- IB verifikat) sums the company's ledger summaries before the year, less
-- the lines of the entries it leaves out: reversed verifikat, their stornos
-- and IB verifikat (20261024110000, 20261025120000). Those lines were read
-- from journal_entry_lines with one index probe per left-out verifikat.
-- Verifikat ids are random, so each probe lands on its own index page: for a
-- company with many stornos the read is one random page per verifikat, and
-- with a cold cache it ran past the authenticated role's 8 s statement
-- timeout (the supplier ledger's reconciliation reads the trial balance,
-- which reads this). Warm, the same call is a few hundred milliseconds. No
-- index on journal_entry_lines can help: the lines carry no company_id, so
-- one company's lines are never one index range.
--
-- What changes.
--   1. ledger_account_entries, the locator (one row per posted or reversed
--      verifikat and account, one index range per company), also holds the
--      sums of the verifikat's lines on the account: debit and credit, as
--      ledger_account_days sums them. ledger_days_apply_lines keeps them in
--      step with every write and build_ledger_account_days writes them.
--   2. A row written before this migration has NULL sums (adding to NULL
--      keeps NULL). A company is listed in ledger_entry_sums_companies once
--      none of its rows is NULL: at creation from now on, by
--      build_ledger_account_days, or by fill_ledger_entry_sums. Until a
--      company is listed, its reads stay exactly as they are.
--   3. compute_prior_opening_balances, for a listed company, no filter and
--      at least ledger_entry_sums_min_left_out() left-out entries before the
--      start, reads the left-out entries from
--      journal_entries_prior_excluded_idx (20261024110000, one index range
--      of the company) and their sums from the locator (the company's rows,
--      joined by hash), instead of every left-out verifikat's lines. The
--      locator read costs the company's whole locator range, so with few
--      left-out entries (most large companies have one or none) the lines
--      stay the cheaper read and are read as before, as they always are
--      under a dimension filter, which needs each line's dimensions.
--   4. ledger_account_days_drift checks the sums of a listed company.
--
-- The night fill (fill_ledger_entry_sums, run by the build cron between
-- 00:00 and 05:00 Stockholm time): only a company that has at least
-- ledger_entry_sums_min_left_out() left-out entries is filled
-- (ledger_entry_sums_pending), since only such a company reads the sums. A
-- call fills the locator rows of at most a few thousand of the company's
-- verifikat, in date order, under the company's summary lock for that call
-- only, and keeps its place in ledger_entry_sums_fill, so the next call (or
-- the next night) goes on from there and a repeated call writes nothing new.
-- Once the whole journal is passed the company is listed, but only when every
-- verifikat's lines found their locator rows, counted right, and no NULL sum
-- is left (that last check reads the company's whole locator range, under
-- the lock held shared, so postings go on beside it): a row the fill could
-- not reach is one the journal does not explain (ledger_account_days_drift
-- shows it), and such a company stays on the lines until
-- build_ledger_account_days rebuilds it.
--
-- Same rows out: tests/pg/prior-opening-balances-summaries.pg.test.ts holds
-- the summary path equal to the line path (prior_opening_balance_lines) and
-- to the previous body for every start and filter, before and after the
-- fill, and through storno, inline rättelse and a date change.
--
-- Function bodies are restated from their newest definitions
-- (ledger_days_apply_lines 20261101121500; build_ledger_account_days,
-- ledger_account_days_drift and ledger_days_on_company_insert
-- 20261023093900; compute_prior_opening_balances 20261025120000;
-- pre_request_statement_timeout 20261130183000) with only the changes above.
-- Signatures, SECURITY DEFINER, the SET clauses and owners are unchanged.
-- Grants: the service role loses EXECUTE on the two functions only
-- triggers call (ledger_days_apply_lines, ledger_days_on_company_insert);
-- the rest are unchanged (CREATE OR REPLACE keeps owner, grants and
-- comments). The new tables and helpers are read only inside the SECURITY
-- DEFINER functions here, so no API role is granted them.

-- Every lock this migration takes (the new foreign keys' lock on companies,
-- the ALTER TABLE's ACCESS EXCLUSIVE lock on ledger_account_entries) is held
-- to its end, so every statement runs under one lock_timeout: a wait gives
-- up and fails the migration instead of queueing the postings behind it.
-- Everything after the ALTER is catalog work. Reset at the end of the file.
SET lock_timeout = '5s';

-- 1 ---------------------------------------------------------------------------

CREATE TABLE public.ledger_entry_sums_companies (
  company_id uuid PRIMARY KEY REFERENCES public.companies(id) ON DELETE CASCADE,
  built_at   timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE public.ledger_entry_sums_companies IS
  'Companies none of whose ledger_account_entries rows has a NULL debit or credit sum: listed at creation, by build_ledger_account_days() or by fill_ledger_entry_sums(). Read only by SECURITY DEFINER functions.';

ALTER TABLE public.ledger_entry_sums_companies ENABLE ROW LEVEL SECURITY;
-- no-grant: authenticated, service_role on public.ledger_entry_sums_companies (read and written only by the SECURITY DEFINER functions of this migration)

-- Where the night fill is in a company's journal: the last verifikat it
-- filled, in (entry_date, id) order. Removed when the company is listed.
CREATE TABLE public.ledger_entry_sums_fill (
  company_id uuid PRIMARY KEY REFERENCES public.companies(id) ON DELETE CASCADE,
  after_date date NOT NULL,
  after_id   uuid NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE public.ledger_entry_sums_fill IS
  'How far fill_ledger_entry_sums() has come in a company''s journal: the last verifikat filled, in (entry_date, id) order. Removed when the company is listed in ledger_entry_sums_companies. Read only by SECURITY DEFINER functions.';

ALTER TABLE public.ledger_entry_sums_fill ENABLE ROW LEVEL SECURITY;
-- no-grant: authenticated, service_role on public.ledger_entry_sums_fill (read and written only by fill_ledger_entry_sums and build_ledger_account_days)

CREATE OR REPLACE FUNCTION public.ledger_entry_sums_ready(p_company_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SET search_path TO ''
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.ledger_entry_sums_companies r WHERE r.company_id = p_company_id
  )
$$;

-- Called only inside the SECURITY DEFINER functions below, as their owner.
REVOKE ALL ON FUNCTION public.ledger_entry_sums_ready(uuid) FROM PUBLIC, anon, authenticated, service_role;

-- How many left-out entries (reversed verifikat, stornos, IB verifikat) a
-- company needs before the derived opening balance reads their sums from the
-- locator rather than their lines, and before the night fill fills it. The
-- locator read costs the company's whole locator range, thousands of pages
-- for a large company even when it has a single left-out entry; the line
-- read costs about three pages per left-out verifikat. Below a thousand the
-- lines are the cheaper read. gnubok.entry_sums_min_left_out overrides it
-- for a session (the pg tests read the sums of a small ledger); either path
-- returns the same rows.
CREATE OR REPLACE FUNCTION public.ledger_entry_sums_min_left_out()
RETURNS integer
LANGUAGE sql
STABLE
SET search_path TO ''
AS $$
  SELECT coalesce(nullif(current_setting('gnubok.entry_sums_min_left_out', true), '')::integer, 1000)
$$;

-- Called only inside the SECURITY DEFINER functions below, as their owner.
REVOKE ALL ON FUNCTION public.ledger_entry_sums_min_left_out() FROM PUBLIC, anon, authenticated, service_role;

-- Adding nullable columns without a default rewrites nothing.
ALTER TABLE public.ledger_account_entries
  ADD COLUMN debit numeric,
  ADD COLUMN credit numeric;

COMMENT ON COLUMN public.ledger_account_entries.debit IS
  'sum(coalesce(debit_amount, 0)) of the verifikat''s lines on the account. NULL on a row written before 20261201170100 until fill_ledger_entry_sums or build_ledger_account_days recomputes the company; never NULL for a company in ledger_entry_sums_companies.';
COMMENT ON COLUMN public.ledger_account_entries.credit IS
  'sum(coalesce(credit_amount, 0)) of the verifikat''s lines on the account. NULL on a row written before 20261201170100 until fill_ledger_entry_sums or build_ledger_account_days recomputes the company; never NULL for a company in ledger_entry_sums_companies.';

-- A new company's locator rows are all written with their sums, so it is
-- listed from the start, beside ledger_account_days_companies. Body of
-- 20261023093900 with that row added.
CREATE OR REPLACE FUNCTION public.ledger_days_on_company_insert()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
BEGIN
  INSERT INTO public.ledger_account_days_companies (company_id)
  VALUES (NEW.id)
  ON CONFLICT (company_id) DO NOTHING;
  INSERT INTO public.ledger_entry_sums_companies (company_id)
  VALUES (NEW.id)
  ON CONFLICT (company_id) DO NOTHING;
  RETURN NULL;
END;
$$;

-- A trigger function: no role calls it, and a trigger runs it without
-- checking EXECUTE.
REVOKE ALL ON FUNCTION public.ledger_days_on_company_insert() FROM PUBLIC, anon, authenticated, service_role;

-- 2 ---------------------------------------------------------------------------

-- Body of 20261101121500 with the locator's sums added.
CREATE OR REPLACE FUNCTION public.ledger_days_apply_lines(p_lines jsonb)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
BEGIN
  IF p_lines IS NULL OR jsonb_array_length(p_lines) = 0 THEN
    RETURN;
  END IF;

  PERFORM pg_advisory_xact_lock_shared(public.ledger_account_days_lock_key(c.company_id))
  FROM (
    SELECT DISTINCT (l ->> 'company_id')::uuid AS company_id
    FROM jsonb_array_elements(p_lines) l
    ORDER BY 1
  ) c;

  WITH x AS (
    SELECT r.*
    FROM jsonb_to_recordset(p_lines) AS r(
      company_id uuid, fiscal_period_id uuid, entry_date date, account_number text,
      debit_amount numeric, credit_amount numeric, dimensions jsonb, s integer)
    WHERE EXISTS (SELECT 1 FROM public.companies c WHERE c.id = r.company_id)
  )
  INSERT INTO public.ledger_account_days AS t
    (company_id, fiscal_period_id, account_number, entry_date,
     debit, credit, net_debit, net_credit, line_count, slot)
  SELECT x.company_id, x.fiscal_period_id, x.account_number, x.entry_date,
         sum(x.s * coalesce(x.debit_amount, 0)),
         sum(x.s * coalesce(x.credit_amount, 0)),
         sum(x.s * greatest(x.debit_amount - x.credit_amount, 0)),
         sum(x.s * greatest(x.credit_amount - x.debit_amount, 0)),
         sum(x.s)::integer,
         pg_backend_pid()
  FROM x
  GROUP BY 1, 2, 3, 4
  ORDER BY 1, 2, 3, 4
  ON CONFLICT (company_id, fiscal_period_id, account_number, entry_date, slot) DO UPDATE
  SET debit      = t.debit + EXCLUDED.debit,
      credit     = t.credit + EXCLUDED.credit,
      net_debit  = t.net_debit + EXCLUDED.net_debit,
      net_credit = t.net_credit + EXCLUDED.net_credit,
      line_count = t.line_count + EXCLUDED.line_count;

  WITH x AS (
    SELECT r.*
    FROM jsonb_to_recordset(p_lines) AS r(
      company_id uuid, fiscal_period_id uuid, entry_date date, account_number text,
      debit_amount numeric, credit_amount numeric, dimensions jsonb, s integer)
    WHERE EXISTS (SELECT 1 FROM public.companies c WHERE c.id = r.company_id)
  )
  INSERT INTO public.ledger_dimension_days AS t
    (company_id, fiscal_period_id, dim_no, code, account_number, entry_date,
     debit, credit, net_debit, net_credit, line_count, slot)
  SELECT x.company_id, x.fiscal_period_id, d.key, d.value #>> '{}', x.account_number, x.entry_date,
         sum(x.s * coalesce(x.debit_amount, 0)),
         sum(x.s * coalesce(x.credit_amount, 0)),
         sum(x.s * greatest(x.debit_amount - x.credit_amount, 0)),
         sum(x.s * greatest(x.credit_amount - x.debit_amount, 0)),
         sum(x.s)::integer,
         pg_backend_pid()
  FROM x
  CROSS JOIN LATERAL jsonb_each(CASE WHEN jsonb_typeof(x.dimensions) = 'object' THEN x.dimensions ELSE '{}'::jsonb END) d
  WHERE jsonb_typeof(d.value) = 'string'
  GROUP BY 1, 2, 3, 4, 5, 6
  ORDER BY 1, 2, 3, 4, 5, 6
  ON CONFLICT (company_id, fiscal_period_id, dim_no, code, account_number, entry_date, slot) DO UPDATE
  SET debit      = t.debit + EXCLUDED.debit,
      credit     = t.credit + EXCLUDED.credit,
      net_debit  = t.net_debit + EXCLUDED.net_debit,
      net_credit = t.net_credit + EXCLUDED.net_credit,
      line_count = t.line_count + EXCLUDED.line_count;

  -- Per full tag set (20261101121500): the dimension cross report reads two
  -- dimensions of the same line, which the per-dimension rows above cannot
  -- intersect. Only lines with at least one string-valued tag.
  WITH x AS (
    SELECT r.*, public.ledger_line_tags(r.dimensions) AS tags
    FROM jsonb_to_recordset(p_lines) AS r(
      company_id uuid, fiscal_period_id uuid, entry_date date, account_number text,
      debit_amount numeric, credit_amount numeric, dimensions jsonb, s integer)
    WHERE EXISTS (SELECT 1 FROM public.companies c WHERE c.id = r.company_id)
  )
  INSERT INTO public.ledger_tagset_days AS t
    (company_id, fiscal_period_id, account_number, entry_date, tags, debit, credit, line_count, slot)
  SELECT x.company_id, x.fiscal_period_id, x.account_number, x.entry_date, x.tags,
         sum(x.s * coalesce(x.debit_amount, 0)),
         sum(x.s * coalesce(x.credit_amount, 0)),
         sum(x.s)::integer,
         pg_backend_pid()
  FROM x
  WHERE x.tags IS NOT NULL
  GROUP BY 1, 2, 3, 4, 5
  ORDER BY 1, 2, 3, 4, 5
  ON CONFLICT (company_id, fiscal_period_id, account_number, entry_date, tags, slot) DO UPDATE
  SET debit      = t.debit + EXCLUDED.debit,
      credit     = t.credit + EXCLUDED.credit,
      line_count = t.line_count + EXCLUDED.line_count;

  -- The locators. Their rows are per verifikat, so concurrent writers only
  -- meet on the same verifikat: no slots needed. A row whose lines are all
  -- gone is removed. ledger_account_entries also sums the verifikat's lines
  -- on the account (20261201170100); a row written before then has NULL
  -- sums, and adding to NULL keeps them NULL until fill_ledger_entry_sums
  -- recomputes them.
  WITH x AS (
    SELECT r.*
    FROM jsonb_to_recordset(p_lines) AS r(
      company_id uuid, fiscal_period_id uuid, entry_date date, voucher_number integer,
      journal_entry_id uuid, account_number text, debit_amount numeric, credit_amount numeric, s integer)
    WHERE EXISTS (SELECT 1 FROM public.companies c WHERE c.id = r.company_id)
  )
  INSERT INTO public.ledger_account_entries AS t
    (company_id, fiscal_period_id, account_number, entry_date, voucher_number, journal_entry_id, line_count,
     debit, credit)
  SELECT x.company_id, x.fiscal_period_id, x.account_number, x.entry_date, x.voucher_number, x.journal_entry_id,
         sum(x.s)::integer,
         sum(x.s * coalesce(x.debit_amount, 0)),
         sum(x.s * coalesce(x.credit_amount, 0))
  FROM x
  GROUP BY 1, 2, 3, 4, 5, 6
  ORDER BY 1, 2, 3, 4, 5, 6
  ON CONFLICT (company_id, fiscal_period_id, account_number, entry_date, voucher_number, journal_entry_id) DO UPDATE
  SET line_count = t.line_count + EXCLUDED.line_count,
      debit      = t.debit + EXCLUDED.debit,
      credit     = t.credit + EXCLUDED.credit;

  WITH x AS (
    SELECT r.*
    FROM jsonb_to_recordset(p_lines) AS r(
      company_id uuid, fiscal_period_id uuid, entry_date date, voucher_number integer,
      journal_entry_id uuid, account_number text, dimensions jsonb, s integer)
    WHERE EXISTS (SELECT 1 FROM public.companies c WHERE c.id = r.company_id)
  )
  INSERT INTO public.ledger_dimension_entries AS t
    (company_id, fiscal_period_id, dim_no, code, account_number, entry_date, voucher_number, journal_entry_id, line_count)
  SELECT x.company_id, x.fiscal_period_id, d.key, d.value #>> '{}', x.account_number, x.entry_date,
         x.voucher_number, x.journal_entry_id, sum(x.s)::integer
  FROM x
  CROSS JOIN LATERAL jsonb_each(CASE WHEN jsonb_typeof(x.dimensions) = 'object' THEN x.dimensions ELSE '{}'::jsonb END) d
  WHERE jsonb_typeof(d.value) = 'string'
  GROUP BY 1, 2, 3, 4, 5, 6, 7, 8
  ORDER BY 1, 2, 3, 4, 5, 6, 7, 8
  ON CONFLICT (company_id, fiscal_period_id, dim_no, code, account_number, entry_date, voucher_number, journal_entry_id) DO UPDATE
  SET line_count = t.line_count + EXCLUDED.line_count;

  IF EXISTS (SELECT 1 FROM jsonb_array_elements(p_lines) l WHERE (l ->> 's')::integer < 0) THEN
    DELETE FROM public.ledger_account_entries t
    USING (
      SELECT DISTINCT r.company_id, r.fiscal_period_id, r.account_number, r.entry_date, r.voucher_number, r.journal_entry_id
      FROM jsonb_to_recordset(p_lines) AS r(
        company_id uuid, fiscal_period_id uuid, entry_date date, voucher_number integer,
        journal_entry_id uuid, account_number text, s integer)
      WHERE r.s < 0
    ) k
    WHERE t.company_id = k.company_id
      AND t.fiscal_period_id = k.fiscal_period_id
      AND t.account_number = k.account_number
      AND t.entry_date = k.entry_date
      AND t.voucher_number = k.voucher_number
      AND t.journal_entry_id = k.journal_entry_id
      AND t.line_count <= 0;

    DELETE FROM public.ledger_dimension_entries t
    USING (
      SELECT DISTINCT r.company_id, r.fiscal_period_id, d.key AS dim_no, d.value #>> '{}' AS code,
             r.account_number, r.entry_date, r.voucher_number, r.journal_entry_id
      FROM jsonb_to_recordset(p_lines) AS r(
        company_id uuid, fiscal_period_id uuid, entry_date date, voucher_number integer,
        journal_entry_id uuid, account_number text, dimensions jsonb, s integer)
      CROSS JOIN LATERAL jsonb_each(CASE WHEN jsonb_typeof(r.dimensions) = 'object' THEN r.dimensions ELSE '{}'::jsonb END) d
      WHERE r.s < 0
        AND jsonb_typeof(d.value) = 'string'
    ) k
    WHERE t.company_id = k.company_id
      AND t.fiscal_period_id = k.fiscal_period_id
      AND t.dim_no = k.dim_no
      AND t.code = k.code
      AND t.account_number = k.account_number
      AND t.entry_date = k.entry_date
      AND t.voucher_number = k.voucher_number
      AND t.journal_entry_id = k.journal_entry_id
      AND t.line_count <= 0;
  END IF;
END;
$$;

-- Only the summary triggers call it (as its owner, SECURITY DEFINER): any
-- other caller could write derived rows for any company.
REVOKE ALL ON FUNCTION public.ledger_days_apply_lines(jsonb) FROM PUBLIC, anon, authenticated, service_role;

-- Body of 20261023093900 with the locator's sums added and the company
-- listed as summed.
CREATE OR REPLACE FUNCTION public.build_ledger_account_days(p_company_id uuid)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
SET lock_timeout TO '2s'
SET work_mem TO '256MB'
AS $$
DECLARE
  v_rows integer;
BEGIN
  PERFORM pg_advisory_xact_lock(public.ledger_account_days_lock_key(p_company_id));

  DELETE FROM public.ledger_account_days WHERE company_id = p_company_id;
  DELETE FROM public.ledger_dimension_days WHERE company_id = p_company_id;
  DELETE FROM public.ledger_account_entries WHERE company_id = p_company_id;
  DELETE FROM public.ledger_dimension_entries WHERE company_id = p_company_id;

  WITH lines AS MATERIALIZED (
    SELECT e.company_id, e.fiscal_period_id, e.entry_date, e.voucher_number, e.id AS journal_entry_id,
           l.account_number, l.debit_amount, l.credit_amount, l.dimensions
    FROM public.journal_entries e
    JOIN public.journal_entry_lines l ON l.journal_entry_id = e.id
    WHERE e.company_id = p_company_id
      AND e.status IN ('posted', 'reversed')
  ),
  tags AS MATERIALIZED (
    SELECT x.*, d.key AS dim_no, d.value #>> '{}' AS code
    FROM lines x
    CROSS JOIN LATERAL jsonb_each(CASE WHEN jsonb_typeof(x.dimensions) = 'object' THEN x.dimensions ELSE '{}'::jsonb END) d
    WHERE jsonb_typeof(d.value) = 'string'
  ),
  account_days AS (
    INSERT INTO public.ledger_account_days
      (company_id, fiscal_period_id, account_number, entry_date,
       debit, credit, net_debit, net_credit, line_count)
    SELECT x.company_id, x.fiscal_period_id, x.account_number, x.entry_date,
           sum(coalesce(x.debit_amount, 0)),
           sum(coalesce(x.credit_amount, 0)),
           sum(greatest(x.debit_amount - x.credit_amount, 0)),
           sum(greatest(x.credit_amount - x.debit_amount, 0)),
           count(*)::integer
    FROM lines x
    GROUP BY 1, 2, 3, 4
    RETURNING 1
  ),
  dimension_days AS (
    INSERT INTO public.ledger_dimension_days
      (company_id, fiscal_period_id, dim_no, code, account_number, entry_date,
       debit, credit, net_debit, net_credit, line_count)
    SELECT t.company_id, t.fiscal_period_id, t.dim_no, t.code, t.account_number, t.entry_date,
           sum(coalesce(t.debit_amount, 0)),
           sum(coalesce(t.credit_amount, 0)),
           sum(greatest(t.debit_amount - t.credit_amount, 0)),
           sum(greatest(t.credit_amount - t.debit_amount, 0)),
           count(*)::integer
    FROM tags t
    GROUP BY 1, 2, 3, 4, 5, 6
    RETURNING 1
  ),
  account_entries AS (
    INSERT INTO public.ledger_account_entries
      (company_id, fiscal_period_id, account_number, entry_date, voucher_number, journal_entry_id, line_count,
       debit, credit)
    SELECT x.company_id, x.fiscal_period_id, x.account_number, x.entry_date, x.voucher_number, x.journal_entry_id,
           count(*)::integer,
           sum(coalesce(x.debit_amount, 0)),
           sum(coalesce(x.credit_amount, 0))
    FROM lines x
    GROUP BY 1, 2, 3, 4, 5, 6
    RETURNING 1
  ),
  dimension_entries AS (
    INSERT INTO public.ledger_dimension_entries
      (company_id, fiscal_period_id, dim_no, code, account_number, entry_date, voucher_number, journal_entry_id, line_count)
    SELECT t.company_id, t.fiscal_period_id, t.dim_no, t.code, t.account_number, t.entry_date, t.voucher_number,
           t.journal_entry_id, count(*)::integer
    FROM tags t
    GROUP BY 1, 2, 3, 4, 5, 6, 7, 8
    RETURNING 1
  )
  SELECT (SELECT count(*) FROM account_days)::integer
    INTO v_rows
  FROM (SELECT count(*) FROM dimension_days) dd,
       (SELECT count(*) FROM account_entries) ae,
       (SELECT count(*) FROM dimension_entries) de;

  INSERT INTO public.ledger_account_days_companies (company_id, built_at)
  VALUES (p_company_id, now())
  ON CONFLICT (company_id) DO UPDATE SET built_at = EXCLUDED.built_at;

  -- The locator rows above carry their sums (20261201170100): a night fill
  -- in progress has nothing left to do.
  INSERT INTO public.ledger_entry_sums_companies (company_id, built_at)
  VALUES (p_company_id, now())
  ON CONFLICT (company_id) DO UPDATE SET built_at = EXCLUDED.built_at;
  DELETE FROM public.ledger_entry_sums_fill WHERE company_id = p_company_id;

  RETURN v_rows;
END;
$$;

REVOKE ALL ON FUNCTION public.build_ledger_account_days(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.build_ledger_account_days(uuid) TO service_role;

-- Body of 20261023093900 with the locator's sums compared once the company
-- is listed as summed.
CREATE OR REPLACE FUNCTION public.ledger_account_days_drift(p_company_id uuid)
RETURNS TABLE (
  fiscal_period_id uuid,
  dim_no text,
  code text,
  account_number text,
  entry_date date,
  journal_entry_id uuid,
  stored_debit numeric,
  journal_debit numeric,
  stored_credit numeric,
  journal_credit numeric,
  stored_line_count integer,
  journal_line_count integer
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO ''
AS $$
  WITH lines AS (
    SELECT e.fiscal_period_id, e.entry_date, l.account_number, l.debit_amount, l.credit_amount, l.dimensions
    FROM public.journal_entries e
    JOIN public.journal_entry_lines l ON l.journal_entry_id = e.id
    WHERE e.company_id = p_company_id
      AND e.status IN ('posted', 'reversed')
  ),
  journal AS (
    SELECT x.fiscal_period_id, NULL::text AS dim_no, NULL::text AS code, x.account_number, x.entry_date,
           sum(coalesce(x.debit_amount, 0)) AS debit,
           sum(coalesce(x.credit_amount, 0)) AS credit,
           sum(greatest(x.debit_amount - x.credit_amount, 0)) AS net_debit,
           sum(greatest(x.credit_amount - x.debit_amount, 0)) AS net_credit,
           count(*)::integer AS line_count
    FROM lines x
    GROUP BY 1, 2, 3, 4, 5
    UNION ALL
    SELECT x.fiscal_period_id, d.key, d.value #>> '{}', x.account_number, x.entry_date,
           sum(coalesce(x.debit_amount, 0)),
           sum(coalesce(x.credit_amount, 0)),
           sum(greatest(x.debit_amount - x.credit_amount, 0)),
           sum(greatest(x.credit_amount - x.debit_amount, 0)),
           count(*)::integer
    FROM lines x
    CROSS JOIN LATERAL jsonb_each(CASE WHEN jsonb_typeof(x.dimensions) = 'object' THEN x.dimensions ELSE '{}'::jsonb END) d
    WHERE jsonb_typeof(d.value) = 'string'
    GROUP BY 1, 2, 3, 4, 5
  ),
  stored AS (
    SELECT k.*
    FROM (
      SELECT a.fiscal_period_id, NULL::text AS dim_no, NULL::text AS code, a.account_number, a.entry_date,
             sum(a.debit) AS debit, sum(a.credit) AS credit, sum(a.net_debit) AS net_debit,
             sum(a.net_credit) AS net_credit, sum(a.line_count)::integer AS line_count
      FROM public.ledger_account_days a
      WHERE a.company_id = p_company_id
      GROUP BY 1, 2, 3, 4, 5
      UNION ALL
      SELECT d.fiscal_period_id, d.dim_no, d.code, d.account_number, d.entry_date,
             sum(d.debit), sum(d.credit), sum(d.net_debit), sum(d.net_credit), sum(d.line_count)::integer
      FROM public.ledger_dimension_days d
      WHERE d.company_id = p_company_id
      GROUP BY 1, 2, 3, 4, 5
    ) k
    WHERE k.line_count <> 0 OR (k.debit, k.credit, k.net_debit, k.net_credit) <> (0, 0, 0, 0)
  ),
  -- The locator's sums (20261201170100) are checked once the company's are
  -- complete (ledger_entry_sums_ready); before that they may be NULL.
  stored_locator AS (
    SELECT a.fiscal_period_id, NULL::text AS dim_no, NULL::text AS code, a.account_number, a.entry_date,
           a.voucher_number, a.journal_entry_id, a.line_count,
           CASE WHEN public.ledger_entry_sums_ready(p_company_id) THEN a.debit END AS debit,
           CASE WHEN public.ledger_entry_sums_ready(p_company_id) THEN a.credit END AS credit
    FROM public.ledger_account_entries a
    WHERE a.company_id = p_company_id
    UNION ALL
    SELECT d.fiscal_period_id, d.dim_no, d.code, d.account_number, d.entry_date,
           d.voucher_number, d.journal_entry_id, d.line_count, NULL::numeric, NULL::numeric
    FROM public.ledger_dimension_entries d
    WHERE d.company_id = p_company_id
  ),
  journal_locator AS (
    SELECT e.fiscal_period_id, NULL::text AS dim_no, NULL::text AS code, l.account_number, e.entry_date,
           e.voucher_number, e.id AS journal_entry_id, count(*)::integer AS line_count,
           CASE WHEN public.ledger_entry_sums_ready(p_company_id) THEN sum(coalesce(l.debit_amount, 0)) END AS debit,
           CASE WHEN public.ledger_entry_sums_ready(p_company_id) THEN sum(coalesce(l.credit_amount, 0)) END AS credit
    FROM public.journal_entries e
    JOIN public.journal_entry_lines l ON l.journal_entry_id = e.id
    WHERE e.company_id = p_company_id
      AND e.status IN ('posted', 'reversed')
    GROUP BY 1, 2, 3, 4, 5, 6, 7
    UNION ALL
    SELECT e.fiscal_period_id, d.key, d.value #>> '{}', l.account_number, e.entry_date,
           e.voucher_number, e.id, count(*)::integer, NULL::numeric, NULL::numeric
    FROM public.journal_entries e
    JOIN public.journal_entry_lines l ON l.journal_entry_id = e.id
    CROSS JOIN LATERAL jsonb_each(CASE WHEN jsonb_typeof(l.dimensions) = 'object' THEN l.dimensions ELSE '{}'::jsonb END) d
    WHERE e.company_id = p_company_id
      AND e.status IN ('posted', 'reversed')
      AND jsonb_typeof(d.value) = 'string'
    GROUP BY 1, 2, 3, 4, 5, 6, 7
  )
  SELECT coalesce(s.fiscal_period_id, j.fiscal_period_id),
         coalesce(s.dim_no, j.dim_no),
         coalesce(s.code, j.code),
         coalesce(s.account_number, j.account_number),
         coalesce(s.entry_date, j.entry_date),
         NULL::uuid,
         s.debit, j.debit, s.credit, j.credit, s.line_count, j.line_count
  FROM stored s
  FULL JOIN journal j
    ON j.fiscal_period_id = s.fiscal_period_id
   AND j.dim_no IS NOT DISTINCT FROM s.dim_no
   AND j.code IS NOT DISTINCT FROM s.code
   AND j.account_number = s.account_number
   AND j.entry_date = s.entry_date
  WHERE (s.debit, s.credit, s.net_debit, s.net_credit, s.line_count)
        IS DISTINCT FROM (j.debit, j.credit, j.net_debit, j.net_credit, j.line_count)
  UNION ALL
  SELECT coalesce(s.fiscal_period_id, j.fiscal_period_id),
         coalesce(s.dim_no, j.dim_no),
         coalesce(s.code, j.code),
         coalesce(s.account_number, j.account_number),
         coalesce(s.entry_date, j.entry_date),
         coalesce(s.journal_entry_id, j.journal_entry_id),
         s.debit, j.debit, s.credit, j.credit, s.line_count, j.line_count
  FROM stored_locator s
  FULL JOIN journal_locator j
    ON j.fiscal_period_id = s.fiscal_period_id
   AND j.dim_no IS NOT DISTINCT FROM s.dim_no
   AND j.code IS NOT DISTINCT FROM s.code
   AND j.account_number = s.account_number
   AND j.entry_date = s.entry_date
   AND j.voucher_number = s.voucher_number
   AND j.journal_entry_id = s.journal_entry_id
  WHERE (s.line_count, s.debit, s.credit) IS DISTINCT FROM (j.line_count, j.debit, j.credit)
  ORDER BY 1, 2, 3, 4, 5, 6
$$;


REVOKE ALL ON FUNCTION public.ledger_account_days_drift(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ledger_account_days_drift(uuid) TO service_role;

-- 3 ---------------------------------------------------------------------------

-- Fill the locator sums of the company's next p_limit verifikat (posted or
-- reversed, in (entry_date, id) order after the place kept in
-- ledger_entry_sums_fill) from their lines, and keep the new place. Once the
-- whole journal is passed, list the company if none of its locator rows is
-- left without sums. Returns {state, rows}: 'more' (call again), 'listed',
-- 'unexplained' or 'unbuilt' (left for build_ledger_account_days, which
-- writes the sums); rows is how many locator rows this call changed.
-- 'unexplained' means the locator does not hold the journal: a verifikat's
-- lines on an account with no locator row or one that counts them wrong (the
-- place then stays before it), or, the journal passed, a row still NULL that
-- no posted line explains.
-- ledger_account_days_drift shows either and build_ledger_account_days
-- repairs it; until then the company stays on the lines.
--
-- A call that fills takes the company's summary lock exclusively, as the
-- builders do, for that call only: a writer in flight finishes first, a new
-- one waits for one bounded call (at most 5 000 verifikat, their locator rows
-- looked up by key), and a busy company gives up after lock_timeout (the cron
-- tries again on its next run). The call that finds the journal passed reads
-- the company's whole locator range for a NULL, so it takes the lock shared,
-- as a writer does: postings go on beside it (they write their sums), while a
-- build or another fill waits. A repeated call changes nothing: a filled row
-- is written again only if its sum differs from its lines'.
CREATE OR REPLACE FUNCTION public.fill_ledger_entry_sums(p_company_id uuid, p_limit integer)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
SET lock_timeout TO '2s'
AS $$
DECLARE
  v_limit integer := least(greatest(coalesce(p_limit, 0), 1), 5000);
  v_after_date date;
  v_after_id uuid;
  v_entries integer;
  v_rows integer;
  v_missing integer;
  v_last_date date;
  v_last_id uuid;
BEGIN
  IF p_company_id IS NULL THEN
    RAISE EXCEPTION 'fill_ledger_entry_sums: p_company_id is required' USING ERRCODE = '22004';
  END IF;

  IF public.ledger_entry_sums_ready(p_company_id) THEN
    DELETE FROM public.ledger_entry_sums_fill WHERE company_id = p_company_id;
    RETURN jsonb_build_object('state', 'listed', 'rows', 0);
  END IF;
  IF NOT public.ledger_account_days_ready(p_company_id) THEN
    RETURN jsonb_build_object('state', 'unbuilt', 'rows', 0);
  END IF;

  SELECT f.after_date, f.after_id
    INTO v_after_date, v_after_id
  FROM public.ledger_entry_sums_fill f
  WHERE f.company_id = p_company_id;
  v_after_date := coalesce(v_after_date, '-infinity'::date);
  v_after_id := coalesce(v_after_id, '00000000-0000-0000-0000-000000000000'::uuid);

  IF NOT EXISTS (
    SELECT 1
    FROM public.journal_entries e
    WHERE e.company_id = p_company_id
      AND e.status IN ('posted', 'reversed')
      AND (e.entry_date, e.id) > (v_after_date, v_after_id)
  ) THEN
    -- The whole journal is passed. A verifikat posted or moved since the
    -- fill passed its place got its rows from the triggers, sums included,
    -- and no writer leaves a NULL, so a NULL left here is a row the journal
    -- does not explain: list the company only without one, since the sums
    -- path's sum() would skip it.
    PERFORM pg_advisory_xact_lock_shared(public.ledger_account_days_lock_key(p_company_id));
    IF EXISTS (
      SELECT 1 FROM public.ledger_account_entries a
      WHERE a.company_id = p_company_id
        AND (a.debit IS NULL OR a.credit IS NULL)
    ) THEN
      RETURN jsonb_build_object('state', 'unexplained', 'rows', 0);
    END IF;

    INSERT INTO public.ledger_entry_sums_companies (company_id, built_at)
    VALUES (p_company_id, now())
    ON CONFLICT (company_id) DO UPDATE SET built_at = EXCLUDED.built_at;
    DELETE FROM public.ledger_entry_sums_fill WHERE company_id = p_company_id;
    RETURN jsonb_build_object('state', 'listed', 'rows', 0);
  END IF;

  PERFORM pg_advisory_xact_lock(public.ledger_account_days_lock_key(p_company_id));
  -- The place again, now that no other fill can move it.
  SELECT f.after_date, f.after_id
    INTO v_after_date, v_after_id
  FROM public.ledger_entry_sums_fill f
  WHERE f.company_id = p_company_id;
  v_after_date := coalesce(v_after_date, '-infinity'::date);
  v_after_id := coalesce(v_after_id, '00000000-0000-0000-0000-000000000000'::uuid);

  -- The next verifikat: one range of idx_journal_entries_company_posted_date_id
  -- (company_id, entry_date, id WHERE posted or reversed); their lines one
  -- probe each; their locator rows one key each.
  WITH chunk AS MATERIALIZED (
    SELECT e.id, e.fiscal_period_id, e.entry_date, e.voucher_number
    FROM public.journal_entries e
    WHERE e.company_id = p_company_id
      AND e.status IN ('posted', 'reversed')
      AND (e.entry_date, e.id) > (v_after_date, v_after_id)
    ORDER BY e.entry_date, e.id
    LIMIT v_limit
  ),
  sums AS (
    SELECT c.id, c.fiscal_period_id, c.entry_date, c.voucher_number, l.account_number,
           sum(coalesce(l.debit_amount, 0)) AS debit,
           sum(coalesce(l.credit_amount, 0)) AS credit,
           count(*)::integer AS line_count
    FROM chunk c
    JOIN public.journal_entry_lines l ON l.journal_entry_id = c.id
    GROUP BY 1, 2, 3, 4, 5
  ),
  filled AS (
    UPDATE public.ledger_account_entries a
    SET debit = s.debit,
        credit = s.credit
    FROM sums s
    WHERE a.company_id = p_company_id
      AND a.fiscal_period_id = s.fiscal_period_id
      AND a.account_number = s.account_number
      AND a.entry_date = s.entry_date
      AND a.voucher_number = s.voucher_number
      AND a.journal_entry_id = s.id
      AND (a.debit, a.credit) IS DISTINCT FROM (s.debit, s.credit)
    RETURNING 1
  ),
  -- Lines on an account the locator has no row for, or a row that counts
  -- them wrong: the locator does not hold the journal, and the sums path,
  -- which reads its line counts too, would read it wrong.
  missing AS (
    SELECT count(*) AS n
    FROM sums s
    WHERE NOT EXISTS (
      SELECT 1 FROM public.ledger_account_entries a
      WHERE a.company_id = p_company_id
        AND a.fiscal_period_id = s.fiscal_period_id
        AND a.account_number = s.account_number
        AND a.entry_date = s.entry_date
        AND a.voucher_number = s.voucher_number
        AND a.journal_entry_id = s.id
        AND a.line_count = s.line_count
    )
  ),
  last_entry AS (
    SELECT c.entry_date, c.id FROM chunk c ORDER BY c.entry_date DESC, c.id DESC LIMIT 1
  )
  SELECT (SELECT count(*) FROM chunk)::integer,
         (SELECT count(*) FROM filled)::integer,
         (SELECT m.n FROM missing m)::integer,
         (SELECT l.entry_date FROM last_entry l),
         (SELECT l.id FROM last_entry l)
    INTO v_entries, v_rows, v_missing, v_last_date, v_last_id;

  -- Not explained by the locator: the place stays before these verifikat,
  -- so every later call stops here too, until a build rewrites the company.
  IF v_missing > 0 THEN
    RETURN jsonb_build_object('state', 'unexplained', 'rows', v_rows);
  END IF;

  IF v_entries > 0 THEN
    INSERT INTO public.ledger_entry_sums_fill AS f (company_id, after_date, after_id, updated_at)
    VALUES (p_company_id, v_last_date, v_last_id, now())
    ON CONFLICT (company_id) DO UPDATE
      SET after_date = EXCLUDED.after_date,
          after_id = EXCLUDED.after_id,
          updated_at = EXCLUDED.updated_at;
  END IF;

  -- The next call fills on, or finds the journal passed and lists the
  -- company under the shared lock.
  RETURN jsonb_build_object('state', 'more', 'rows', v_rows);
END;
$$;

REVOKE ALL ON FUNCTION public.fill_ledger_entry_sums(uuid, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fill_ledger_entry_sums(uuid, integer) TO service_role;

COMMENT ON FUNCTION public.fill_ledger_entry_sums(uuid, integer) IS
  'Fills the ledger_account_entries debit and credit sums of a company''s next p_limit verifikat (at most 5 000) from their lines under the company''s summary lock held exclusively for the call, keeps its place in ledger_entry_sums_fill, and once its journal is passed lists the company in ledger_entry_sums_companies if no NULL sum is left (that check under the lock held shared). Service role only (the build cron, at night).';

-- A fill call is bounded, but the one that finds the journal passed reads the
-- company's whole locator range for a NULL sum: it gets the 30 s a build gets
-- instead of PostgREST's 8 s. Restated from 20261130183000 with
-- fill_ledger_entry_sums added.
CREATE OR REPLACE FUNCTION public.pre_request_statement_timeout()
RETURNS void
LANGUAGE plpgsql
SET search_path TO 'public'
AS $$
DECLARE v_path text := coalesce(current_setting('request.path', true), '');
BEGIN
  IF v_path ~ '/rpc/(import_sie_chunk|reconcile_sie_import|build_ledger_account_days|rollup_agent_telemetry|verifikat_without_documents|fill_ledger_entry_sums)$' THEN
    PERFORM set_config('statement_timeout', '30s', true);
  END IF;
END;
$$;

-- Companies the build cron still has to fill: built, not yet listed, and
-- with at least ledger_entry_sums_min_left_out() left-out entries, the only
-- ones whose derived opening balance reads the sums. Each company's count
-- stops there: an index-only range of journal_entries_prior_excluded_idx.
-- A company that grows past it is listed here on a later night.
CREATE OR REPLACE FUNCTION public.ledger_entry_sums_pending(p_limit integer)
RETURNS SETOF uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO ''
AS $$
  SELECT r.company_id
  FROM public.ledger_account_days_companies r
  WHERE NOT EXISTS (
    SELECT 1 FROM public.ledger_entry_sums_companies t WHERE t.company_id = r.company_id
  )
    AND (
      SELECT count(*)
      FROM (
        SELECT 1
        FROM public.journal_entries e
        WHERE e.company_id = r.company_id
          AND (e.status = 'reversed'
               OR (e.status = 'posted' AND e.source_type = ANY (ARRAY['storno', 'opening_balance'])))
        LIMIT greatest(public.ledger_entry_sums_min_left_out(), 0)
      ) x
    ) >= public.ledger_entry_sums_min_left_out()
  ORDER BY r.company_id
  LIMIT greatest(coalesce(p_limit, 0), 0)
$$;

REVOKE ALL ON FUNCTION public.ledger_entry_sums_pending(integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ledger_entry_sums_pending(integer) TO service_role;

-- 4 ---------------------------------------------------------------------------

-- Body of 20261025120000 with the left-out lines read from the locator's
-- sums for a listed company, no filter and at least
-- ledger_entry_sums_min_left_out() left-out entries (left_out_entries,
-- left_out_lines, and line counts summed instead of counted).
CREATE OR REPLACE FUNCTION public.compute_prior_opening_balances(
  p_company_id uuid,
  p_period_start date,
  p_dimensions jsonb DEFAULT NULL
)
RETURNS TABLE (account_number text, debit numeric, credit numeric)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO 'public'
-- One company's rows: starting parallel workers costs more than it saves.
SET max_parallel_workers_per_gather TO 0
-- Planned for the company it is called with.
SET plan_cache_mode TO force_custom_plan
AS $$
#variable_conflict use_column
DECLARE
  v_jwt_role text := coalesce(nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role', '');
  v_dim_no text;
  v_code text;
  v_summary boolean := false;
  v_entry_sums boolean;
  v_min_left_out integer := public.ledger_entry_sums_min_left_out();
BEGIN
  IF v_jwt_role IN ('anon', 'authenticated') THEN
    IF p_company_id IS NULL OR NOT EXISTS (
      SELECT 1 FROM public.user_company_ids() AS c(id) WHERE c.id = p_company_id
    ) THEN
      RETURN;
    END IF;
  END IF;

  IF public.ledger_account_days_ready(p_company_id) THEN
    IF p_dimensions IS NULL THEN
      v_summary := true;
    ELSIF jsonb_typeof(p_dimensions) = 'object'
          AND (SELECT count(*) FROM jsonb_object_keys(p_dimensions)) = 1 THEN
      SELECT d.key, d.value #>> '{}' INTO v_dim_no, v_code
      FROM jsonb_each(p_dimensions) d
      WHERE jsonb_typeof(d.value) = 'string';
      v_summary := v_dim_no IS NOT NULL;
    END IF;
  END IF;

  IF NOT v_summary THEN
    RETURN QUERY
    SELECT l.account_number, SUM(l.debit_amount)::numeric, SUM(l.credit_amount)::numeric
    FROM public.prior_opening_balance_lines(p_company_id, p_period_start) l
    WHERE p_dimensions IS NULL OR l.dimensions @> p_dimensions
    GROUP BY l.account_number;
    RETURN;
  END IF;

  -- Without a filter the left-out lines can be read as the locator's sums
  -- per verifikat and account (20261201170100) once the company's are
  -- complete; left_out_lines does so when the left-out entries are many.
  v_entry_sums := p_dimensions IS NULL AND public.ledger_entry_sums_ready(p_company_id);

  RETURN QUERY
  WITH left_out_entries AS MATERIALIZED (
    -- The counted entries before the period that the sum leaves out:
    -- reversed entries, stornos and IB verifikat. An IB verifikat is dated
    -- on the first day of its own fiscal year, as on the line path; an entry
    -- tagged opening_balance on any other day stays in the sums. The first
    -- condition is journal_entries_prior_excluded_idx's predicate, so the
    -- company's candidates are one index range.
    SELECT e.id,
           e.entry_date,
           e.created_at,
           e.status = 'posted' AND e.source_type = 'opening_balance' AS is_ib
    FROM public.journal_entries e
    WHERE e.company_id = p_company_id
      AND e.entry_date < p_period_start
      AND (e.status = 'reversed'
           OR (e.status = 'posted' AND e.source_type = ANY (ARRAY['storno', 'opening_balance'])))
      AND (e.status <> 'posted'
           OR e.source_type <> 'opening_balance'
           OR EXISTS (SELECT 1 FROM public.fiscal_periods fp
                      WHERE fp.id = e.fiscal_period_id AND fp.period_start = e.entry_date))
  ),
  left_out_lines AS MATERIALIZED (
    -- Their lines on the balance-sheet accounts. With the locator's sums:
    -- the company's locator rows (one index range) joined by hash instead of
    -- an index probe into journal_entry_lines per verifikat, summed per
    -- account and day; an IB verifikat keeps its own row, which earliest_ib
    -- ranks. That range is the company's whole locator, so the sums are
    -- read only for at least v_min_left_out left-out entries (the count is
    -- a one-time filter over the materialized entries, which skips the
    -- other branch). Otherwise, and always under a filter, which needs each
    -- line's dimensions: the lines themselves.
    SELECT a.account_number,
           sum(a.debit) AS debit,
           sum(a.credit) AS credit,
           sum(a.line_count) AS line_count,
           NULL::jsonb AS dimensions,
           CASE WHEN e.is_ib THEN e.id END AS entry_id,
           e.entry_date,
           CASE WHEN e.is_ib THEN e.created_at END AS created_at,
           e.is_ib
    FROM left_out_entries e
    JOIN public.ledger_account_entries a
      ON a.company_id = p_company_id
     AND a.journal_entry_id = e.id
    WHERE v_entry_sums
      AND (SELECT count(*) FROM left_out_entries) >= v_min_left_out
      AND a.entry_date < p_period_start
      AND substr(a.account_number, 1, 1) BETWEEN '1' AND '2'
    GROUP BY a.account_number, e.entry_date, e.is_ib,
             CASE WHEN e.is_ib THEN e.id END,
             CASE WHEN e.is_ib THEN e.created_at END
    UNION ALL
    SELECT l.account_number,
           coalesce(l.debit_amount, 0),
           coalesce(l.credit_amount, 0),
           1,
           l.dimensions,
           e.id,
           e.entry_date,
           e.created_at,
           e.is_ib
    FROM left_out_entries e
    JOIN public.journal_entry_lines l ON l.journal_entry_id = e.id
    WHERE (NOT v_entry_sums OR (SELECT count(*) FROM left_out_entries) < v_min_left_out)
      AND substr(l.account_number, 1, 1) BETWEEN '1' AND '2'
  ),
  earliest_ib AS (
    -- Every line of the earliest posted IB verifikat per account.
    SELECT r.account_number, r.debit, r.credit, r.dimensions, r.entry_date
    FROM (
      SELECT x.account_number, x.debit, x.credit, x.dimensions, x.entry_date,
             dense_rank() OVER (PARTITION BY x.account_number
                                ORDER BY x.entry_date, x.created_at, x.entry_id) AS rnk
      FROM left_out_lines x
      WHERE x.is_ib
    ) r
    WHERE r.rnk = 1
  ),
  ib_day AS (
    SELECT DISTINCT i.account_number, i.entry_date FROM earliest_ib i
  ),
  class12_days AS MATERIALIZED (
    -- The summaries before the period on the balance-sheet accounts.
    SELECT d.account_number, d.entry_date, d.debit, d.credit, d.line_count
    FROM public.ledger_account_days d
    WHERE d.company_id = p_company_id
      AND d.entry_date < p_period_start
      AND substr(d.account_number, 1, 1) BETWEEN '1' AND '2'
  ),
  account_days AS (
    -- The summaries before the period per account, and for an account with
    -- an IB verifikat how many of its lines come before that day.
    SELECT d.account_number,
           sum(d.debit) AS debit,
           sum(d.credit) AS credit,
           sum(d.line_count) AS line_count,
           coalesce(sum(d.line_count) FILTER (WHERE d.entry_date < b.entry_date), 0) AS before_ib
    FROM class12_days d
    LEFT JOIN ib_day b ON b.account_number = d.account_number
    GROUP BY d.account_number
  ),
  dimension_days AS (
    SELECT m.account_number, sum(m.debit) AS debit, sum(m.credit) AS credit, sum(m.line_count) AS line_count
    FROM public.ledger_dimension_days m
    WHERE v_dim_no IS NOT NULL
      AND m.company_id = p_company_id
      AND m.dim_no = v_dim_no
      AND m.code = v_code
      AND m.entry_date < p_period_start
      AND substr(m.account_number, 1, 1) BETWEEN '1' AND '2'
    GROUP BY m.account_number
  ),
  counted AS (
    SELECT a.account_number, a.debit, a.credit, a.line_count FROM account_days a WHERE v_dim_no IS NULL
    UNION ALL
    SELECT m.account_number, m.debit, m.credit, m.line_count FROM dimension_days m
  ),
  left_out AS (
    SELECT x.account_number, sum(x.debit) AS debit, sum(x.credit) AS credit, sum(x.line_count) AS line_count
    FROM left_out_lines x
    WHERE p_dimensions IS NULL OR x.dimensions @> p_dimensions
    GROUP BY x.account_number
  ),
  left_out_before_ib AS (
    SELECT x.account_number, sum(x.line_count) AS line_count
    FROM left_out_lines x
    JOIN ib_day b ON b.account_number = x.account_number
    WHERE x.entry_date < b.entry_date
    GROUP BY x.account_number
  ),
  ended_years AS (
    -- As on the line path: a day belongs to the year whose
    -- (previous_end, period_end] range holds it.
    SELECT fp.period_end,
           lag(fp.period_end) OVER (ORDER BY fp.period_end) AS previous_end
    FROM public.fiscal_periods fp
    WHERE fp.company_id = p_company_id
      AND fp.period_end < p_period_start
  ),
  history_days AS (
    -- The counted history's net debit per day (all of it, before any
    -- filter): the summary days less the left-out lines.
    SELECT h.entry_date, sum(h.net_debit) AS net_debit
    FROM (
      SELECT d.entry_date, d.debit - d.credit AS net_debit FROM class12_days d
      UNION ALL
      SELECT x.entry_date, x.credit - x.debit FROM left_out_lines x
    ) h
    GROUP BY h.entry_date
  ),
  virtual_closings AS (
    -- The line path's virtual closing lines, on the same sums.
    SELECT a.account_number,
           CASE WHEN y.net_debit < 0 THEN -y.net_debit ELSE 0 END AS debit,
           CASE WHEN y.net_debit > 0 THEN y.net_debit ELSE 0 END AS credit,
           y.period_end AS entry_date
    FROM (
      SELECT ey.period_end, sum(h.net_debit) AS net_debit
      FROM ended_years ey
      JOIN history_days h
        ON h.entry_date <= ey.period_end
       AND (ey.previous_end IS NULL OR h.entry_date > ey.previous_end)
      GROUP BY ey.period_end
      HAVING sum(h.net_debit) <> 0
    ) y
    CROSS JOIN (
      SELECT public.result_closing_account(c.entity_type) AS account_number
      FROM public.companies c
      WHERE c.id = p_company_id
    ) a
    WHERE a.account_number IS NOT NULL
  ),
  virtual_before_ib AS (
    SELECT v.account_number, count(*) AS line_count
    FROM virtual_closings v
    JOIN ib_day b ON b.account_number = v.account_number
    WHERE v.entry_date < b.entry_date
    GROUP BY v.account_number
  ),
  effective_ib AS (
    -- The earliest IB counts for an account with no counted line before it,
    -- a virtual closing included (decided before the filter, as on the line
    -- path).
    SELECT i.account_number, i.debit, i.credit
    FROM earliest_ib i
    LEFT JOIN account_days a ON a.account_number = i.account_number
    LEFT JOIN left_out_before_ib o ON o.account_number = i.account_number
    LEFT JOIN virtual_before_ib vb ON vb.account_number = i.account_number
    WHERE coalesce(a.before_ib, 0) - coalesce(o.line_count, 0) + coalesce(vb.line_count, 0) = 0
      AND (p_dimensions IS NULL OR i.dimensions @> p_dimensions)
  ),
  prior_lines AS (
    SELECT c.account_number,
           c.debit - coalesce(o.debit, 0) AS debit,
           c.credit - coalesce(o.credit, 0) AS credit
    FROM counted c
    LEFT JOIN left_out o ON o.account_number = c.account_number
    WHERE c.line_count - coalesce(o.line_count, 0) > 0
  )
  SELECT u.account_number, sum(u.debit)::numeric, sum(u.credit)::numeric
  FROM (
    SELECT p.account_number, p.debit, p.credit FROM prior_lines p
    UNION ALL
    SELECT e.account_number, e.debit, e.credit FROM effective_ib e
    UNION ALL
    -- Untagged, as on the line path: a filter never matches them.
    SELECT v.account_number, v.debit, v.credit FROM virtual_closings v WHERE p_dimensions IS NULL
  ) u
  GROUP BY u.account_number;
END;
$$;

REVOKE ALL ON FUNCTION public.compute_prior_opening_balances(uuid, date, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.compute_prior_opening_balances(uuid, date, jsonb) TO authenticated, service_role;

RESET lock_timeout;

NOTIFY pgrst, 'reload schema';
