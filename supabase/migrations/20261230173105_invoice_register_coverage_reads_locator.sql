-- get_invoice_register_coverage: the books are asked through the locator, not
-- by walking every verifikat before the boundary.
--
-- What happened. The probe for a customer invoice outside the register reads
-- every posted verifikat before the boundary and looks for a receivable line
-- on each. It stops at the first hit, so a company with none pays for all of
-- them: one random page of journal_entry_lines per verifikat. For a company
-- with an empty register, years of imported verifikat and no customer
-- receivable that passes the statement timeout on a cold cache, and the page
-- then says nothing about invoices outside the register.
--
-- What changes. Once the company's ledger summaries are built
-- (ledger_account_days_ready), the locator (ledger_account_entries, one row
-- per posted or reversed verifikat and account, with the sum of the
-- verifikat's debits there) names the verifikat with a line on the receivable
-- accounts before the boundary. A verifikat with one line on the account and
-- no debit there cannot match and is left out; one with several lines on it,
-- or whose sum is not filled in, is always read. The verifikat left are asked
-- for the same conditions as before, word for word. A company without such a
-- line costs one index probe per fiscal year. A company whose summaries are
-- not built keeps the read it had.
--
-- The candidates' verifikat are looked up as company_id = the company and id
-- BETWEEN the id AND the id: the same single row as id = the id, but found
-- through the company's own part of the (company_id, id) index. By id alone
-- the planner takes the primary key, where each random id is a page of its
-- own; for a company whose whole import was undone (every candidate reversed)
-- that is thousands of pages. The other conditions are asked of the row found
-- (OFFSET 0 keeps them out of the lookup): with the date among them the
-- planner can read the company's whole date range once per candidate.
--
-- The boundary walk, the answer, SECURITY INVOKER and the grants are
-- unchanged (CREATE OR REPLACE keeps grants and comment). The rest of the
-- body is copied from 20261110100000, the latest migration that defines the
-- function.
--
-- pg-test: tests/pg/reskontra-population-rpc.pg.test.ts

CREATE OR REPLACE FUNCTION public.get_invoice_register_coverage(
  p_company_id uuid,
  p_ar_accounts text[],
  p_engine_source_types text[],
  p_today date,
  p_fiscal_period_id uuid DEFAULT NULL
)
RETURNS json
LANGUAGE plpgsql
STABLE
SET search_path TO ''
AS $$
DECLARE
  v_covers_from date;
  v_has_pre boolean := false;
  v_in_period boolean := false;
BEGIN
  -- Walk the register by date and stop at the first invoice not registered
  -- from the books, so the line check runs for a handful of invoices instead
  -- of all of them (OFFSET 0 keeps it out of the sorted scan). No such
  -- invoice, or none at all: complete from no date yet, so the boundary is
  -- p_today.
  SELECT d.invoice_date INTO v_covers_from
  FROM (
    SELECT i.id, i.invoice_date, i.journal_entry_id
    FROM public.invoices i
    WHERE i.company_id = p_company_id
      AND i.status <> 'draft'
      AND i.document_type = 'invoice'
    ORDER BY i.invoice_date
    OFFSET 0
  ) d
  WHERE d.journal_entry_id IS NULL
     OR EXISTS (SELECT 1 FROM public.invoice_items it WHERE it.invoice_id = d.id)
  LIMIT 1;

  v_covers_from := coalesce(v_covers_from, p_today);

  IF public.ledger_account_days_ready(p_company_id) THEN
    SELECT EXISTS (
      SELECT 1
      FROM (
        -- OFFSET 0 keeps the locator read first: one index range per fiscal
        -- year and account.
        SELECT x.journal_entry_id
        FROM public.fiscal_periods fp
        JOIN public.ledger_account_entries x
          ON x.company_id = fp.company_id
         AND x.fiscal_period_id = fp.id
        WHERE fp.company_id = p_company_id
          AND x.account_number = ANY (p_ar_accounts)
          AND x.entry_date < v_covers_from
          AND (x.debit > 0 OR x.debit IS NULL OR x.line_count > 1)
        OFFSET 0
      ) c
      CROSS JOIN LATERAL (
        SELECT j.id, j.status, j.entry_date, j.source_type
        FROM public.journal_entries j
        WHERE j.company_id = p_company_id
          AND j.id BETWEEN c.journal_entry_id AND c.journal_entry_id
        OFFSET 0
      ) e
      WHERE e.status = 'posted'
        AND e.entry_date < v_covers_from
        AND NOT (e.source_type = ANY (p_engine_source_types))
        AND EXISTS (
          SELECT 1
          FROM public.journal_entry_lines l
          WHERE l.journal_entry_id = e.id
            AND l.account_number = ANY (p_ar_accounts)
            AND l.debit_amount > 0
        )
    ) INTO v_has_pre;

    IF v_has_pre AND p_fiscal_period_id IS NOT NULL THEN
      SELECT EXISTS (
        SELECT 1
        FROM (
          SELECT x.journal_entry_id
          FROM public.ledger_account_entries x
          WHERE x.company_id = p_company_id
            AND x.fiscal_period_id = p_fiscal_period_id
            AND x.account_number = ANY (p_ar_accounts)
            AND x.entry_date < v_covers_from
            AND (x.debit > 0 OR x.debit IS NULL OR x.line_count > 1)
          OFFSET 0
        ) c
        CROSS JOIN LATERAL (
          SELECT j.id, j.status, j.entry_date, j.source_type, j.fiscal_period_id
          FROM public.journal_entries j
          WHERE j.company_id = p_company_id
            AND j.id BETWEEN c.journal_entry_id AND c.journal_entry_id
          OFFSET 0
        ) e
        WHERE e.fiscal_period_id = p_fiscal_period_id
          AND e.status = 'posted'
          AND e.entry_date < v_covers_from
          AND NOT (e.source_type = ANY (p_engine_source_types))
          AND EXISTS (
            SELECT 1
            FROM public.journal_entry_lines l
            WHERE l.journal_entry_id = e.id
              AND l.account_number = ANY (p_ar_accounts)
              AND l.debit_amount > 0
          )
      ) INTO v_in_period;
    END IF;
  ELSE
    SELECT EXISTS (
      SELECT 1
      FROM public.journal_entries e
      WHERE e.company_id = p_company_id
        AND e.status = 'posted'
        AND e.entry_date < v_covers_from
        AND NOT (e.source_type = ANY (p_engine_source_types))
        AND EXISTS (
          SELECT 1
          FROM public.journal_entry_lines l
          WHERE l.journal_entry_id = e.id
            AND l.account_number = ANY (p_ar_accounts)
            AND l.debit_amount > 0
        )
    ) INTO v_has_pre;

    IF v_has_pre AND p_fiscal_period_id IS NOT NULL THEN
      SELECT EXISTS (
        SELECT 1
        FROM public.journal_entries e
        WHERE e.company_id = p_company_id
          AND e.fiscal_period_id = p_fiscal_period_id
          AND e.status = 'posted'
          AND e.entry_date < v_covers_from
          AND NOT (e.source_type = ANY (p_engine_source_types))
          AND EXISTS (
            SELECT 1
            FROM public.journal_entry_lines l
            WHERE l.journal_entry_id = e.id
              AND l.account_number = ANY (p_ar_accounts)
              AND l.debit_amount > 0
          )
      ) INTO v_in_period;
    END IF;
  END IF;

  RETURN json_build_object(
    'covers_from', v_covers_from,
    'has_pre_register_invoices', v_has_pre,
    'pre_register_in_period', v_in_period
  );
END;
$$;

NOTIFY pgrst, 'reload schema';
