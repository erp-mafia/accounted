-- sie_append_plan: an imported voucher the company has reversed itself still
-- counts as booked, so an append never books it a second time.
--
-- The plan matched a file voucher against the year's imports of the same
-- program among posted verifikat only. After a storno of an imported
-- verifikat (with or without a correcting verifikat) the original is
-- 'reversed', so the next append of a file that still holds that voucher read
-- it as new and booked it again: the original event twice beside the
-- company's own rättelse (BFL 5 kap 5 §).
--
-- Now, with only these changes to the body of 20261102100600:
--   * A copy an import of the same program booked and the company reversed
--     itself is read like a posted copy: present when the file holds the
--     same voucher (skipped), conflict when the file changed it (the whole
--     append is refused with the list, as for a posted copy the source
--     changed). A posted copy still decides on its own: a reversed copy
--     counts only while the year holds no posted copy of its source voucher
--     (one a re-run or another import booked again stands, and the storno
--     answers for the old copy only), so every verdict that had a posted copy
--     is unchanged.
--   * The possible-duplicate check (same date, same lines, no matching
--     source number) also reads those reversed copies and the company's
--     stornos of them, each storno on its own date and on the date of the
--     copy it reversed. A source system that reverses a voucher itself
--     sends that reversal in a later file under a number of its own, dated
--     like the voucher or like the company's storno when the company
--     mirrored it. With the original now skipped, booking that reversal would
--     take the original out a second time; it is held as a possible duplicate
--     of the storno instead, skipped unless the user includes it.
--   * Whether a copy was reversed by the company or by the undo of its own
--     batch is read from that undo's receipts (sie_import_chunks, phase
--     'undo', which name every verifikat the undo reversed). A copy the undo
--     reversed counts for nothing, as before, and neither does the undo's
--     storno: an undone append, and a year replaced by a re-run, can be
--     appended again. A copy the company had reversed before its batch was
--     undone still counts; a copy a paused undo has reversed already does
--     not.
--
-- The return shape is unchanged: the same four verdicts, the same keys. The
-- signature, SECURITY DEFINER, STABLE, search_path, the member check, owner
-- and grants are unchanged (CREATE OR REPLACE keeps them). No journal entry
-- is changed.
--
-- pg-test: tests/pg/sie-append-reversed-copies.pg.test.ts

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
  ), company_reversed AS MATERIALIZED (
    -- The year's copies of this program's imports that the company reversed
    -- itself (no undo receipt of their own batch names them), with its storno.
    -- Not one whose source voucher the year holds a posted copy of (a re-run
    -- or another import booked it again): that copy stands, and its storno
    -- answers for the old copy only.
    SELECT o.id, o.entry_date, s.id AS storno_id, s.entry_date AS storno_date
    FROM public.journal_entries o
    JOIN public.sie_imports b ON b.id = o.import_batch_id AND b.company_id = p_company_id
      AND (b.migration_documentation->>'sourceSystem') IS NOT DISTINCT FROM p_source_program
    LEFT JOIN public.journal_entries s ON s.id = o.reversed_by_id AND s.company_id = p_company_id
      AND s.status = 'posted' AND s.source_type = 'storno'
    WHERE o.company_id = p_company_id AND o.fiscal_period_id = p_period_id
      AND o.status = 'reversed' AND o.source_type = 'import'
      AND NOT EXISTS (SELECT 1 FROM undone d WHERE d.id = o.id AND d.import_id = o.import_batch_id)
      AND NOT EXISTS (SELECT 1 FROM public.journal_entries p
        JOIN public.sie_imports pb ON pb.id = p.import_batch_id AND pb.company_id = p_company_id
          AND (pb.migration_documentation->>'sourceSystem') IS NOT DISTINCT FROM p_source_program
        WHERE p.company_id = p_company_id AND p.fiscal_period_id = p_period_id AND p.status = 'posted'
          AND p.source_voucher_number = o.source_voucher_number
          AND p.source_voucher_series IS NOT DISTINCT FROM o.source_voucher_series)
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
