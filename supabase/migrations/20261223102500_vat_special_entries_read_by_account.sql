-- vat_declaration_special_entries: the days of the momsredovisning shapes come
-- from the rows of their own accounts, not from every row of the company.
--
-- 20261130120000 added shape 3 and with it v_reversal_days: the days on which
-- a self-assessed output account moved in debit and an input account in
-- credit, over the company's whole history, since a storno can be dated in
-- another period than its original. It reads ledger_account_days twice by
-- company and account. The key of that table is (company_id, fiscal_period_id,
-- account_number, entry_date, slot), so an account without its period is not
-- a prefix of it: each read went through every row the company has, and
-- v_shape_days, which names the declared days, did the same. The
-- momsdeklaration, its drill-down and the settlement proposal each call the
-- function, and the cost grew with every year in the books.
--
-- Now the three reads name the company's periods, and the key serves company,
-- period and account. No verifikat is left out: its period is always one of
-- its own company (journal_entries_fiscal_period_id_fkey covers both columns),
-- the summary takes the period from the verifikat, and a user who can read a
-- company's summaries can read its periods. A row that outlives its deleted
-- period has no verifikat behind it and sums to zero.
--
-- The rest is the body of 20261130120000 (identical to prod, md5 checked
-- 2026-12-23): the same shapes, the same verifikat, the same signature,
-- SECURITY INVOKER and search_path. CREATE OR REPLACE keeps the owner, the
-- grants and the comment.
--
-- pg-test: tests/pg/vat-special-entries-read-by-account.pg.test.ts

CREATE OR REPLACE FUNCTION public.vat_declaration_special_entries(
  p_company_id uuid,
  p_start date,
  p_end date,
  p_net_shape_ruta_accounts text[],
  p_net_shape_net_accounts text[],
  p_ruta_accounts text[],
  p_net_accounts text[]
)
RETURNS TABLE (journal_entry_id uuid, reason text)
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path TO 'public'
ROWS 20
AS $$
#variable_conflict use_column
DECLARE
  -- 1630, plus 2012 for an enskild firma.
  v_tax_accounts text[] := public.skattekonto_shape_accounts(p_company_id);
  -- Shape 3: the output and the input VAT declaration accounts.
  v_out_accounts text[] := ARRAY(
    SELECT a FROM unnest(p_ruta_accounts) a WHERE a LIKE '26%' AND a NOT LIKE '264%'
  );
  v_in_accounts text[] := ARRAY(
    SELECT a FROM unnest(p_ruta_accounts) a WHERE a LIKE '264%'
  );
  v_self_assessed_accounts text[] := ARRAY(
    SELECT a FROM unnest(p_ruta_accounts) a WHERE a ~ '^26[1-3][45]$'
  );
  v_shape_line_accounts text[];
  v_shape_days date[];
  v_clearing_days date[];
  -- Built companies only: every day that shape 3 can be on, where the
  -- original of a storno in the period lies. NULL until the company is
  -- built.
  v_reversal_days date[];
  -- The company's periods. ledger_account_days is keyed on company, period,
  -- account and day: a read that names the periods goes straight to its
  -- accounts, one that does not goes through every row of the company.
  v_period_ids uuid[];
BEGIN
  -- Shape 1 needs a line on one of its net accounts, shape 2 one on the
  -- skattekonto: no other verifikat can be a momsredovisning of theirs.
  v_shape_line_accounts := ARRAY(
    SELECT a FROM unnest(p_net_shape_net_accounts) a
    UNION
    SELECT a FROM unnest(v_tax_accounts) a
  );

  -- The days such a line can be on: once the company is built, the days on
  -- which those accounts moved; until then every day of the period. Shape 3
  -- needs a self-assessed output VAT account in debit and an input VAT
  -- account in credit on its day. The sums read coalesce(amount, 0), as
  -- shape_flags does. A storno of one books the other way round, on days
  -- shared with every reverse-charge purchase, so a storno is found through
  -- its original on such a day, at any date: a storno dated before
  -- its original can have the original after p_end, and the unbuilt path
  -- reads it too.
  IF public.ledger_account_days_ready(p_company_id) THEN
    v_period_ids := ARRAY(SELECT fp.id FROM public.fiscal_periods fp WHERE fp.company_id = p_company_id);
    v_shape_days := ARRAY(
      SELECT DISTINCT d.entry_date
      FROM public.ledger_account_days d
      WHERE d.company_id = p_company_id
        AND d.fiscal_period_id = ANY (v_period_ids)
        AND d.entry_date >= p_start
        AND d.entry_date <= p_end
        AND d.account_number = ANY (v_shape_line_accounts)
        AND d.line_count > 0
    );
    v_reversal_days := ARRAY(
      SELECT o.entry_date
      FROM public.ledger_account_days o
      WHERE o.company_id = p_company_id
        AND o.fiscal_period_id = ANY (v_period_ids)
        AND o.account_number = ANY (v_self_assessed_accounts)
        AND o.debit > 0
      INTERSECT
      SELECT i.entry_date
      FROM public.ledger_account_days i
      WHERE i.company_id = p_company_id
        AND i.fiscal_period_id = ANY (v_period_ids)
        AND i.account_number = ANY (v_in_accounts)
        AND i.credit > 0
    );
    v_clearing_days := ARRAY(SELECT d FROM unnest(v_reversal_days) d WHERE d >= p_start AND d <= p_end);
  ELSE
    v_shape_days := ARRAY(
      SELECT g::date
      FROM generate_series(p_start::timestamp, p_end::timestamp, interval '1 day') g
    );
    v_clearing_days := v_shape_days;
  END IF;

  RETURN QUERY
  WITH closing_entries AS (
    SELECT fp.closing_entry_id AS id
    FROM public.fiscal_periods fp
    WHERE fp.company_id = p_company_id
      AND fp.closing_entry_id IS NOT NULL
  ),
  -- Every opening balance of the company with the stornos and rättelser of
  -- it, down the chain, each with the IB at its root. Not dated by
  -- the period on purpose: a storno can be dated apart from its IB. An
  -- opening balance is always its own root. Only a balance is an IB: an entry
  -- tagged opening_balance that books a resultatkonto (class 3-8, which no IB
  -- door writes: a verifikat marked as IB in bank reconciliation) is an
  -- ordinary verifikat here.
  ib_chain AS (
    WITH RECURSIVE chain AS (
      SELECT o.id, o.id AS root_id
      FROM public.journal_entries o
      WHERE o.company_id = p_company_id
        AND o.source_type = 'opening_balance'
        AND NOT EXISTS (
          SELECT 1 FROM public.journal_entry_lines r
          WHERE r.journal_entry_id = o.id
            AND substr(r.account_number, 1, 1) IN ('3', '4', '5', '6', '7', '8')
        )
      UNION
      SELECT n.id, c.root_id
      FROM chain c
      CROSS JOIN LATERAL (
        SELECT x.id FROM public.journal_entries x
        WHERE x.reverses_id = c.id AND x.company_id = p_company_id
          AND x.source_type IS DISTINCT FROM 'opening_balance'
        UNION ALL
        SELECT y.id FROM public.journal_entries y
        WHERE y.correction_of_id = c.id AND y.company_id = p_company_id
          AND y.source_type IS DISTINCT FROM 'opening_balance'
      ) n
    )
    SELECT chain.id, chain.root_id FROM chain
  ),
  -- Whether an opening balance feeds this declaration. It does only when it
  -- is dated after the period's first day AND the books hold no other
  -- verifikat of the period before it: then it is the only carrier of those
  -- days' VAT (a migration mid-period). An IB on the first day carries only
  -- earlier periods; one after the first day with the period's earlier days
  -- in the books (the year-end roll-forward into a räkenskapsår starting
  -- mid-period, an import that brought the earlier verifikat) would count
  -- them twice.
  ib_roots AS (
    SELECT o.id,
           o.entry_date > p_start
           AND o.entry_date <= p_end
           AND NOT EXISTS (
             SELECT 1 FROM public.journal_entries v
             WHERE v.company_id = p_company_id
               AND v.status IN ('posted', 'reversed')
               AND v.entry_date >= p_start
               AND v.entry_date < o.entry_date
               AND NOT EXISTS (SELECT 1 FROM ib_chain b WHERE b.id = v.id)
           ) AS counts
    FROM public.journal_entries o
    WHERE o.id IN (SELECT ib_chain.root_id FROM ib_chain)
  ),
  -- Each chain member follows the IB at its root (if two roots ever meet, it
  -- counts only when both do).
  ib_members AS (
    SELECT b.id, bool_and(r.counts) AS counts
    FROM ib_chain b
    JOIN ib_roots r ON r.id = b.root_id
    GROUP BY b.id
  ),
  cutoff_reversals AS (
    SELECT DISTINCT k.journal_entry_id AS id
    FROM public.kontantmetod_cutoff_entries k
    WHERE k.kind IN ('receivable_reversal', 'payable_reversal')
      AND k.journal_entry_id IS NOT NULL
  ),
  -- The verifikat a person marked as no momsredovisning: the
  -- latest mark on a verifikat decides, a withdrawn one restores the shapes.
  marked_roots AS (
    SELECT latest.id
    FROM (
      SELECT DISTINCT ON (k.journal_entry_id) k.journal_entry_id AS id, k.action
      FROM public.vat_momsredovisning_marks k
      WHERE k.company_id = p_company_id
      ORDER BY k.journal_entry_id, k.created_at DESC, k.id DESC
    ) latest
    WHERE latest.action = 'not_momsredovisning'
  ),
  -- A storno annuls its original line for line, so it follows the original's
  -- mark: otherwise the storno alone would pass for a momsredovisning while
  -- the annulled original still counts.
  marked AS (
    SELECT r.id FROM marked_roots r
    UNION
    SELECT s.id
    FROM public.journal_entries s
    JOIN marked_roots r ON r.id = s.reverses_id
    WHERE s.company_id = p_company_id
  ),
  -- The verifikat of the period the rutor read (not tagged, not a cut-off
  -- reversal, no chain member: neither shape applies to a chain member, not
  -- marked as no momsredovisning) with a line on a shape's own account.
  shape_candidates AS MATERIALIZED (
    SELECT e.id, e.reverses_id IS NOT NULL AS is_storno
    FROM public.journal_entries e
    WHERE e.company_id = p_company_id
      AND e.status IN ('posted', 'reversed')
      AND e.entry_date = ANY (v_shape_days)
      AND e.entry_date >= p_start
      AND e.entry_date <= p_end
      AND NOT (
        e.status = 'posted'
        AND EXISTS (SELECT 1 FROM closing_entries c WHERE c.id = e.id)
      )
      AND e.source_type IS DISTINCT FROM 'vat_settlement'
      AND NOT EXISTS (SELECT 1 FROM cutoff_reversals k WHERE k.id = e.id)
      AND NOT EXISTS (SELECT 1 FROM ib_members m WHERE m.id = e.id)
      AND NOT EXISTS (SELECT 1 FROM marked k WHERE k.id = e.id)
      AND EXISTS (
        SELECT 1 FROM public.journal_entry_lines l
        WHERE l.journal_entry_id = e.id
          AND l.account_number = ANY (v_shape_line_accounts)
      )
  ),
  -- Shape 3's candidates, on the same terms: the verifikat on its days and
  -- the period's stornos, with a self-assessed output VAT line and an input
  -- VAT line and no line on a shape 1 or 2 account, so the two candidate sets
  -- never meet.
  clearing_candidates AS MATERIALIZED (
    SELECT e.id, e.reverses_id IS NOT NULL AS is_storno
    FROM (
      SELECT x.id, x.status, x.source_type, x.reverses_id
      FROM public.journal_entries x
      WHERE x.company_id = p_company_id
        AND x.status IN ('posted', 'reversed')
        AND x.entry_date = ANY (v_clearing_days)
        AND x.entry_date >= p_start
        AND x.entry_date <= p_end
      UNION
      -- The period's stornos of a verifikat on such a day, found through the
      -- original (a storno's own day is shared with every reverse-charge
      -- purchase). A storno moved past a close or lock leaves its original
      -- 'posted', so the original is taken in either status. Until the
      -- company is built, every storno of the period.
      SELECT x.id, x.status, x.source_type, x.reverses_id
      FROM public.journal_entries o
      JOIN public.journal_entries x ON x.reverses_id = o.id
      WHERE v_reversal_days IS NOT NULL
        AND o.company_id = p_company_id
        AND o.status IN ('posted', 'reversed')
        AND o.entry_date = ANY (v_reversal_days)
        AND x.company_id = p_company_id
        AND x.status IN ('posted', 'reversed')
        AND x.entry_date >= p_start
        AND x.entry_date <= p_end
      UNION
      SELECT x.id, x.status, x.source_type, x.reverses_id
      FROM public.journal_entries x
      WHERE v_reversal_days IS NULL
        AND x.company_id = p_company_id
        AND x.status IN ('posted', 'reversed')
        AND x.reverses_id IS NOT NULL
        AND x.entry_date >= p_start
        AND x.entry_date <= p_end
    ) e
    WHERE NOT (
        e.status = 'posted'
        AND EXISTS (SELECT 1 FROM closing_entries c WHERE c.id = e.id)
      )
      AND e.source_type IS DISTINCT FROM 'vat_settlement'
      AND NOT EXISTS (SELECT 1 FROM cutoff_reversals k WHERE k.id = e.id)
      AND NOT EXISTS (SELECT 1 FROM ib_members m WHERE m.id = e.id)
      AND NOT EXISTS (SELECT 1 FROM marked k WHERE k.id = e.id)
      -- A self-assessed output line on the clearing side (debit; a storno,
      -- credit): an ordinary reverse-charge purchase on the same day has it
      -- on the other side and stops here.
      AND EXISTS (
        SELECT 1 FROM public.journal_entry_lines l
        WHERE l.journal_entry_id = e.id
          AND l.account_number = ANY (v_self_assessed_accounts)
          AND CASE WHEN e.reverses_id IS NULL
                   THEN COALESCE(l.debit_amount, 0) > COALESCE(l.credit_amount, 0)
                   ELSE COALESCE(l.debit_amount, 0) < COALESCE(l.credit_amount, 0)
              END
      )
      AND EXISTS (
        SELECT 1 FROM public.journal_entry_lines l
        WHERE l.journal_entry_id = e.id
          AND l.account_number = ANY (v_in_accounts)
      )
      AND NOT EXISTS (
        SELECT 1 FROM public.journal_entry_lines l
        WHERE l.journal_entry_id = e.id
          AND l.account_number = ANY (v_shape_line_accounts)
      )
  ),
  -- The momsredovisning shapes, from every line of each candidate:
  --   net_shape (shape 1): a declaration account AND a 2650/1650 line,
  --     unless no declaration-account line stands against a 2650/1650 line
  --     (one in debit, the other in credit) and one of the declaration lines
  --     is a sales or purchase base (a declaration account outside 26xx):
  --     then it is a sale or a purchase with a 2650/1650 line next to it,
  --     and the rutor read it. The side of a line is the sign of debit
  --     minus credit; a zero line has none.
  --   tax_shape (shape 2): a pure movement between VAT accounts and the
  --     skattekonto: a 26xx declaration line, a skattekonto line, no
  --     2650/1650 line, and NOTHING else but 26xx, the skattekonto and 3740
  --     (öres- och kronutjämning) on any line.
  --   clearing_shape (shape 3): a pure movement between the moms accounts
  --     that clears them: no 2650/1650 or skattekonto line, every line on a
  --     26xx declaration account or 3740, every output VAT line in debit and
  --     every input VAT line in credit, with a self-assessed output line and
  --     an input line among them (a storno: every side the other way round).
  shape_flags AS (
    SELECT f.id,
           f.ruta_line AND f.net_line
             AND ((f.ruta_debit AND f.net_credit) OR (f.ruta_credit AND f.net_debit) OR NOT f.base_line) AS net_shape,
           f.moms_ruta_line AND f.tax_line AND NOT f.any_net_line AND NOT f.other_line AS tax_shape,
           NOT f.net_line AND NOT f.any_net_line AND NOT f.tax_line AND NOT f.undeclared_line
             AND CASE WHEN f.is_storno
                      THEN f.self_assessed_credit AND f.in_debit AND NOT f.out_debit AND NOT f.in_credit
                      ELSE f.self_assessed_debit AND f.in_credit AND NOT f.out_credit AND NOT f.in_debit
                 END AS clearing_shape
    FROM (
      SELECT l.journal_entry_id AS id,
             bool_or(c.is_storno) AS is_storno,
             COALESCE(bool_or(l.account_number = ANY (p_net_shape_ruta_accounts)), false) AS ruta_line,
             COALESCE(bool_or(l.account_number = ANY (p_net_shape_net_accounts)), false) AS net_line,
             COALESCE(bool_or(l.account_number = ANY (p_net_shape_ruta_accounts)
                              AND COALESCE(l.debit_amount, 0) > COALESCE(l.credit_amount, 0)), false) AS ruta_debit,
             COALESCE(bool_or(l.account_number = ANY (p_net_shape_ruta_accounts)
                              AND COALESCE(l.debit_amount, 0) < COALESCE(l.credit_amount, 0)), false) AS ruta_credit,
             COALESCE(bool_or(l.account_number = ANY (p_net_shape_net_accounts)
                              AND COALESCE(l.debit_amount, 0) > COALESCE(l.credit_amount, 0)), false) AS net_debit,
             COALESCE(bool_or(l.account_number = ANY (p_net_shape_net_accounts)
                              AND COALESCE(l.debit_amount, 0) < COALESCE(l.credit_amount, 0)), false) AS net_credit,
             COALESCE(bool_or(l.account_number = ANY (p_net_shape_ruta_accounts)
                              AND l.account_number NOT LIKE '26%'
                              AND COALESCE(l.debit_amount, 0) <> COALESCE(l.credit_amount, 0)), false) AS base_line,
             COALESCE(bool_or(l.account_number = ANY (p_ruta_accounts)
                              AND l.account_number LIKE '26%'), false) AS moms_ruta_line,
             COALESCE(bool_or(l.account_number = ANY (v_tax_accounts)), false) AS tax_line,
             COALESCE(bool_or(l.account_number = ANY (p_net_accounts)), false) AS any_net_line,
             COALESCE(bool_or(l.account_number NOT LIKE '26%'
                              AND l.account_number <> ALL (v_tax_accounts)
                              AND l.account_number <> '3740'), false) AS other_line,
             COALESCE(bool_or(NOT (l.account_number = ANY (p_ruta_accounts) AND l.account_number LIKE '26%')
                              AND l.account_number <> '3740'), false) AS undeclared_line,
             COALESCE(bool_or(l.account_number = ANY (v_self_assessed_accounts)
                              AND COALESCE(l.debit_amount, 0) > COALESCE(l.credit_amount, 0)), false) AS self_assessed_debit,
             COALESCE(bool_or(l.account_number = ANY (v_self_assessed_accounts)
                              AND COALESCE(l.debit_amount, 0) < COALESCE(l.credit_amount, 0)), false) AS self_assessed_credit,
             COALESCE(bool_or(l.account_number = ANY (v_out_accounts)
                              AND COALESCE(l.debit_amount, 0) > COALESCE(l.credit_amount, 0)), false) AS out_debit,
             COALESCE(bool_or(l.account_number = ANY (v_out_accounts)
                              AND COALESCE(l.debit_amount, 0) < COALESCE(l.credit_amount, 0)), false) AS out_credit,
             COALESCE(bool_or(l.account_number = ANY (v_in_accounts)
                              AND COALESCE(l.debit_amount, 0) > COALESCE(l.credit_amount, 0)), false) AS in_debit,
             COALESCE(bool_or(l.account_number = ANY (v_in_accounts)
                              AND COALESCE(l.debit_amount, 0) < COALESCE(l.credit_amount, 0)), false) AS in_credit
      FROM (
        SELECT sc.id, sc.is_storno FROM shape_candidates sc
        UNION ALL
        SELECT cc.id, cc.is_storno FROM clearing_candidates cc
      ) c
      JOIN public.journal_entry_lines l ON l.journal_entry_id = c.id
      GROUP BY l.journal_entry_id
    ) f
  )
  SELECT m.id,
         CASE WHEN m.counts THEN 'counted_opening_balance' ELSE 'carried_opening_balance' END
  FROM ib_members m
  UNION ALL
  SELECT k.id, 'kontantmetod_cutoff'
  FROM cutoff_reversals k
  UNION ALL
  SELECT f.id, 'momsredovisning_shape'
  FROM shape_flags f
  WHERE f.net_shape OR f.tax_shape OR f.clearing_shape;
END;
$$;
