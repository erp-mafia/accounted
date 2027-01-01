-- sie_append_plan: a voucher says when another program's file has its number.
--
-- journal_import_source_owned_idx lets a fiscal year have one posted imported
-- verifikat with a given source series and number, whatever program its file
-- came from: by that number underlag, invoices and the duplicate monitor find
-- a verifikat. The plan matches a number only within the file's own program,
-- so it called a voucher new whose number a file from another program had
-- brought in. The writer refused it, when the file was archived and its job
-- prepared, and every later file with that voucher met the same.
--
-- The index is the one that is right: two programs' files can hold one voucher
-- in two versions, and an index by program would book it twice. So the plan
-- says what the index says. A voucher that no import of the file's program has
-- booked, whose number a posted import of another program has, names that
-- verifikat and its import ("numberHeld"). The caller makes it a conflict when
-- it would add the voucher (readSIEAppendVerdicts). The verdict itself, and
-- every other key, is as before: code that does not know the key is not
-- affected.
--
-- Not named: the number of a voucher asked for without lines, which is never
-- written, and any number while another import of the company is unfinished.
-- The database starts no append beside one and says so, and gives an identical
-- retry the job it has (start_sie_append_job): a conflict would answer before
-- it, with advice the year's hold stops. A job asks under its own id, so its
-- preparation is told.
--
-- The rest of the body is restated from 20261230181938, with the signature,
-- SECURITY DEFINER, STABLE, search_path and the member check, and CREATE OR
-- REPLACE keeps owner and grants. No journal entry is changed.
--
-- pg-test: tests/pg/sie-append-import.pg.test.ts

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
      CASE WHEN x.e->>'sourceNumber' ~ '^-?[0-9]{1,10}$' THEN
        CASE WHEN (x.e->>'sourceNumber')::bigint BETWEEN -2147483647 AND 2147483647 THEN (x.e->>'sourceNumber')::integer END
      END AS source_number,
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
    -- the copy it reversed. A posted one an import of this program booked under
    -- a source number of its own says which (source): the caller knows whether
    -- the file holds that voucher too.
    SELECT j.id, j.entry_date, j.voucher_series, j.voucher_number,
      CASE WHEN j.status = 'posted' AND j.source_voucher_number IS NOT NULL
          AND (j.import_batch_id IN (SELECT i.id FROM program_imports i)) IS TRUE
        THEN jsonb_build_object('series', j.source_voucher_series, 'number', j.source_voucher_number) END AS source,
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
    SELECT c.storno_id, c.entry_date, c.storno_series, c.storno_number, NULL::jsonb,
      (SELECT string_agg(f, ',' ORDER BY f) FROM (
        SELECT l.account_number || ':' || round(l.debit_amount, 2)::text || ':' || round(l.credit_amount, 2)::text AS f
        FROM public.journal_entry_lines l
        WHERE l.journal_entry_id = c.storno_id AND (round(l.debit_amount, 2) <> 0 OR round(l.credit_amount, 2) <> 0)) jf) AS fingerprint
    FROM company_reversed c
    WHERE c.entry_date <> c.storno_date AND (c.entry_date IN (SELECT u.entry_date FROM unmatched u)) IS TRUE
  ), alike AS MATERIALIZED (
    -- The first of them for each date and fingerprint an unmatched voucher has,
    -- and the source numbers of them all when every one has its own (sources).
    -- With every voucher matched the books are not read for this at all.
    SELECT b.entry_date, b.fingerprint,
      (array_agg(b.id ORDER BY b.voucher_series, b.voucher_number))[1] AS id,
      (array_agg(coalesce(b.voucher_series, '') || coalesce(b.voucher_number::text, '')
        ORDER BY b.voucher_series, b.voucher_number))[1] AS voucher,
      CASE WHEN bool_and(b.source IS NOT NULL) THEN jsonb_agg(b.source ORDER BY b.voucher_series, b.voucher_number) END AS sources
    FROM booked b
    WHERE EXISTS (SELECT 1 FROM unmatched) AND b.fingerprint IS NOT NULL
      AND ((b.entry_date, b.fingerprint) IN (SELECT u.entry_date, u.fingerprint FROM unmatched u)) IS TRUE
    GROUP BY b.entry_date, b.fingerprint
  ), dup AS MATERIALIZED (
    SELECT u.ord, b.id AS entry_id, b.voucher, b.sources
    FROM unmatched u JOIN alike b ON b.entry_date = u.entry_date AND b.fingerprint = u.fingerprint
  ), unfinished AS MATERIALIZED (
    SELECT i.id::text AS id FROM public.sie_imports i
    WHERE i.company_id = p_company_id AND i.job_state NOT IN ('completed', 'undone', 'failed')
  ), held AS MATERIALIZED (
    -- Who has an unmatched voucher's number in journal_import_source_owned_idx:
    -- at most one verifikat, and of another program's import, or the voucher
    -- would be matched. The index is asked once for each voucher: LIMIT keeps
    -- the planner from joining the year to them instead.
    SELECT u.ord, jsonb_build_object('entryId', h.id, 'voucher', h.voucher, 'importId', h.import_id,
      'filename', h.filename) AS holder
    FROM unmatched u
    CROSS JOIN LATERAL (
      SELECT j.id, coalesce(j.voucher_series, '') || coalesce(j.voucher_number::text, '') AS voucher,
        i.id AS import_id, i.filename
      FROM public.journal_entries j JOIN public.sie_imports i ON i.id = j.import_batch_id
      WHERE j.company_id = p_company_id AND j.fiscal_period_id = p_period_id
        AND j.source_voucher_series = u.source_series AND j.source_voucher_number = u.source_number
        AND j.source_type = 'import' AND j.status = 'posted' AND j.import_batch_id IS NOT NULL
      LIMIT 1
    ) h
    WHERE coalesce(nullif(u.e->>'sourceType', ''), 'import') = 'import'
      AND NOT EXISTS (SELECT 1 FROM unfinished x WHERE x.id IS DISTINCT FROM u.e->>'sieImportId')
  )
  SELECT coalesce(jsonb_agg(jsonb_build_object(
      'sourceOrdinal', s.ordinal,
      'verdict', CASE WHEN r.ord IS NOT NULL THEN CASE WHEN r.any_same THEN 'present' ELSE 'conflict' END
                      WHEN d.ord IS NOT NULL THEN 'possible_duplicate' ELSE 'new' END,
      'entryId', coalesce(r.entry_id, d.entry_id),
      'voucher', coalesce(r.voucher, d.voucher))
      || CASE WHEN r.ord IS NULL AND d.sources IS NOT NULL THEN jsonb_build_object('alikeSources', d.sources) ELSE '{}'::jsonb END
      || CASE WHEN h.holder IS NOT NULL THEN jsonb_build_object('numberHeld', h.holder) ELSE '{}'::jsonb END
      ORDER BY s.ord), '[]'::jsonb)
    INTO v_result
    FROM src s LEFT JOIN ref_verdict r ON r.ord = s.ord LEFT JOIN dup d ON d.ord = s.ord LEFT JOIN held h ON h.ord = s.ord;
  RETURN v_result;
END;
$$;

NOTIFY pgrst, 'reload schema';
