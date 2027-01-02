-- What counts as a verifikat's underlag has one home, and it is read once.
--
-- verifikat_without_documents, list_verifikat_missing_underlag and
-- transactions_without_documents each spelled the rule out, as eight NOT
-- EXISTS. Postgres takes each for independent of the others and expects one
-- verifikat to be left after the first, so with the imported verifikat asked
-- for it compared every verifikat with every supplier invoice: the time grew
-- with the product of the two. And the everyday count read all of a
-- company's imported verifikat and its documents from the table.
--
-- verifikat_ids_with_underlag(company) now holds the rule, and a list is the
-- verifikat that need an underlag and are NOT IN it. Postgres answers that
-- from one hash table of the ids, whatever it expects of the company, and
-- makes the table when the first verifikat asks: a company with nothing to
-- ask about reads nothing more. The everyday reads are index-only
-- (20270102113517, 20270102113543).
--
-- The amounts a min_amount filters on are read from each verifikat's lines,
-- as before. When more than about a tenth of a ledger is asked about, which
-- only its imported verifikat can make it, those lookups, each in an index
-- without any order by company, cost more than the whole ledger's stored
-- sums (ledger_account_entries): then they are read in one pass instead. A
-- verifikat without complete stored sums is read from its lines.
--
-- No answer changes: the same verifikat, in the same order, with the same
-- amounts. Signatures, SECURITY DEFINER and grants are kept.
--
-- pg-test: tests/pg/verifikat-underlag-one-rule.pg.test.ts.

-- 1. The rule ---------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.verifikat_ids_with_underlag(p_company_id uuid)
RETURNS SETOF uuid
LANGUAGE plpgsql
STABLE
SET search_path TO ''
-- Every join here is between whole sets of one company's rows. A nested loop
-- would compare each row of one with each row of the other, and the planner
-- takes one when it expects the company to have a single row.
SET enable_nestloop TO off
-- The one plan is right for every company, so a connection makes it once.
SET plan_cache_mode TO force_generic_plan
AS $$
BEGIN
  RETURN QUERY
  WITH
  -- The company's documents on a verifikat, and whether each backs the one it
  -- is on. A superseded version does not satisfy BFL, and neither does a
  -- struck link (the document was attached to the wrong verifikat,
  -- enforce_document_link_strike) or an empty file (lib/core/documents/
  -- empty-file.ts; a file whose size was never recorded counts).
  documents AS MATERIALIZED (
    SELECT d.id, d.journal_entry_id,
      d.is_current_version AND d.link_struck_at IS NULL AND d.file_size_bytes IS DISTINCT FROM 0 AS backs
    FROM public.document_attachments d
    WHERE d.company_id = p_company_id
      AND d.journal_entry_id IS NOT NULL
  ),
  supplier_invoices AS MATERIALIZED (
    SELECT si.id, si.document_id, si.registration_journal_entry_id, si.payment_journal_entry_id
    FROM public.supplier_invoices si
    WHERE si.company_id = p_company_id
  ),
  -- The supplier invoices that hold an underlag. Their source document is
  -- ANCHORED (journal_entry_id set; only anchored documents sit behind the
  -- WORM deletion guards, so an unanchored one cannot legally back a posted
  -- verifikat and must keep the warning alive). Or their registration
  -- verifikat has a document that backs it: the invoice page's underlag list
  -- links its files there, leaving document_id NULL for an invoice registered
  -- without its file (lib/core/documents/payment-underlag.ts).
  supplier_invoices_with_document AS MATERIALIZED (
    SELECT si.id, si.registration_journal_entry_id, si.payment_journal_entry_id
    FROM supplier_invoices si
    JOIN documents d ON d.id = si.document_id
    UNION ALL
    SELECT si.id, si.registration_journal_entry_id, si.payment_journal_entry_id
    FROM supplier_invoices si
    WHERE si.registration_journal_entry_id IN (SELECT d.journal_entry_id FROM documents d WHERE d.backs)
  ),
  -- The company's ISSUED invoices: a draft or cancelled invoice is no
  -- document (outside those two statuses an invoice_number is required,
  -- migration 20260427150000). Mirrors NON_ISSUED_INVOICE_STATUSES
  -- (lib/bookkeeping/matchable-statuses.ts).
  issued_invoices AS MATERIALIZED (
    SELECT i.id, i.journal_entry_id
    FROM public.invoices i
    WHERE i.company_id = p_company_id
      AND i.status NOT IN ('draft', 'cancelled')
  )
  -- Its own document.
  SELECT d.journal_entry_id FROM documents d WHERE d.backs
  UNION ALL
  -- Waived ("Inget underlag krävs"), e.g. an internal transfer: the user
  -- decided that none is required.
  SELECT x.journal_entry_id
  FROM public.journal_entry_no_doc_required x
  WHERE x.company_id = p_company_id
  UNION ALL
  -- BFL 5 kap 7 §, hänvisning till underlag, supplier side: the registration
  -- and the payment of a supplier invoice that holds an underlag, whichever
  -- of them the document is on. Never the other way: a document on a payment
  -- (the bank's receipt) is not the invoice.
  SELECT s.registration_journal_entry_id
  FROM supplier_invoices_with_document s
  WHERE s.registration_journal_entry_id IS NOT NULL
  UNION ALL
  SELECT s.payment_journal_entry_id
  FROM supplier_invoices_with_document s
  WHERE s.payment_journal_entry_id IS NOT NULL
  UNION ALL
  -- Partial payments link through supplier_invoice_payments instead.
  SELECT sip.journal_entry_id
  FROM public.supplier_invoice_payments sip
  JOIN supplier_invoices_with_document s ON s.id = sip.supplier_invoice_id
  WHERE sip.company_id = p_company_id
    AND sip.journal_entry_id IS NOT NULL
  UNION ALL
  -- The same, customer side (#2298): a verifikat a register invoice points at
  -- is backed by it. The invoice Accounted issued IS the verifikation for the
  -- sale, and the payment row identifies the inbetalning. Both links are
  -- written on the invoice side, so an imported or manual verifikat keeps its
  -- own source_type and is found from here.
  SELECT i.journal_entry_id
  FROM issued_invoices i
  WHERE i.journal_entry_id IS NOT NULL
  UNION ALL
  SELECT ip.journal_entry_id
  FROM public.invoice_payments ip
  JOIN issued_invoices i ON i.id = ip.invoice_id
  WHERE ip.company_id = p_company_id
    AND ip.journal_entry_id IS NOT NULL
  UNION ALL
  -- A milersättning verifikat booked from the körjournal (bookMileagePeriod,
  -- lib/mileage/mileage-service.ts) has the trips it pays as its underlag
  -- (BFL 5 kap 7 § hänvisning; BFNAR 2013:2 punkt 5.13 and 5.14). A booked
  -- trip is frozen and cannot be unbooked or repointed while its verifikat
  -- stands (enforce_booked_mileage_trip_immutability, 20260807113215). A
  -- draft trip backs nothing.
  SELECT t.journal_entry_id
  FROM public.mileage_trips t
  WHERE t.company_id = p_company_id
    AND t.status = 'booked'
    AND t.journal_entry_id IS NOT NULL;
END;
$$;

COMMENT ON FUNCTION public.verifikat_ids_with_underlag(uuid) IS
  'The ids of the company''s verifikat that have an underlag: a document of their own, a waiver, or a hänvisning to a supplier invoice that holds one, an issued customer invoice or booked körjournal trips. The one SQL home of that rule (20270102113611); an id can come more than once. Ask it as id NOT IN (SELECT ...). Internal to the SECURITY DEFINER lists that read it: no API role may call it.';

REVOKE ALL ON FUNCTION public.verifikat_ids_with_underlag(uuid) FROM PUBLIC, anon, authenticated, service_role;

-- 2. The amounts, from the stored sums --------------------------------------

CREATE OR REPLACE FUNCTION public.verifikat_gross_from_stored_sums(
  p_company_id uuid,
  p_since date,
  p_until date,
  p_self_assessed text[]
)
RETURNS TABLE (journal_entry_id uuid, gross numeric)
LANGUAGE sql
STABLE
SET search_path TO ''
-- Page by page: each once, and the next ones fetched ahead. The index has the
-- sums by account, so following it comes back to nearly every page for each
-- account, and waits for the disk every time.
SET enable_indexscan TO off
AS $$
  SELECT a.journal_entry_id,
    CASE WHEN bool_and(a.debit IS NOT NULL AND a.credit IS NOT NULL) THEN
      sum(a.debit - CASE WHEN a.account_number = ANY (p_self_assessed) THEN a.debit + a.credit ELSE 0 END)
    END
  FROM public.ledger_account_entries a
  WHERE a.company_id = p_company_id
    AND a.fiscal_period_id = ANY (ARRAY(
      SELECT f.id
      FROM public.fiscal_periods f
      WHERE f.company_id = p_company_id
        AND f.period_start <= p_until
        AND f.period_end >= p_since
    ))
    AND a.entry_date >= p_since
    AND a.entry_date <= p_until
  GROUP BY a.journal_entry_id
$$;

COMMENT ON FUNCTION public.verifikat_gross_from_stored_sums(uuid, date, date, text[]) IS
  'Per verifikat of the company in the window, its debit total less the self-assessed output VAT legs on the accounts given, read from ledger_account_entries in one pass. NULL when a sum is not stored yet: read that verifikat from its lines. Internal to verifikat_without_documents: no API role may call it.';

REVOKE ALL ON FUNCTION public.verifikat_gross_from_stored_sums(uuid, date, date, text[]) FROM PUBLIC, anon, authenticated, service_role;

-- 3. verifikat_without_documents --------------------------------------------

CREATE OR REPLACE FUNCTION public.verifikat_without_documents(
  p_company_id uuid,
  p_since date DEFAULT NULL,
  p_min_amount numeric DEFAULT 0,
  p_limit integer DEFAULT 20,
  p_offset integer DEFAULT 0,
  p_until date DEFAULT NULL,
  p_include_imported boolean DEFAULT false
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO 'public'
-- Every scan here is one company's: starting parallel workers for them costs
-- more than they save.
SET max_parallel_workers_per_gather TO 0
-- The one plan is right for every company and filter, so a connection makes
-- it once: making it took longer than running it does for most companies.
SET plan_cache_mode TO force_generic_plan
AS $$
DECLARE
  v_jwt_role text := coalesce(nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role', '');
  v_limit integer := least(greatest(coalesce(p_limit, 20), 1), 100);
  v_offset integer := greatest(coalesce(p_offset, 0), 0);
  v_min numeric := greatest(coalesce(p_min_amount, 0), 0);
  v_since date := coalesce(p_since, '-infinity');
  v_until date := coalesce(p_until, 'infinity');
  v_imported boolean := coalesce(p_include_imported, false);
  -- Self-assessed output VAT (reverse charge 2614/2624/2634, import
  -- 2615/2625/2635; the output accounts of REVERSE_CHARGE_VAT_ACCOUNTS,
  -- lib/bookkeeping/vat-entries.ts).
  v_self_assessed CONSTANT text[] := ARRAY['2614', '2624', '2634', '2615', '2625', '2635'];
  v_sums_ready boolean;
  v_result jsonb;
BEGIN
  IF v_jwt_role IN ('anon', 'authenticated') THEN
    IF p_company_id IS NULL OR NOT EXISTS (
      SELECT 1 FROM public.user_company_ids() AS c(id) WHERE c.id = p_company_id
    ) THEN
      RETURN jsonb_build_object('ok', false, 'code', 'VERIFIKAT_WITHOUT_DOCUMENTS_FORBIDDEN');
    END IF;
  END IF;

  v_sums_ready := v_imported AND v_min > 0 AND public.ledger_account_days_ready(p_company_id);

  -- needs_doc: the company's posted verifikat in the window whose
  -- affärshändelse requires an underlag. Mirrors NEEDS_DOC_SOURCE_TYPES
  -- (lib/worklist/types.ts). An imported verifikat keeps its underlag where
  -- the earlier books were kept (underlagInEarlierSystem, same file): left
  -- out unless asked for. One of the two arms runs, each from its own index
  -- (idx_journal_entries_posted_own, idx_journal_entries_posted_needs_doc).
  WITH needs_doc AS MATERIALIZED (
    SELECT je.id, je.entry_date, je.voucher_number
    FROM journal_entries je
    WHERE NOT v_imported
      AND je.company_id = p_company_id
      AND je.status = 'posted'
      AND je.source_type IN (
        'manual',
        'bank_transaction',
        'supplier_invoice_registered',
        'supplier_invoice_paid',
        'supplier_invoice_cash_payment',
        'webshop_order',
        'inbox_item',
        'pos_daily_sales',
        'spend_item'
      )
      AND je.entry_date >= v_since
      AND je.entry_date <= v_until
    UNION ALL
    SELECT je.id, je.entry_date, je.voucher_number
    FROM journal_entries je
    WHERE v_imported
      AND je.company_id = p_company_id
      AND je.status = 'posted'
      AND je.source_type IN (
        'manual',
        'bank_transaction',
        'supplier_invoice_registered',
        'supplier_invoice_paid',
        'supplier_invoice_cash_payment',
        'import',
        'webshop_order',
        'inbox_item',
        'pos_daily_sales',
        'spend_item'
      )
      AND je.entry_date >= v_since
      AND je.entry_date <= v_until
  ),
  missing AS MATERIALIZED (
    SELECT n.id, n.entry_date, n.voucher_number
    FROM needs_doc n
    WHERE n.id NOT IN (SELECT b.id FROM public.verifikat_ids_with_underlag(p_company_id) AS b(id))
  ),
  -- Whether the amounts come from the stored sums. Read from disk, one pass
  -- over the ledger costs less than a lookup each when more than about one
  -- verifikat in ten is asked about. How many the ledger has is told by the
  -- voucher numbers used: counting them would be a pass of its own.
  pricing AS MATERIALIZED (
    SELECT v_sums_ready
      AND (SELECT count(*) FROM missing) * 10 > greatest(
        (SELECT count(*) FROM needs_doc),
        (SELECT sum(v.last_number)
         FROM voucher_sequences v
         JOIN fiscal_periods f ON f.id = v.fiscal_period_id
         WHERE v.company_id = p_company_id
           AND f.period_start <= v_until
           AND f.period_end >= v_since)
      ) AS by_sums
  ),
  -- The missing verifikat with their stored sums, grouped instead of joined:
  -- the planner has no join to misjudge. NULL where a sum is not stored.
  priced AS (
    SELECT x.id, max(x.entry_date) AS entry_date, max(x.voucher_number) AS voucher_number, sum(x.gross) AS stored_gross
    FROM (
      SELECT true AS missing, m.id, m.entry_date, m.voucher_number, NULL::numeric AS gross
      FROM missing m
      WHERE (SELECT pr.by_sums FROM pricing pr)
      UNION ALL
      SELECT false, g.journal_entry_id, NULL, NULL, g.gross
      FROM public.verifikat_gross_from_stored_sums(p_company_id, v_since, v_until, v_self_assessed) AS g
      WHERE (SELECT pr.by_sums FROM pricing pr)
    ) x
    GROUP BY x.id
    HAVING bool_or(x.missing)
  ),
  -- The verifikat whose gross amount is needed: with a min_amount, every
  -- missing one (the filter reads it); without, only the requested page,
  -- since every gross amount passes a zero minimum (they are floored at 0).
  scope AS (
    SELECT p.id, p.entry_date, p.voucher_number, p.stored_gross
    FROM priced p
    UNION ALL
    SELECT m.id, m.entry_date, m.voucher_number, NULL
    FROM missing m
    WHERE v_min > 0
      AND NOT (SELECT pr.by_sums FROM pricing pr)
    UNION ALL
    SELECT p.id, p.entry_date, p.voucher_number, NULL
    FROM (
      SELECT m.id, m.entry_date, m.voucher_number
      FROM missing m
      WHERE v_min = 0
      ORDER BY m.entry_date DESC, m.voucher_number DESC, m.id DESC
      LIMIT v_limit OFFSET v_offset
    ) p
  ),
  -- MATERIALIZED: folded into the filter below, the lines of a verifikat
  -- would be read once to compare its amount and once more to report it.
  candidates AS MATERIALIZED (
    SELECT
      s.id,
      s.voucher_number,
      s.entry_date,
      -- The debit total less every self-assessed output VAT leg. A credit
      -- leg is offset by a debit (2645, 2647, 2641, or the cost when the moms
      -- is not deductible) and a credit note's debit leg is a debit itself,
      -- so each leg inflates the total by its own amount. Floored at zero: a
      -- verifikat that only moves self-assessed moms moved no money.
      round(greatest(coalesce(s.stored_gross, (
        SELECT coalesce(sum(l.debit_amount), 0)
          - coalesce(sum(l.debit_amount + l.credit_amount) FILTER (WHERE l.account_number = ANY (v_self_assessed)), 0)
        FROM journal_entry_lines l
        WHERE l.journal_entry_id = s.id
      )), 0), 2) AS gross_amount
    FROM scope s
  ),
  -- min_amount filters on the same gross_amount the rows report: one
  -- definition, so the filter, total_count and the page cannot disagree.
  matching AS (
    SELECT * FROM candidates WHERE gross_amount >= v_min
  ),
  total AS (
    SELECT CASE WHEN v_min > 0 THEN (SELECT count(*) FROM matching)
                ELSE (SELECT count(*) FROM missing)
           END AS n
  ),
  page AS (
    SELECT * FROM matching
    ORDER BY entry_date DESC, voucher_number DESC, id DESC
    -- Without a min_amount the scope already is the page.
    LIMIT v_limit OFFSET CASE WHEN v_min > 0 THEN v_offset ELSE 0 END
  ),
  -- The rest of a page row comes from its verifikat, for the page alone.
  page_rows AS (
    SELECT p.id, je.voucher_series, p.voucher_number, p.entry_date, je.description, je.source_type, p.gross_amount
    FROM page p
    JOIN journal_entries je ON je.id = p.id
  )
  SELECT jsonb_build_object(
    'ok', true,
    'total_count', (SELECT n FROM total),
    'verifikat', coalesce(
      (SELECT jsonb_agg(
         jsonb_build_object(
           'journal_entry_id', p.id,
           'voucher_series', p.voucher_series,
           'voucher_number', p.voucher_number,
           'entry_date', p.entry_date,
           'description', p.description,
           'source_type', p.source_type,
           'gross_amount', p.gross_amount
         )
         ORDER BY p.entry_date DESC, p.voucher_number DESC, p.id DESC
       ) FROM page_rows p),
      '[]'::jsonb
    )
  )
  INTO v_result;

  RETURN v_result;
END;
$$;

REVOKE ALL ON FUNCTION public.verifikat_without_documents(uuid, date, numeric, integer, integer, date, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.verifikat_without_documents(uuid, date, numeric, integer, integer, date, boolean) TO authenticated, service_role;

-- 4. list_verifikat_missing_underlag ----------------------------------------

CREATE OR REPLACE FUNCTION public.list_verifikat_missing_underlag(
  p_company_id uuid,
  p_period_id uuid DEFAULT NULL,
  p_series text DEFAULT NULL,
  p_date_from date DEFAULT NULL,
  p_date_to date DEFAULT NULL,
  p_search_pattern text DEFAULT NULL,
  p_search_voucher_series text DEFAULT NULL,
  p_search_voucher_number integer DEFAULT NULL,
  p_order text[] DEFAULT NULL,
  p_limit integer DEFAULT 50,
  p_offset integer DEFAULT 0,
  p_include_imported boolean DEFAULT false
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_jwt_role text := coalesce(nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role', '');
  -- 1,000 = the most rows one list request carries (MAX_ROWS_PER_REQUEST).
  v_limit integer := least(greatest(coalesce(p_limit, 50), 1), 1000);
  v_offset integer := greatest(coalesce(p_offset, 0), 0);
  v_token text;
  v_fragment text;
  v_terms text[] := ARRAY[]::text[];
  v_with_amount boolean := false;
  v_order_sql text;
  v_ranked_sql text;
  v_result jsonb;
BEGIN
  IF v_jwt_role IN ('anon', 'authenticated') THEN
    IF p_company_id IS NULL OR NOT EXISTS (
      SELECT 1 FROM public.user_company_ids() AS c(id) WHERE c.id = p_company_id
    ) THEN
      RETURN jsonb_build_object('ok', false, 'code', 'LIST_VERIFIKAT_MISSING_UNDERLAG_FORBIDDEN');
    END IF;
  END IF;

  IF coalesce(array_length(p_order, 1), 0) > 8 THEN
    RETURN jsonb_build_object('ok', false, 'code', 'LIST_VERIFIKAT_MISSING_UNDERLAG_INVALID_ORDER');
  END IF;

  FOREACH v_token IN ARRAY coalesce(p_order, ARRAY[]::text[]) LOOP
    v_fragment := CASE v_token
      WHEN 'entry_date.asc' THEN 'entry_date ASC'
      WHEN 'entry_date.desc' THEN 'entry_date DESC'
      WHEN 'voucher_series.asc' THEN 'voucher_series ASC'
      WHEN 'voucher_series.desc' THEN 'voucher_series DESC'
      WHEN 'voucher_number.asc' THEN 'voucher_number ASC'
      WHEN 'voucher_number.desc' THEN 'voucher_number DESC'
      WHEN 'description.asc' THEN 'description ASC'
      WHEN 'description.desc' THEN 'description DESC'
      WHEN 'display_amount.asc' THEN 'display_amount ASC'
      WHEN 'display_amount.desc' THEN 'display_amount DESC'
      WHEN 'id.asc' THEN 'id ASC'
      WHEN 'id.desc' THEN 'id DESC'
    END;
    IF v_fragment IS NULL THEN
      RETURN jsonb_build_object('ok', false, 'code', 'LIST_VERIFIKAT_MISSING_UNDERLAG_INVALID_ORDER');
    END IF;
    v_terms := v_terms || v_fragment;
    IF v_token LIKE 'display_amount.%' THEN
      v_with_amount := true;
    END IF;
  END LOOP;
  -- A total order whatever the caller sent: ids are unique.
  v_order_sql := array_to_string(v_terms || 'id ASC'::text, ', ');

  -- The amount the Belopp column shows, only when the sort asks for it: for
  -- the whole missing set in one statement, not one call per verifikat. Both
  -- texts are constants; no caller text reaches the statement.
  v_ranked_sql := CASE
    WHEN v_with_amount THEN
      'SELECT m.*, a.display_amount FROM missing m '
      || 'LEFT JOIN public.verifikat_display_amounts($1, ARRAY(SELECT mm.id FROM missing mm)) a '
      || 'ON a.journal_entry_id = m.id'
    ELSE
      'SELECT m.*, NULL::numeric AS display_amount FROM missing m'
  END;

  EXECUTE format($sql$
    WITH missing AS MATERIALIZED (
      SELECT
        je.id,
        je.entry_date,
        je.voucher_series,
        je.voucher_number,
        je.description
      FROM public.journal_entries je
      WHERE je.company_id = $1
        AND je.status = 'posted'
        -- Only source types whose affärshändelse requires an underlag.
        -- Mirrors NEEDS_DOC_SOURCE_TYPES (lib/worklist/types.ts).
        AND je.source_type IN (
          'manual',
          'bank_transaction',
          'supplier_invoice_registered',
          'supplier_invoice_paid',
          'supplier_invoice_cash_payment',
          'import',
          'webshop_order',
          'inbox_item',
          'pos_daily_sales',
          'spend_item'
        )
        -- An imported verifikat keeps its underlag where the earlier books
        -- were kept: left out unless asked for (p_include_imported).
        AND ($11::boolean OR je.source_type <> 'import')
        AND je.id NOT IN (SELECT b.id FROM public.verifikat_ids_with_underlag($1) AS b(id))
        -- The list's filters.
        AND ($2::uuid IS NULL OR je.fiscal_period_id = $2)
        AND ($3::text IS NULL OR je.voucher_series = $3)
        AND ($4::date IS NULL OR je.entry_date >= $4)
        AND ($5::date IS NULL OR je.entry_date <= $5)
        -- Same search as the direct list query: the description, and a
        -- voucher-label needle ("A209") also matches series + number.
        AND (
          $6::text IS NULL
          OR je.description ILIKE $6
          OR ($7::text IS NOT NULL AND je.voucher_series = $7 AND je.voucher_number = $8)
        )
    ),
    ranked AS (
      %2$s
    ),
    page AS (
      SELECT * FROM ranked
      ORDER BY %1$s
      LIMIT $9 OFFSET $10
    )
    SELECT jsonb_build_object(
      'ok', true,
      'total_count', (SELECT count(*) FROM missing),
      'ids', coalesce((SELECT jsonb_agg(id ORDER BY %1$s) FROM page), '[]'::jsonb)
    )
  $sql$, v_order_sql, v_ranked_sql)
  INTO v_result
  USING
    p_company_id,
    p_period_id,
    p_series,
    p_date_from,
    p_date_to,
    p_search_pattern,
    p_search_voucher_series,
    p_search_voucher_number,
    v_limit,
    v_offset,
    coalesce(p_include_imported, false);

  RETURN v_result;
END;
$$;

REVOKE ALL ON FUNCTION public.list_verifikat_missing_underlag(uuid, uuid, text, date, date, text, text, integer, text[], integer, integer, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.list_verifikat_missing_underlag(uuid, uuid, text, date, date, text, text, integer, text[], integer, integer, boolean) TO authenticated, service_role;

-- 5. transactions_without_documents -----------------------------------------

CREATE OR REPLACE FUNCTION public.transactions_without_documents(
  p_company_id uuid,
  p_since date DEFAULT NULL,
  p_limit integer DEFAULT 20,
  p_offset integer DEFAULT 0,
  p_include_imported boolean DEFAULT false
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  v_jwt_role text := coalesce(nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role', '');
  v_limit integer := least(greatest(coalesce(p_limit, 20), 1), 100);
  v_offset integer := greatest(coalesce(p_offset, 0), 0);
  v_result jsonb;
BEGIN
  IF v_jwt_role IN ('anon', 'authenticated') THEN
    IF p_company_id IS NULL OR NOT EXISTS (
      SELECT 1 FROM public.user_company_ids() AS c(id) WHERE c.id = p_company_id
    ) THEN
      RETURN jsonb_build_object('ok', false, 'code', 'TRANSACTIONS_WITHOUT_DOCUMENTS_FORBIDDEN');
    END IF;
  END IF;

  WITH candidates AS (
    SELECT
      t.id,
      t.date,
      t.description,
      t.amount,
      t.currency,
      t.merchant_name,
      t.reference,
      t.is_business,
      t.category,
      t.journal_entry_id,
      t.cash_account_id,
      ca.ledger_account AS cash_account_ledger
    FROM transactions t
    JOIN journal_entries je ON je.id = t.journal_entry_id
    LEFT JOIN cash_accounts ca
      ON ca.id = t.cash_account_id
     AND ca.company_id = t.company_id
    WHERE t.company_id = p_company_id
      AND je.status = 'posted'
      -- The bank-driven subset of verifikat_without_documents, on the same
      -- rule (verifikat_ids_with_underlag), never transactions.document_id.
      AND je.source_type IN (
        'manual',
        'bank_transaction',
        'supplier_invoice_registered',
        'supplier_invoice_paid',
        'supplier_invoice_cash_payment',
        'import',
        'inbox_item'
      )
      -- An imported verifikat keeps its underlag where the earlier books
      -- were kept: left out unless asked for (p_include_imported).
      AND (p_include_imported OR je.source_type <> 'import')
      AND je.id NOT IN (SELECT b.id FROM public.verifikat_ids_with_underlag(p_company_id) AS b(id))
      AND (p_since IS NULL OR t.date >= p_since)
  ),
  total AS (
    SELECT count(*) AS n FROM candidates
  ),
  page AS (
    SELECT * FROM candidates
    ORDER BY date DESC, id DESC
    LIMIT v_limit OFFSET v_offset
  )
  SELECT jsonb_build_object(
    'ok', true,
    'total_count', (SELECT n FROM total),
    'transactions', coalesce(
      (SELECT jsonb_agg(
         jsonb_build_object(
           'id', p.id,
           'transaction_id', p.id,
           'date', p.date,
           'description', p.description,
           'amount', p.amount,
           'currency', p.currency,
           'merchant_name', p.merchant_name,
           'reference', p.reference,
           'is_business', p.is_business,
           'category', p.category,
           'journal_entry_id', p.journal_entry_id,
           'cash_account_id', p.cash_account_id,
           'cash_account_ledger', p.cash_account_ledger
         )
         ORDER BY p.date DESC, p.id DESC
       ) FROM page p),
      '[]'::jsonb
    )
  )
  INTO v_result;

  RETURN v_result;
END;
$$;

REVOKE ALL ON FUNCTION public.transactions_without_documents(uuid, date, integer, integer, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.transactions_without_documents(uuid, date, integer, integer, boolean) TO authenticated, service_role;
