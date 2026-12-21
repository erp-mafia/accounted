-- get_ledger_usage_stats: the window's verifikat lines are read once.
--
-- The agent briefing (gnubok_get_agent_briefing) and the
-- Accounted://ledger/context resource call this function, and for a company
-- with a large imported ledger it ran into the statement timeout, so the
-- briefing went out without the company's booking patterns.
--
-- The cause was the two reads of journal_entry_lines. account_usage read the
-- lines of every posted verifikat in the window, and
-- imported_counterparty_patterns read the lines of the imported ones again.
-- The two reads went through two different indexes
-- (idx_journal_entry_lines_entry_account and idx_journal_entry_lines_entry_id),
-- and a verifikat's lines sit wherever its random uuid falls in each index, so
-- on a cold cache every verifikat in the window cost a random page read in
-- each index. With warm caches the function takes under a second for the
-- same companies; cold, the page reads alone passed the timeout.
--
-- Now one MATERIALIZED CTE, window_lines, reads each of the window's posted
-- lines once, and both sections aggregate it:
--   * an imported verifikat's lines with their amounts, through
--     idx_journal_entry_lines_entry_id and the table, as the import section
--     read them before;
--   * any other verifikat's account numbers alone, from
--     idx_journal_entry_lines_entry_account without the table, as
--     account_usage read them before (the import section never reads these).
-- The rows, filters and expressions are the same as before:
--   * account_usage: posted, not storno, entry_date in the window: both
--     halves together (source_type is NOT NULL, so 'import' and the rest
--     are every row);
--   * imported_counterparty_patterns: the import half (an import is never a
--     storno, so the storno filter removes none of them).
-- counterparty_patterns, supplier_patterns, vat_treatments_used and
-- median_booking_lag_days are unchanged. No new index: both halves use an
-- existing one.
--
-- The rest of the body is the 20261109090100 definition, unchanged, and so is
-- imported_voucher_counterparty (not restated here). Same signature, language,
-- volatility, SECURITY INVOKER and search_path; the grants are restated as the
-- last definition did. Function only, no data change.
--
-- pg-test: tests/pg/ledger-usage-stats-one-pass.pg.test.ts (the 20261109090100
-- body and this one side by side on generated books);
-- tests/pg/ledger-usage-stats-rpc.pg.test.ts (the sections' behaviour).

CREATE OR REPLACE FUNCTION public.get_ledger_usage_stats(
  p_company_id uuid,
  p_from_date date
)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path TO 'public'
AS $$
  -- The window's posted lines, read once (20261221093000): account_usage and
  -- imported_counterparty_patterns both aggregate these rows. Two separate
  -- reads went through two different line indexes, and on a cold cache each
  -- costs one random page per verifikat; the second read now comes from here.
  -- The window's posted lines, read once (20261221093000): account_usage and
  -- imported_counterparty_patterns both aggregate these rows, where each read
  -- the lines itself before. A verifikat's lines sit wherever its random uuid
  -- falls in a line index, so on a cold cache every verifikat read costs a
  -- random page. Each line is now read once, by the cheapest path its section
  -- needs: an imported verifikat's lines with their amounts (the import
  -- section sums them), any other verifikat's account numbers alone, which
  -- idx_journal_entry_lines_entry_account answers without the table.
  WITH window_lines AS MATERIALIZED (
    SELECT
      je.id AS journal_entry_id,
      je.entry_date,
      je.source_type,
      NULL::text AS description,
      l.account_number,
      NULL::numeric AS debit_amount,
      NULL::numeric AS credit_amount
    FROM public.journal_entries je
    JOIN public.journal_entry_lines l ON l.journal_entry_id = je.id
    WHERE je.company_id = p_company_id
      AND je.status = 'posted'
      -- Stornos annul: counting their swapped lines re-inflates the
      -- account the correction moved away from. Corrections stay.
      AND je.source_type <> 'storno'
      AND je.source_type <> 'import'
      AND je.entry_date >= p_from_date
    UNION ALL
    SELECT
      je.id,
      je.entry_date,
      je.source_type,
      je.description,
      l.account_number,
      l.debit_amount,
      l.credit_amount
    FROM public.journal_entries je
    JOIN public.journal_entry_lines l ON l.journal_entry_id = je.id
    WHERE je.company_id = p_company_id
      AND je.status = 'posted'
      AND je.source_type = 'import'
      AND je.entry_date >= p_from_date
  )
  SELECT jsonb_build_object(
    'account_usage',
    (
      SELECT coalesce(
        jsonb_agg(
          jsonb_build_object(
            'account_number', au.account_number,
            'account_name', au.account_name,
            'postings', au.postings,
            'last_used', au.last_used
          )
          ORDER BY au.postings DESC, au.account_number
        ),
        '[]'::jsonb
      )
      FROM (
        SELECT
          l.account_number,
          max(coa.account_name) AS account_name,
          count(*)::bigint AS postings,
          max(l.entry_date) AS last_used
        FROM window_lines l
        LEFT JOIN public.chart_of_accounts coa
          ON coa.company_id = p_company_id
         AND coa.account_number = l.account_number
        GROUP BY l.account_number
        ORDER BY count(*) DESC, l.account_number
        LIMIT 20
      ) au
    ),
    'counterparty_patterns',
    (
      -- The counterparty is read off the same text the counterparty
      -- templates learn from and match on (counterparty-templates.ts):
      -- the merchant name, else the bank's original description, else the
      -- description. Most bank feeds carry no merchant name, so keying on it
      -- alone left those companies without a single pattern.
      WITH booked AS (
        SELECT
          coalesce(nullif(t.merchant_name, ''), nullif(t.original_description, ''), t.description) AS raw_name,
          t.category,
          t.journal_entry_id,
          t.date
        FROM public.transactions t
        JOIN public.journal_entries je ON je.id = t.journal_entry_id
        WHERE t.company_id = p_company_id
          AND t.journal_entry_id IS NOT NULL
          AND je.status = 'posted'
          -- Defensive: no code path should link a transaction to a storno
          -- (correctEntry relinks to the correction, reverseEntry unlinks),
          -- but legacy rows may predate the unlink behavior. Corrections are
          -- deliberately NOT excluded: they are the live booking.
          AND je.source_type <> 'storno'
          AND t.date >= p_from_date
      ),
      keyed AS (
        -- As the templates: a text that only says how it was paid ("INTERNET
        -- BET 4", "Insättning") names no one (grant_names_counterparty, the
        -- mirror of namesCounterparty), and a key shorter than two characters
        -- (an all-digit or reference-only label) is no identity. The key is
        -- normalize_counterparty_key, the categorization_templates key.
        SELECT n.counterparty_key, b.raw_name, b.category, b.journal_entry_id, b.date
        FROM booked b
        CROSS JOIN LATERAL (SELECT public.normalize_counterparty_key(b.raw_name) AS counterparty_key) n
        WHERE public.grant_names_counterparty(b.raw_name)
          AND char_length(n.counterparty_key) >= 2
      ),
      totals AS (
        SELECT
          counterparty_key,
          -- A bank's own text can run to 255 characters; 60 keeps the
          -- briefing payload in budget (no merchant name is that long).
          left(mode() WITHIN GROUP (ORDER BY raw_name), 60) AS display_name,
          count(*)::bigint AS occurrences,
          max(date) AS last_booked
        FROM keyed
        GROUP BY counterparty_key
      ),
      dominant_category AS (
        SELECT DISTINCT ON (counterparty_key)
          counterparty_key,
          category,
          cnt
        FROM (
          SELECT counterparty_key, category, count(*)::bigint AS cnt
          FROM keyed
          WHERE category IS NOT NULL AND category <> 'uncategorized'
          GROUP BY counterparty_key, category
        ) c
        ORDER BY counterparty_key, cnt DESC, category
      ),
      dominant_account AS (
        SELECT DISTINCT ON (counterparty_key)
          counterparty_key,
          account_number
        FROM (
          SELECT b.counterparty_key, l.account_number, count(*)::bigint AS cnt
          FROM keyed b
          JOIN public.journal_entry_lines l ON l.journal_entry_id = b.journal_entry_id
          WHERE l.account_number NOT LIKE '19%'
            AND NOT EXISTS (SELECT 1 FROM public.cash_accounts ca
              WHERE ca.company_id = p_company_id AND ca.kind = 'card' AND ca.ledger_account = l.account_number)
            -- Exclude VAT accounts (26xx): on a reverse-charge purchase the
            -- expense, 2645 and 2614 lines tie, and the account_number
            -- tiebreak would otherwise pick the low VAT number over the
            -- expense. 26xx is always moms, never the informative contra.
            AND l.account_number NOT LIKE '26%'
          GROUP BY b.counterparty_key, l.account_number
        ) a
        ORDER BY counterparty_key, cnt DESC, account_number
      )
      SELECT coalesce(
        jsonb_agg(
          jsonb_build_object(
            'counterparty', t.display_name,
            'counterparty_key', t.counterparty_key,
            'occurrences', t.occurrences,
            'last_booked', t.last_booked,
            'dominant_category', dc.category,
            'dominant_category_count', coalesce(dc.cnt, 0),
            'dominant_account_number', da.account_number
          )
          ORDER BY t.occurrences DESC, t.display_name
        ),
        '[]'::jsonb
      )
      FROM (
        SELECT * FROM totals ORDER BY occurrences DESC, display_name LIMIT 25
      ) t
      LEFT JOIN dominant_category dc ON dc.counterparty_key = t.counterparty_key
      LEFT JOIN dominant_account da ON da.counterparty_key = t.counterparty_key
    ),
    'supplier_patterns',
    (
      -- AP-side booking patterns: bank-transaction patterns only see bank
      -- rows, so an invoice-heavy company would be half blind without this.
      -- Supplier identity here is exact (FK), no
      -- normalization needed.
      WITH sinv AS (
        SELECT si.id, si.supplier_id, s.name AS supplier_name,
               si.invoice_date, si.vat_treatment
        FROM public.supplier_invoices si
        JOIN public.suppliers s ON s.id = si.supplier_id
        WHERE si.company_id = p_company_id
          AND si.invoice_date >= p_from_date
          -- Reversed bookings and credited invoices are undone business;
          -- credit notes repeat their original's accounts with flipped sign.
          AND si.status NOT IN ('reversed', 'credited')
          AND si.is_credit_note = false
      ),
      totals AS (
        SELECT
          supplier_id,
          max(supplier_name) AS supplier_name,
          count(*)::bigint AS invoices,
          max(invoice_date) AS last_invoice,
          mode() WITHIN GROUP (ORDER BY vat_treatment) AS dominant_vat
        FROM sinv
        GROUP BY supplier_id
      ),
      dominant_account AS (
        -- Invoices (not lines) touching each account, so a many-line invoice
        -- does not outvote ten single-line ones.
        SELECT DISTINCT ON (supplier_id)
          supplier_id,
          account_number,
          cnt
        FROM (
          SELECT v.supplier_id, i.account_number, count(DISTINCT v.id)::bigint AS cnt
          FROM sinv v
          JOIN public.supplier_invoice_items i ON i.supplier_invoice_id = v.id
          -- The invoice's kontering only. Rows on 26xx (moms), 244x (the
          -- skuld), 19xx (bank) and 3740 (öresavrundning) are legal rows,
          -- booked as they stand (20260928150100), but they recur on every
          -- invoice whatever it bought: counted, a 2641 row ties with the
          -- cost row and wins the account_number tiebreak (crm#1310).
          WHERE i.account_number NOT LIKE '19%'
            AND NOT EXISTS (SELECT 1 FROM public.cash_accounts ca
              WHERE ca.company_id = p_company_id AND ca.kind = 'card' AND ca.ledger_account = i.account_number)
            AND i.account_number NOT LIKE '244%'
            AND i.account_number NOT LIKE '26%'
            AND i.account_number <> '3740'
          GROUP BY v.supplier_id, i.account_number
        ) a
        ORDER BY supplier_id, cnt DESC, account_number
      )
      SELECT coalesce(
        jsonb_agg(
          jsonb_build_object(
            'supplier', t.supplier_name,
            'invoices', t.invoices,
            'last_invoice', t.last_invoice,
            'vat_treatment', t.dominant_vat,
            'dominant_account_number', da.account_number,
            'dominant_account_count', coalesce(da.cnt, 0)
          )
          ORDER BY t.invoices DESC, t.supplier_name
        ),
        '[]'::jsonb
      )
      FROM (
        SELECT * FROM totals ORDER BY invoices DESC, supplier_name LIMIT 15
      ) t
      LEFT JOIN dominant_account da ON da.supplier_id = t.supplier_id
    ),
    'imported_counterparty_patterns',
    (
      -- Imported verifikat as a second basis (header of 20261109090100).
      -- Counts only: ledger-context.ts applies the floors.
      WITH cards AS (
        SELECT coalesce(array_agg(ca.ledger_account), '{}'::text[]) AS accounts
        FROM public.cash_accounts ca
        WHERE ca.company_id = p_company_id
          AND ca.kind = 'card'
      ),
      vouchers AS MATERIALIZED (
        -- One pass over the lines: how the verifikat settles, its booking
        -- accounts (not money, reskontra, moms or öresavrundning) and its
        -- moms legs.
        SELECT
          l.journal_entry_id AS id,
          l.entry_date,
          l.description,
          CASE
            WHEN bool_or(l.account_number LIKE '244%') THEN 'payable'
            WHEN bool_or(l.account_number LIKE '151%') THEN 'receivable'
            ELSE 'bank'
          END AS settled_via,
          array_agg(DISTINCT l.account_number) FILTER (
            WHERE l.account_number NOT LIKE '19%'
              AND l.account_number <> ALL (c.accounts)
              AND l.account_number NOT LIKE '244%'
              AND l.account_number NOT LIKE '151%'
              AND l.account_number NOT LIKE '26%'
              AND l.account_number <> '3740'
          ) AS booking_accounts,
          abs(sum(l.debit_amount - l.credit_amount) FILTER (
            WHERE l.account_number NOT LIKE '19%'
              AND l.account_number <> ALL (c.accounts)
              AND l.account_number NOT LIKE '244%'
              AND l.account_number NOT LIKE '151%'
              AND l.account_number NOT LIKE '26%'
              AND l.account_number <> '3740'
          )) AS booking_net,
          abs(sum(l.debit_amount - l.credit_amount) FILTER (
            WHERE l.account_number IN ('2640', '2641')
          )) AS input_vat,
          array_agg(DISTINCT CASE
            WHEN l.account_number IN ('2610', '2611', '2612', '2613', '2616') THEN 'standard_25'
            WHEN l.account_number IN ('2620', '2621', '2622', '2623', '2626') THEN 'reduced_12'
            ELSE 'reduced_6'
          END) FILTER (
            WHERE l.account_number IN ('2610', '2611', '2612', '2613', '2616',
                                       '2620', '2621', '2622', '2623', '2626',
                                       '2630', '2631', '2632', '2633', '2636')
          ) AS output_rates,
          bool_or(l.account_number = '2647') AS reverse_charge_domestic,
          bool_or(l.account_number = '2645') AS reverse_charge_abroad,
          -- Import legs, the clearing account and anything else in 26xx:
          -- the rate cannot be read off them.
          bool_or(l.account_number LIKE '26%' AND l.account_number NOT IN (
            '2610', '2611', '2612', '2613', '2616',
            '2620', '2621', '2622', '2623', '2626',
            '2630', '2631', '2632', '2633', '2636',
            '2614', '2624', '2634', '2640', '2641', '2645', '2647'
          )) AS other_vat
        FROM window_lines l
        CROSS JOIN cards c
        WHERE l.source_type = 'import'
        GROUP BY l.journal_entry_id, l.entry_date, l.description
        -- Settled through money or through reskontra, not both (a payment)
        -- and not neither (an accrual, depreciation, the VAT transfer).
        HAVING bool_or(l.account_number LIKE '19%' OR l.account_number = ANY (c.accounts))
           <> bool_or(l.account_number LIKE '244%' OR l.account_number LIKE '151%')
      ),
      named AS MATERIALIZED (
        SELECT
          v.id,
          v.entry_date,
          v.settled_via,
          v.booking_accounts,
          public.imported_voucher_counterparty(v.description) AS raw_name,
          CASE
            WHEN v.reverse_charge_domestic THEN 'reverse_charge_domestic'
            WHEN v.reverse_charge_abroad THEN 'reverse_charge'
            WHEN v.other_vat THEN NULL
            WHEN cardinality(v.output_rates) = 1 AND v.input_vat IS NULL THEN v.output_rates[1]
            WHEN v.output_rates IS NULL AND v.input_vat > 0 AND v.booking_net > 0 THEN
              CASE
                WHEN abs(v.input_vat / v.booking_net - 0.25) <= 0.015 THEN 'standard_25'
                WHEN abs(v.input_vat / v.booking_net - 0.12) <= 0.015 THEN 'reduced_12'
                WHEN abs(v.input_vat / v.booking_net - 0.06) <= 0.015 THEN 'reduced_6'
              END
          END AS vat_treatment
        FROM vouchers v
        WHERE v.booking_accounts IS NOT NULL
      ),
      names AS MATERIALIZED (
        -- Keyed once per distinct name: a counterparty's name repeats on all
        -- its verifikat once the wrapper and number are gone, and the key
        -- function is the expensive step.
        SELECT d.raw_name, public.normalize_counterparty_key(d.raw_name) AS counterparty_key
        FROM (SELECT DISTINCT raw_name FROM named WHERE raw_name IS NOT NULL) d
        WHERE public.grant_names_counterparty(d.raw_name)
      ),
      keyed AS (
        SELECT n.*, k.counterparty_key
        FROM named n
        JOIN names k ON k.raw_name = n.raw_name
        WHERE char_length(k.counterparty_key) >= 2
      ),
      booking AS (
        SELECT k.counterparty_key, a.account_number, k.vat_treatment
        FROM keyed k
        CROSS JOIN LATERAL unnest(k.booking_accounts) AS a(account_number)
      ),
      totals AS (
        SELECT
          counterparty_key,
          left(mode() WITHIN GROUP (ORDER BY raw_name), 60) AS display_name,
          count(*)::bigint AS vouchers,
          max(entry_date) AS last_booked,
          mode() WITHIN GROUP (ORDER BY settled_via) AS settled_via
        FROM keyed
        GROUP BY counterparty_key
      ),
      dominant_account AS (
        SELECT DISTINCT ON (counterparty_key)
          counterparty_key,
          account_number,
          cnt
        FROM (
          SELECT counterparty_key, account_number, count(*)::bigint AS cnt
          FROM booking
          GROUP BY counterparty_key, account_number
        ) a
        ORDER BY counterparty_key, cnt DESC, account_number
      ),
      dominant_vat AS (
        -- Read on the verifikat that carry the dominant account only.
        SELECT DISTINCT ON (b.counterparty_key)
          b.counterparty_key,
          b.vat_treatment,
          count(*)::bigint AS cnt
        FROM booking b
        JOIN dominant_account d
          ON d.counterparty_key = b.counterparty_key
         AND d.account_number = b.account_number
        WHERE b.vat_treatment IS NOT NULL
        GROUP BY b.counterparty_key, b.vat_treatment
        ORDER BY b.counterparty_key, count(*) DESC, b.vat_treatment
      )
      SELECT coalesce(
        jsonb_agg(
          jsonb_build_object(
            'counterparty', t.display_name,
            'counterparty_key', t.counterparty_key,
            'vouchers', t.vouchers,
            'last_booked', t.last_booked,
            'settled_via', t.settled_via,
            'dominant_account_number', da.account_number,
            'dominant_account_count', coalesce(da.cnt, 0),
            'vat_treatment', dv.vat_treatment,
            'vat_treatment_count', coalesce(dv.cnt, 0)
          )
          ORDER BY t.vouchers DESC, t.display_name
        ),
        '[]'::jsonb
      )
      FROM (
        SELECT * FROM totals ORDER BY vouchers DESC, display_name LIMIT 25
      ) t
      LEFT JOIN dominant_account da ON da.counterparty_key = t.counterparty_key
      LEFT JOIN dominant_vat dv ON dv.counterparty_key = t.counterparty_key
    ),
    'vat_treatments_used',
    (
      SELECT coalesce(jsonb_agg(DISTINCT vt), '[]'::jsonb)
      FROM (
        SELECT i.vat_treatment AS vt
        FROM public.invoices i
        WHERE i.company_id = p_company_id
          AND i.invoice_date >= p_from_date
          AND i.vat_treatment IS NOT NULL
        UNION
        SELECT si.vat_treatment AS vt
        FROM public.supplier_invoices si
        WHERE si.company_id = p_company_id
          AND si.invoice_date >= p_from_date
          AND si.vat_treatment IS NOT NULL
      ) treatments
    ),
    'median_booking_lag_days',
    (
      -- committed_at (when the voucher was POSTED), not entry_date (the
      -- accounting date the bank flow sets to the transaction date, making
      -- entry_date - date a ~0 tautology). This is real posting promptness.
      SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY (je.committed_at::date - t.date))
      FROM public.transactions t
      JOIN public.journal_entries je ON je.id = t.journal_entry_id
      WHERE t.company_id = p_company_id
        AND je.status = 'posted'
        -- A legacy transaction still linked to a storno (a reversal posted
        -- long after the transaction) would inject a spurious large lag into
        -- the very metric this migration exists to make honest. Exclude it,
        -- matching account_usage and counterparty_patterns.
        AND je.source_type <> 'storno'
        AND je.committed_at IS NOT NULL
        AND t.date >= p_from_date
    )
  );
$$;

REVOKE ALL ON FUNCTION public.get_ledger_usage_stats(uuid, date) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_ledger_usage_stats(uuid, date) TO authenticated, service_role;
