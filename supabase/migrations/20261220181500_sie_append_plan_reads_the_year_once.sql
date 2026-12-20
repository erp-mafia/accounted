-- sie_append_plan: the year's imported copies are read once, however the
-- planner joins them.
--
-- The plan's company_reversed step asked, for each of the year's reversed
-- imported copies, whether the year holds a posted copy of the same source
-- voucher (20261215043100). 20261219093000 added an index that answers it by
-- number, but left the choice to the planner. Company and year decide each
-- other, which the planner does not know: it multiplies the two and expects
-- one row for any company's year, so looking the number up and reading the
-- year's posted copies cost the same to it. In production it reads them all,
-- through that index by company and year only, again for every reversed copy,
-- and unpacks the import's migration_documentation for each row it meets. A
-- year whose import was replaced (every copy reversed by the undo, then
-- booked again) grew with the square of its vouchers and ran past the
-- statement timeout: the nightly Fortnox top-up added nothing.
--
-- Now, with only this change to the body of 20261215043100: year_copies reads
-- the copies once and marks, with one window over source number and series,
-- those whose source voucher has a posted copy. A window puts NULL series in
-- one group, as IS NOT DISTINCT FROM did; a copy without a number never has a
-- posted copy, as the equality gave. The undo's receipts are asked through a
-- hashed list instead of a join the planner may run row by row; a receipt
-- that names no verifikat is left out, as it matched nothing before.
--
-- Every verdict is the same as before. The signature, SECURITY DEFINER,
-- STABLE, search_path, the member check, owner and grants are unchanged
-- (CREATE OR REPLACE keeps them). No journal entry is changed.
--
-- pg-test: tests/pg/sie-append-plan-reads-year-once.pg.test.ts

CREATE OR REPLACE FUNCTION public.sie_append_plan(p_company_id uuid, p_period_id uuid, p_source_program text,
  p_entries jsonb) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE v_jwt_role text := coalesce(nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role', '');
  v_result jsonb;
BEGIN
  IF v_jwt_role IN ('anon', 'authenticated') AND NOT public.caller_is_company_member(p_company_id) THEN
    RAISE EXCEPTION 'unauthorized: caller is not a member of company %', p_company_id USING ERRCODE = '42501';
  END IF;
  IF p_entries IS NULL OR jsonb_typeof(p_entries) <> 'array' THEN
    RAISE EXCEPTION 'p_entries must be a JSON array' USING ERRCODE = '22023';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.fiscal_periods WHERE id = p_period_id AND company_id = p_company_id) THEN
    RAISE EXCEPTION 'Fiscal period not found' USING ERRCODE = 'P0002';
  END IF;
  WITH src AS (
    SELECT x.ord, x.e, (x.e->>'sourceOrdinal')::integer AS ordinal,
      nullif(x.e->>'sourceSeries', '') AS source_series,
      CASE WHEN x.e->>'sourceNumber' ~ '^-?[0-9]{1,9}$' THEN (x.e->>'sourceNumber')::integer END AS source_number,
      (x.e->>'date')::date AS entry_date,
      (SELECT string_agg(f, ',' ORDER BY f) FROM (
        SELECT (l->>'account_number') || ':' || round(coalesce((l->>'debit_amount')::numeric, 0), 2)::text || ':'
          || round(coalesce((l->>'credit_amount')::numeric, 0), 2)::text AS f
        FROM jsonb_array_elements(x.e->'lines') l
        WHERE round(coalesce((l->>'debit_amount')::numeric, 0), 2) <> 0
           OR round(coalesce((l->>'credit_amount')::numeric, 0), 2) <> 0) lf) AS fingerprint
    FROM jsonb_array_elements(p_entries) WITH ORDINALITY x(e, ord)
  ), undone AS MATERIALIZED (
    -- Each verifikat the undo of one of the year's batches reversed, as that
    -- undo's receipts name it.
    SELECT u.import_id, (r->>'reverses')::uuid AS id
    FROM public.sie_import_chunks u
    CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(u.result->'entries') = 'array'
      THEN u.result->'entries' ELSE '[]'::jsonb END) r
    WHERE u.company_id = p_company_id AND u.phase = 'undo'
      AND u.import_id IN (SELECT i.id FROM public.sie_imports i
        WHERE i.company_id = p_company_id AND i.fiscal_period_id = p_period_id)
  ), year_copies AS MATERIALIZED (
    -- Every copy the year's imports of this program booked, read once, each
    -- with whether the year holds a posted copy of its source voucher.
    SELECT j.id, j.entry_date, j.status, j.source_type, j.reversed_by_id, j.import_batch_id,
      j.source_voucher_number IS NOT NULL AND bool_or(j.status = 'posted')
        OVER (PARTITION BY j.source_voucher_number, j.source_voucher_series) AS has_posted_copy
    FROM public.journal_entries j
    JOIN public.sie_imports b ON b.id = j.import_batch_id AND b.company_id = p_company_id
      AND (b.migration_documentation->>'sourceSystem') IS NOT DISTINCT FROM p_source_program
    WHERE j.company_id = p_company_id AND j.fiscal_period_id = p_period_id
      AND j.status IN ('posted', 'reversed')
  ), company_reversed AS MATERIALIZED (
    -- The year's copies of this program's imports that the company reversed
    -- itself (no undo receipt of their own batch names them), with its storno.
    -- Not one whose source voucher the year holds a posted copy of (a re-run
    -- or another import booked it again): that copy stands, and its storno
    -- answers for the old copy only.
    SELECT o.id, o.entry_date, s.id AS storno_id, s.entry_date AS storno_date
    FROM year_copies o
    LEFT JOIN public.journal_entries s ON s.id = o.reversed_by_id AND s.company_id = p_company_id
      AND s.status = 'posted' AND s.source_type = 'storno'
    WHERE o.status = 'reversed' AND o.source_type = 'import' AND NOT o.has_posted_copy
      AND (o.id, o.import_batch_id) NOT IN (SELECT d.id, d.import_id FROM undone d WHERE d.id IS NOT NULL)
  ), copies AS (
    -- Each copy the year's imports of this program booked of the voucher:
    -- posted, or reversed by the company itself.
    SELECT s.ord, j.id, j.status = 'posted' AS live,
      coalesce(j.voucher_series, '') || coalesce(j.voucher_number::text, '') AS voucher,
      j.voucher_number,
      j.source_content_hash IN (
        encode(extensions.digest(((s.e - 'sieImportId' - 'sourceOrdinal' - 'numberGap')
          || jsonb_build_object('series', j.voucher_series))::text, 'sha256'), 'hex'),
        encode(extensions.digest(((s.e - 'sieImportId' - 'sourceOrdinal')
          || jsonb_build_object('series', j.voucher_series))::text, 'sha256'), 'hex')) AS same
    FROM src s
    JOIN public.journal_entries j ON j.company_id = p_company_id AND j.fiscal_period_id = p_period_id
      AND j.status IN ('posted', 'reversed') AND j.source_voucher_number = s.source_number
      AND j.source_voucher_series IS NOT DISTINCT FROM s.source_series
    JOIN public.sie_imports b ON b.id = j.import_batch_id AND b.company_id = p_company_id
      AND (b.migration_documentation->>'sourceSystem') IS NOT DISTINCT FROM p_source_program
    WHERE s.source_number IS NOT NULL
      AND (j.status = 'posted' OR EXISTS (SELECT 1 FROM company_reversed c WHERE c.id = j.id))
  ), ref AS (
    -- A posted copy decides as before; reversed copies only when none is posted.
    SELECT c.* FROM copies c
    WHERE c.live OR NOT EXISTS (SELECT 1 FROM copies p WHERE p.ord = c.ord AND p.live)
  ), ref_verdict AS (
    SELECT ord, bool_or(same) AS any_same,
      (array_agg(id ORDER BY same DESC, voucher_number))[1] AS entry_id,
      (array_agg(voucher ORDER BY same DESC, voucher_number))[1] AS voucher
    FROM ref GROUP BY ord
  ), unmatched AS (
    SELECT s.* FROM src s
    WHERE s.fingerprint IS NOT NULL AND NOT EXISTS (SELECT 1 FROM ref_verdict r WHERE r.ord = s.ord)
  ), booked AS (
    -- Each posted entry on a date an unmatched voucher carries, fingerprinted
    -- once. Of the reversed and storno entries only the copies the company
    -- reversed itself and its stornos of them; a storno also on the date of
    -- the copy it reversed.
    SELECT j.id, j.entry_date, j.voucher_series, j.voucher_number,
      (SELECT string_agg(f, ',' ORDER BY f) FROM (
        SELECT l.account_number || ':' || round(l.debit_amount, 2)::text || ':' || round(l.credit_amount, 2)::text AS f
        FROM public.journal_entry_lines l
        WHERE l.journal_entry_id = j.id AND (round(l.debit_amount, 2) <> 0 OR round(l.credit_amount, 2) <> 0)) jf) AS fingerprint
    FROM public.journal_entries j
    WHERE j.company_id = p_company_id AND j.fiscal_period_id = p_period_id
      AND j.entry_date IN (SELECT DISTINCT entry_date FROM unmatched)
      AND ((j.status = 'posted' AND j.source_type <> 'storno')
        OR j.id IN (SELECT c.id FROM company_reversed c)
        OR j.id IN (SELECT c.storno_id FROM company_reversed c WHERE c.storno_id IS NOT NULL))
    UNION ALL
    SELECT j.id, c.entry_date, j.voucher_series, j.voucher_number,
      (SELECT string_agg(f, ',' ORDER BY f) FROM (
        SELECT l.account_number || ':' || round(l.debit_amount, 2)::text || ':' || round(l.credit_amount, 2)::text AS f
        FROM public.journal_entry_lines l
        WHERE l.journal_entry_id = j.id AND (round(l.debit_amount, 2) <> 0 OR round(l.credit_amount, 2) <> 0)) jf) AS fingerprint
    FROM company_reversed c
    JOIN public.journal_entries j ON j.id = c.storno_id AND j.company_id = p_company_id
    WHERE c.entry_date <> c.storno_date AND c.entry_date IN (SELECT DISTINCT entry_date FROM unmatched)
  ), dup AS (
    SELECT DISTINCT ON (u.ord) u.ord, b.id AS entry_id,
      coalesce(b.voucher_series, '') || coalesce(b.voucher_number::text, '') AS voucher
    FROM unmatched u JOIN booked b ON b.entry_date = u.entry_date AND b.fingerprint = u.fingerprint
    ORDER BY u.ord, b.voucher_series, b.voucher_number
  )
  SELECT coalesce(jsonb_agg(jsonb_build_object(
      'sourceOrdinal', s.ordinal,
      'verdict', CASE WHEN r.ord IS NOT NULL THEN CASE WHEN r.any_same THEN 'present' ELSE 'conflict' END
                      WHEN d.ord IS NOT NULL THEN 'possible_duplicate' ELSE 'new' END,
      'entryId', coalesce(r.entry_id, d.entry_id),
      'voucher', coalesce(r.voucher, d.voucher)) ORDER BY s.ord), '[]'::jsonb)
    INTO v_result
    FROM src s LEFT JOIN ref_verdict r ON r.ord = s.ord LEFT JOIN dup d ON d.ord = s.ord;
  RETURN v_result;
END;
$$;

NOTIFY pgrst, 'reload schema';
