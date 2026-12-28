-- Reopening a closed fiscal year: an old annual report without a date no longer
-- reads as "could not check with Bolagsverket".
--
-- A complete registry answer can list annual reports with a title and no date
-- at all. fiscal_year_reopen_snapshot refused on any row without a period, so
-- the owner of a company with one such row could never reopen a year.
--
-- What such a row still has is its place. In the lists read so far the newest
-- report comes first, and a row without dates stands where its year belongs,
-- also between two dated ones. The registry does not document that, so the gate
-- asks for more than the place. A row counts as an older year's report only when
--   - it has no date at all;
--   - it is listed below the annual report of the year just before the one
--     reopened, and that report was registered by the last day of the year
--     reopened. The year's own report is registered after that day, so in its
--     place it stands above, whether the list follows the year or the
--     registration;
--   - the dated reports, two or more, show that the list runs newest first;
--   - the registry's latest key figures, which it keeps beside the list, end
--     before the year reopened.
-- Anything else can be the year's own report, and the gate refuses as before
-- with registry_unavailable. So it does on a row with some dates but no period
-- end, a period end that is not a date, and a stale or incomplete list.
--
-- A registered annual report that ends inside the year now refuses too, with
-- annual_report_registered, as one for the year or a later one already did. It
-- covers a part of the year, and a list with such a report and an old row
-- without dates would otherwise go from refused to open.
--
-- The rest of the function is unchanged from migration 20261018120000. So are
-- its grants, restated here: no client calls it, only the two functions that
-- check who asks (get_fiscal_year_reopen_eligibility, reopen_closed_fiscal_year).
--
-- pg-test: tests/pg/fiscal-year-reopen.pg.test.ts

CREATE OR REPLACE FUNCTION public.fiscal_year_reopen_snapshot(
  p_company_id uuid,
  p_period_id  uuid
)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_period        record;
  v_next          record;
  v_company       record;
  v_blockers      jsonb := '[]'::jsonb;
  v_lock_through  date;
  v_org_digits    text;
  v_snap_digits   text;
  v_reports       jsonb;
  v_figures_end   date;
  v_entries       jsonb := '[]'::jsonb;
  v_versions      integer;
  v_pending       integer;
  v_agm_date      date;
BEGIN
  SELECT id, name, period_start, period_end, is_closed, closed_at, locked_at,
         closing_entry_id, closed_externally
    INTO v_period
    FROM public.fiscal_periods
   WHERE id = p_period_id
     AND company_id = p_company_id;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'code', 'FISCAL_YEAR_REOPEN_NOT_FOUND');
  END IF;

  -- What was closed, and how. A klarmarkerad year has its own undo
  -- (reopenExternallyClosedPeriod); a year with no closing entry has no
  -- bokslut to reverse.
  IF v_period.closing_entry_id IS NULL THEN
    IF v_period.is_closed AND v_period.closed_externally THEN
      v_blockers := v_blockers || jsonb_build_array(jsonb_build_object('code', 'closed_externally'));
    ELSE
      v_blockers := v_blockers || jsonb_build_array(jsonb_build_object('code', 'not_closed_with_bokslut'));
    END IF;
  END IF;

  -- The årsredovisning's legal acts.
  IF EXISTS (
    SELECT 1 FROM public.arsredovisning_submissions s
     WHERE s.company_id = p_company_id AND s.fiscal_period_id = p_period_id
  ) OR EXISTS (
    SELECT 1 FROM public.annual_report_versions v
     WHERE v.company_id = p_company_id AND v.fiscal_period_id = p_period_id
       AND v.status IN ('filed', 'registered')
  ) THEN
    v_blockers := v_blockers || jsonb_build_array(jsonb_build_object('code', 'annual_report_submitted'));
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.arsredovisning_signature_requests r
     WHERE r.company_id = p_company_id AND r.fiscal_period_id = p_period_id
       AND (r.status = 'signed' OR r.signed_at IS NOT NULL)
  ) OR EXISTS (
    SELECT 1 FROM public.annual_report_versions v
     WHERE v.company_id = p_company_id AND v.fiscal_period_id = p_period_id
       AND v.status = 'signed'
  ) THEN
    v_blockers := v_blockers || jsonb_build_array(jsonb_build_object('code', 'annual_report_signed'));
  END IF;

  -- A later year closed (or mid-close) was built on this year's UB.
  IF EXISTS (
    SELECT 1 FROM public.fiscal_periods p
     WHERE p.company_id = p_company_id
       AND p.period_start > v_period.period_end
       AND (p.is_closed OR p.closing_entry_id IS NOT NULL)
  ) THEN
    v_blockers := v_blockers || jsonb_build_array(jsonb_build_object('code', 'later_year_closed'));
  END IF;

  -- The next year: by chain, else the day after (as findNextPeriod).
  SELECT id, name, period_start, is_closed, locked_at, opening_balance_entry_id
    INTO v_next
    FROM public.fiscal_periods
   WHERE company_id = p_company_id
     AND previous_period_id = p_period_id
   LIMIT 1;
  IF NOT FOUND THEN
    SELECT id, name, period_start, is_closed, locked_at, opening_balance_entry_id
      INTO v_next
      FROM public.fiscal_periods
     WHERE company_id = p_company_id
       AND period_start = v_period.period_end + 1
     LIMIT 1;
  END IF;

  IF v_next.id IS NOT NULL AND v_next.locked_at IS NOT NULL AND NOT v_next.is_closed THEN
    v_blockers := v_blockers || jsonb_build_array(
      jsonb_build_object('code', 'next_year_locked', 'name', v_next.name)
    );
  END IF;

  SELECT bookkeeping_locked_through INTO v_lock_through
    FROM public.company_settings
   WHERE company_id = p_company_id;
  IF v_lock_through IS NOT NULL AND v_lock_through >= v_period.period_end THEN
    v_blockers := v_blockers || jsonb_build_array(
      jsonb_build_object('code', 'company_lock_date', 'date', v_lock_through)
    );
  END IF;

  -- Bolagsverket, as the TIC snapshot recorded it. Fail closed on anything
  -- we cannot read with confidence.
  SELECT org_number, tic_snapshot, tic_snapshot_fetched_at
    INTO v_company
    FROM public.companies
   WHERE id = p_company_id;
  v_org_digits := right(regexp_replace(coalesce(v_company.org_number, ''), '\D', '', 'g'), 10);
  v_snap_digits := right(regexp_replace(coalesce(v_company.tic_snapshot ->> 'orgNumber', ''), '\D', '', 'g'), 10);
  v_reports := v_company.tic_snapshot -> 'financialReports';
  -- When the registry's latest key figures end: Unix time in seconds. NULL when
  -- there are none, or it is anything else.
  v_figures_end := (to_timestamp(
    substring(v_company.tic_snapshot -> 'financials' ->> 'periodEnd' FROM '^\d{1,10}$')::bigint
  ) AT TIME ZONE 'UTC')::date;

  IF v_company.tic_snapshot IS NULL
     OR jsonb_typeof(v_company.tic_snapshot) IS DISTINCT FROM 'object'
     OR v_company.tic_snapshot_fetched_at IS NULL
     OR v_company.tic_snapshot_fetched_at < now() - interval '7 days'
     OR length(v_org_digits) <> 10
     OR v_snap_digits IS DISTINCT FROM v_org_digits
     OR jsonb_typeof(v_reports) IS DISTINCT FROM 'array'
     OR (v_company.tic_snapshot ->> 'financialReportsComplete') IS DISTINCT FROM 'true'
     OR EXISTS (
       SELECT 1 FROM jsonb_array_elements(v_reports) r
        WHERE jsonb_typeof(r) IS DISTINCT FROM 'object'
           OR (coalesce(r ->> 'periodEnd', '') <> ''
               AND (r ->> 'periodEnd') !~ '^\d{4}-\d{2}-\d{2}')
     )
  THEN
    v_blockers := v_blockers || jsonb_build_array(jsonb_build_object('code', 'registry_unavailable'));
  ELSIF EXISTS (
    SELECT 1 FROM jsonb_array_elements(v_reports) r
     WHERE (r ->> 'isInterimReport') IS DISTINCT FROM 'true'
       AND left(nullif(r ->> 'periodEnd', ''), 10)::date >= v_period.period_start
  ) THEN
    v_blockers := v_blockers || jsonb_build_array(jsonb_build_object('code', 'annual_report_registered'));
  ELSIF EXISTS (
    -- A row without a period end that can be this year's report. It is an older
    -- year's only when it has no date at all, stands below the annual report of
    -- the year before, registered by this year's last day, the dated reports show
    -- that the list runs newest first, and the latest key figures are older.
    WITH listed AS (
      SELECT x.ord,
             x.r,
             left(nullif(x.r ->> 'periodEnd', ''), 10)::date AS period_end,
             CASE WHEN (x.r ->> 'registrationDate') ~ '^\d{4}-\d{2}-\d{2}'
                  THEN left(x.r ->> 'registrationDate', 10)::date
             END AS registered_on
        FROM jsonb_array_elements(v_reports) WITH ORDINALITY AS x(r, ord)
    )
    SELECT 1
      FROM listed u
     WHERE u.period_end IS NULL
       AND (
         coalesce(u.r ->> 'periodStart', '') <> ''
         OR coalesce(u.r ->> 'registrationDate', '') <> ''
         OR coalesce(u.r ->> 'arrivalDate', '') <> ''
         OR NOT EXISTS (
           SELECT 1 FROM listed d
            WHERE d.ord < u.ord
              AND (d.r ->> 'isInterimReport') IS DISTINCT FROM 'true'
              AND d.period_end = v_period.period_start - 1
              AND d.registered_on <= v_period.period_end
         )
         OR (
           SELECT bool_and(b.period_end <= a.period_end) AND bool_or(b.period_end < a.period_end)
             FROM listed a
             JOIN listed b ON b.ord > a.ord
         ) IS NOT TRUE
         OR (v_figures_end < v_period.period_start) IS NOT TRUE
       )
  ) THEN
    v_blockers := v_blockers || jsonb_build_array(jsonb_build_object('code', 'registry_unavailable'));
  END IF;

  -- What the engine reverses, in order. Posted rows only, so a resumed
  -- reopen lists what is still left.
  -- Order: the next year's omföring and IB first, then the closing entry,
  -- then the revaluation the year-end posted before it.
  SELECT coalesce(
           jsonb_agg(
             jsonb_build_object(
               'id', x.id,
               'kind', x.kind,
               'voucher_series', x.voucher_series,
               'voucher_number', x.voucher_number,
               'entry_date', x.entry_date,
               'fiscal_period_id', x.fiscal_period_id
             )
             ORDER BY x.ord, x.voucher_number
           ),
           '[]'::jsonb
         )
    INTO v_entries
    FROM (
      SELECT je.id, je.voucher_series, je.voucher_number, je.entry_date, je.fiscal_period_id,
             CASE
               WHEN je.id = v_period.closing_entry_id THEN 'closing_entry'
               ELSE je.source_type
             END AS kind,
             CASE
               WHEN je.source_type = 'result_appropriation' THEN 1
               WHEN je.source_type = 'opening_balance' THEN 2
               WHEN je.id = v_period.closing_entry_id THEN 3
               ELSE 4
             END AS ord
        FROM public.journal_entries je
       WHERE je.company_id = p_company_id
         AND je.status = 'posted'
         AND (
           je.id = v_period.closing_entry_id
           OR (je.fiscal_period_id = p_period_id AND je.source_type = 'currency_revaluation')
           OR (v_next.id IS NOT NULL AND je.fiscal_period_id = v_next.id
               AND je.source_type IN ('opening_balance', 'result_appropriation'))
         )
    ) x;

  SELECT count(*) INTO v_versions
    FROM public.annual_report_versions v
   WHERE v.company_id = p_company_id AND v.fiscal_period_id = p_period_id
     AND v.status = 'ready_for_signature';
  SELECT count(*) INTO v_pending
    FROM public.arsredovisning_signature_requests r
   WHERE r.company_id = p_company_id AND r.fiscal_period_id = p_period_id
     AND r.status = 'pending' AND r.signed_at IS NULL;
  SELECT n.agm_date INTO v_agm_date
    FROM public.arsredovisning_narratives n
   WHERE n.company_id = p_company_id AND n.fiscal_period_id = p_period_id
   LIMIT 1;

  RETURN jsonb_build_object(
    'ok', true,
    'eligible', jsonb_array_length(v_blockers) = 0,
    'blockers', v_blockers,
    'resume', v_period.closing_entry_id IS NOT NULL AND NOT v_period.is_closed,
    'period', jsonb_build_object(
      'id', v_period.id,
      'name', v_period.name,
      'period_start', v_period.period_start,
      'period_end', v_period.period_end,
      'closing_entry_id', v_period.closing_entry_id
    ),
    'next_period', CASE WHEN v_next.id IS NULL THEN NULL ELSE jsonb_build_object(
      'id', v_next.id,
      'name', v_next.name
    ) END,
    'entries', v_entries,
    'annual_report', jsonb_build_object(
      'versions_to_supersede', v_versions,
      'pending_signatures', v_pending,
      'agm_date', v_agm_date
    ),
    'registry', jsonb_build_object(
      'fetched_at', v_company.tic_snapshot_fetched_at,
      'reports', CASE WHEN jsonb_typeof(v_reports) = 'array' THEN jsonb_array_length(v_reports) ELSE NULL END
    )
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.fiscal_year_reopen_snapshot(uuid, uuid)
  FROM PUBLIC, anon, authenticated;

NOTIFY pgrst, 'reload schema';
