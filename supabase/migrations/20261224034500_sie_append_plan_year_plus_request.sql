-- sie_append_plan: what a request costs grows with the year plus the request,
-- not with one times the other.
--
-- 20261220181500 made the step for reversed copies read the year once. Four
-- joins were still left to the planner: the vouchers asked for against the
-- year's copies (copies), the unmatched ones against the year's entries on
-- their dates (dup), and in two places each copy the company reversed itself
-- against its storno (company_reversed, booked). Company and year decide each
-- other, which the planner does not know: it multiplies the two and expects
-- one or a few rows for any company's year, so a nested loop and a hash join
-- cost nearly the same to it. For a company with many entries it can pick the
-- loop, and then every voucher asked for is held against every entry of the
-- year. When it expects few entries or stornos of a company it can look a
-- storno up by the company instead of by its id, and then reads them all for
-- each copy. A request then takes seconds instead of milliseconds, and more
-- the larger the year is, until the statement timeout ends it. The import
-- behind each entry could be looked up entry by entry too, and its
-- migration_documentation unpacked every time.
--
-- Now, with only this change to the body of 20261220181500:
--   - asked_copies picks the year's copies of the vouchers asked for through a
--     hashed list, so the join after it starts from a few rows per voucher
--     asked for and not from the year;
--   - alike does the same for the entries that look like an unmatched voucher,
--     and keeps the first of them for each date and lines;
--   - company_reversed looks a storno up by its id alone and hands its number
--     on, so that booked does not look it up again;
--   - program_imports reads the company's imports of the program once.
--
-- Every verdict is the same as before. The signature, SECURITY DEFINER,
-- STABLE, search_path and the member check are restated as they were, and
-- CREATE OR REPLACE keeps owner and grants. No journal entry is changed.
--
-- pg-test: tests/pg/sie-append-plan-year-plus-request.pg.test.ts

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
  -- Where the year's entries are held against a list, (x IN (SELECT ...)) IS
  -- TRUE makes it a lookup in a hashed list. A bare IN is a join, and the
  -- planner may run it by reading one side again for every row of the other.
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
  ), program_imports AS MATERIALIZED (
    -- Read once: migration_documentation can be large, and is not unpacked
    -- again for every entry of the year.
    SELECT b.id FROM public.sie_imports b
    WHERE b.company_id = p_company_id
      AND (b.migration_documentation->>'sourceSystem') IS NOT DISTINCT FROM p_source_program
  ), year_copies AS MATERIALIZED (
    -- Every copy the year's imports of this program booked, read once, each
    -- with whether the year holds a posted copy of its source voucher.
    SELECT j.id, j.entry_date, j.status, j.source_type, j.reversed_by_id, j.import_batch_id,
      j.source_voucher_number IS NOT NULL AND bool_or(j.status = 'posted')
        OVER (PARTITION BY j.source_voucher_number, j.source_voucher_series) AS has_posted_copy
    FROM public.journal_entries j
    WHERE j.company_id = p_company_id AND j.fiscal_period_id = p_period_id
      AND j.status IN ('posted', 'reversed')
      AND (j.import_batch_id IN (SELECT i.id FROM program_imports i)) IS TRUE
  ), company_reversed AS MATERIALIZED (
    -- The year's copies of this program's imports that the company reversed
    -- itself (no undo receipt of their own batch names them), with its storno.
    -- Not one whose source voucher the year holds a posted copy of (a re-run
    -- or another import booked it again): that copy stands, and its storno
    -- answers for the old copy only.
    SELECT o.id, o.entry_date, s.id AS storno_id, s.entry_date AS storno_date,
      s.voucher_series AS storno_series, s.voucher_number AS storno_number
    FROM year_copies o
    LEFT JOIN LATERAL (
      -- By its id alone: OFFSET 0 keeps the conditions below out, with which
      -- the planner can read all the company's stornos for each copy.
      SELECT x.id, x.company_id, x.entry_date, x.status, x.source_type, x.voucher_series, x.voucher_number
      FROM public.journal_entries x WHERE x.id = o.reversed_by_id OFFSET 0
    ) s ON s.company_id = p_company_id AND s.status = 'posted' AND s.source_type = 'storno'
    WHERE o.status = 'reversed' AND o.source_type = 'import' AND NOT o.has_posted_copy
      AND (o.id, o.import_batch_id) NOT IN (SELECT d.id, d.import_id FROM undone d WHERE d.id IS NOT NULL)
  ), asked_copies AS MATERIALIZED (
    -- Each copy the year's imports of this program booked of a voucher asked
    -- for: posted, or reversed by the company itself. The size of the request,
    -- not of the year, is what the join below starts from.
    SELECT j.id, j.status, j.voucher_series, j.voucher_number, j.source_voucher_series, j.source_voucher_number,
      j.source_content_hash
    FROM public.journal_entries j
    WHERE j.company_id = p_company_id AND j.fiscal_period_id = p_period_id
      AND j.status IN ('posted', 'reversed') AND j.source_voucher_number IS NOT NULL
      AND ((j.source_voucher_number, coalesce(j.source_voucher_series, '')) IN (
        SELECT s.source_number, coalesce(s.source_series, '') FROM src s WHERE s.source_number IS NOT NULL)) IS TRUE
      AND (j.import_batch_id IN (SELECT i.id FROM program_imports i)) IS TRUE
      AND (j.status = 'posted' OR j.id IN (SELECT c.id FROM company_reversed c))
  ), copies AS (
    SELECT s.ord, j.id, j.status = 'posted' AS live,
      coalesce(j.voucher_series, '') || coalesce(j.voucher_number::text, '') AS voucher,
      j.voucher_number,
      j.source_content_hash IN (
        encode(extensions.digest(((s.e - 'sieImportId' - 'sourceOrdinal' - 'numberGap')
          || jsonb_build_object('series', j.voucher_series))::text, 'sha256'), 'hex'),
        encode(extensions.digest(((s.e - 'sieImportId' - 'sourceOrdinal')
          || jsonb_build_object('series', j.voucher_series))::text, 'sha256'), 'hex')) AS same
    FROM src s
    JOIN asked_copies j ON j.source_voucher_number = s.source_number
      AND j.source_voucher_series IS NOT DISTINCT FROM s.source_series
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
  ), booked AS MATERIALIZED (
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
      AND (j.entry_date IN (SELECT u.entry_date FROM unmatched u)) IS TRUE
      AND ((j.status = 'posted' AND j.source_type <> 'storno')
        OR j.id IN (SELECT c.id FROM company_reversed c)
        OR j.id IN (SELECT c.storno_id FROM company_reversed c WHERE c.storno_id IS NOT NULL))
    UNION ALL
    SELECT c.storno_id, c.entry_date, c.storno_series, c.storno_number,
      (SELECT string_agg(f, ',' ORDER BY f) FROM (
        SELECT l.account_number || ':' || round(l.debit_amount, 2)::text || ':' || round(l.credit_amount, 2)::text AS f
        FROM public.journal_entry_lines l
        WHERE l.journal_entry_id = c.storno_id AND (round(l.debit_amount, 2) <> 0 OR round(l.credit_amount, 2) <> 0)) jf) AS fingerprint
    FROM company_reversed c
    WHERE c.entry_date <> c.storno_date AND (c.entry_date IN (SELECT u.entry_date FROM unmatched u)) IS TRUE
  ), alike AS MATERIALIZED (
    -- The first of them for each date and fingerprint an unmatched voucher has.
    -- With every voucher matched the books are not read for this at all.
    SELECT DISTINCT ON (b.entry_date, b.fingerprint) b.entry_date, b.fingerprint, b.id,
      coalesce(b.voucher_series, '') || coalesce(b.voucher_number::text, '') AS voucher
    FROM booked b
    WHERE EXISTS (SELECT 1 FROM unmatched) AND b.fingerprint IS NOT NULL
      AND ((b.entry_date, b.fingerprint) IN (SELECT u.entry_date, u.fingerprint FROM unmatched u)) IS TRUE
    ORDER BY b.entry_date, b.fingerprint, b.voucher_series, b.voucher_number
  ), dup AS MATERIALIZED (
    SELECT u.ord, b.id AS entry_id, b.voucher
    FROM unmatched u JOIN alike b ON b.entry_date = u.entry_date AND b.fingerprint = u.fingerprint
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
