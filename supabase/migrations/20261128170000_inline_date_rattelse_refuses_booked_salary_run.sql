-- Inline date rättelse refuses a booked salary run's verifikat while
-- Korrigera lönekörning can correct the run.
--
-- A booked salary run names its verifikat by four pointers that do not move
-- (salary_runs.salary_entry_id, avgifter_entry_id, vacation_entry_id and
-- pension_entry_id; each such verifikat has source_type 'salary_payment' and
-- a source_id that names the run), and books them all on its payment date.
-- 20261128150000 made correct_entry_lines_inline refuse the lines of such a
-- verifikat; correct_entry_metadata still moved its date within the fiscal
-- period without reading the run, so the verifikat could sit on another date
-- than the run's payment date and the run's other verifikat while the run
-- stayed booked. Now a date change of it is refused too.
--
-- The refusal is asked only when the date changes: v_new_date differs from
-- the verifikat's entry_date, the test the function already makes for its
-- date-fixed source types. A text-only rättelse changes neither amounts nor
-- dates and goes through as before; a call that changes both is refused
-- whole. It reads what the line refusal in 20261128150000 reads, under the
-- same condition: the verifikat's source_type is 'salary_payment', its
-- source_id names a salary_runs row of the same company with status
-- 'booked', one of that run's four pointers is the verifikat, and no posted
-- verifikat of the run on another date lies in a closed or locked period or
-- on or before the company lock date (where Korrigera lönekörning cannot
-- reverse it, and the rättelse goes through as before).
--
-- It runs right after the company lock date check, before the "nothing
-- changes" return, so every refusal the function made before still comes
-- first. It raises SQLSTATE P0001 with HINT 'salary_run_correction_own_flow'
-- and the run's id as DETAIL, which the application already answers as
-- SALARY_RUN_CORRECTION_OWN_FLOW with details.salaryRunId (rpcFailure in
-- lib/core/bookkeeping/journal-entry-corrections.ts).
--
-- Inserted: the variable v_salary_run_id and that refusal. Everything else is
-- the definition in 20261124183000_inline_rattelse_refuses_stornoed_original
-- byte for byte, the copied text keeping its original punctuation verbatim;
-- correct_entry_lines_inline is not restated. The signature does not change,
-- so CREATE OR REPLACE keeps the one candidate PostgREST resolves and the
-- grants; SECURITY DEFINER, search_path and the grants are restated exactly
-- as they were (authenticated, service_role; not PUBLIC or anon).
--
-- pg-test: tests/pg/inline-date-rattelse-booked-salary-run.pg.test.ts
-- The definition restated is the one in production (body md5
-- 5678b3da6e92f96907275fac0e9d7001, verified 2026-11-28).

CREATE OR REPLACE FUNCTION public.correct_entry_metadata(
  p_company_id  uuid,
  p_entry_id    uuid,
  p_description text DEFAULT NULL,
  p_entry_date  date DEFAULT NULL,
  p_user_id     uuid DEFAULT NULL,
  p_actor_type  text DEFAULT NULL,
  p_actor_label text DEFAULT NULL
)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_jwt_role    text := coalesce(nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role', '');
  v_actor       uuid := COALESCE(p_user_id, auth.uid());
  v_caller_role text;
  v_entry       record;
  v_is_closed   boolean;
  v_locked_at   timestamptz;
  v_p_start     date;
  v_p_end       date;
  v_lock_date   date;
  v_new_desc    text;
  v_new_date    date;
  v_log_id      uuid;
  v_salary_run_id uuid;
BEGIN
  IF v_jwt_role IN ('anon', 'authenticated') THEN
    IF NOT public.caller_is_company_member(p_company_id) THEN
      RAISE EXCEPTION 'unauthorized: caller is not a member of company %', p_company_id
        USING ERRCODE = '42501';
    END IF;
    -- A JWT caller can never act as someone else: p_user_id is only for
    -- service-role paths, which authenticate the user application-side.
    v_actor := auth.uid();
  END IF;

  SELECT cm.role INTO v_caller_role
  FROM company_members cm
  WHERE cm.company_id = p_company_id AND cm.user_id = v_actor;

  IF v_caller_role IS NULL OR v_caller_role NOT IN ('owner', 'admin', 'member') THEN
    RAISE EXCEPTION 'Endast användare med skrivbehörighet kan rätta verifikat.';
  END IF;

  SELECT je.id, je.status, je.description, je.entry_date, je.source_type,
         je.fiscal_period_id, je.company_id AS entry_company_id
    INTO v_entry
    FROM public.journal_entries je
   WHERE je.id = p_entry_id
     FOR UPDATE OF je;

  IF NOT FOUND OR v_entry.entry_company_id <> p_company_id THEN
    RAISE EXCEPTION 'Verifikationen hittades inte.';
  END IF;

  IF v_entry.status <> 'posted' THEN
    RAISE EXCEPTION 'Endast bokförda verifikat kan rättas (utkast redigeras direkt).';
  END IF;

  -- A storno moved out of a locked year leaves its original 'posted': its
  -- text and date stay as the storno reverses them, also once that year is
  -- unlocked or reopened. The application refuses the same
  -- (journal-entry-corrections.ts, stornoedRefusal).
  IF EXISTS (
    SELECT 1 FROM public.journal_entries s
     WHERE s.company_id = p_company_id
       AND s.reverses_id = p_entry_id
       AND s.status = 'posted'
  ) THEN
    RAISE EXCEPTION 'Verifikationen är redan rättad med storno i en senare period. Rätta det rättade verifikatet i stället.';
  END IF;

  v_new_desc := COALESCE(NULLIF(btrim(p_description), ''), v_entry.description);
  v_new_date := COALESCE(p_entry_date, v_entry.entry_date);

  IF length(v_new_desc) > 500 THEN
    RAISE EXCEPTION 'Beskrivningen får vara högst 500 tecken.';
  END IF;

  -- A storno mirrors its original: its generated text and date are part of
  -- the correction chain and are never edited directly.
  IF v_entry.source_type = 'storno' THEN
    RAISE EXCEPTION 'Stornoverifikat kan inte rättas — rätta eller återför originalverifikatet i stället.';
  END IF;

  -- Date moves are forbidden for entry types whose date carries structural
  -- meaning (IB and year-end are period-bound; a vat_settlement is looked up
  -- by entry_date when the "already booked" gate runs, so moving it enables
  -- double-booking a settlement).
  IF v_new_date <> v_entry.entry_date
     AND v_entry.source_type IN ('opening_balance', 'year_end', 'vat_settlement') THEN
    RAISE EXCEPTION 'Datumet på den här verifikationstypen kan inte ändras.';
  END IF;

  SELECT fp.is_closed, fp.locked_at, fp.period_start, fp.period_end
    INTO v_is_closed, v_locked_at, v_p_start, v_p_end
    FROM public.fiscal_periods fp
   WHERE fp.id = v_entry.fiscal_period_id;

  IF v_is_closed OR v_locked_at IS NOT NULL THEN
    RAISE EXCEPTION 'Perioden är stängd eller låst — använd rättelseverifikat (storno).';
  END IF;

  -- The date may only move WITHIN the entry's fiscal period; cross-period
  -- moves change period sums and must go through the recordate (storno) flow.
  IF v_new_date <> v_entry.entry_date
     AND (v_new_date < v_p_start OR v_new_date > v_p_end) THEN
    RAISE EXCEPTION 'Nytt datum måste ligga inom samma bokföringsperiod (% – %). Använd "Flytta till annat datum" för att byta period.', v_p_start, v_p_end;
  END IF;

  SELECT cs.bookkeeping_locked_through INTO v_lock_date
    FROM public.company_settings cs
   WHERE cs.company_id = p_company_id;

  IF v_lock_date IS NOT NULL
     AND (v_entry.entry_date <= v_lock_date OR v_new_date <= v_lock_date) THEN
    RAISE EXCEPTION 'Bokföringen är låst t.o.m. % — använd rättelseverifikat (storno).', v_lock_date;
  END IF;

  -- A verifikat of a booked salary run keeps the run's date while Korrigera
  -- lönekörning can act: the run's pointers do not follow a rättelse. Asked
  -- only when the date changes; a text rättelse changes no amount and no
  -- date. The run is the one the verifikat's source_id names in this
  -- company, booked, with one of its four pointers on the verifikat. The
  -- flow reverses each posted verifikat of the run on its own date, so one on
  -- another date in a closed or locked period, or on or before the company
  -- lock date, stops it, and the rättelse goes through. This verifikat's own
  -- period and both its dates passed the checks above. The same refusal as
  -- correct_entry_lines_inline (20261128150000); the application refuses the
  -- same (journal-entry-corrections.ts, previewMetadataCorrection).
  IF v_new_date <> v_entry.entry_date AND v_entry.source_type = 'salary_payment' THEN
    SELECT sr.id INTO v_salary_run_id
      FROM public.journal_entries je
      JOIN public.salary_runs sr
        ON sr.company_id = p_company_id
       AND sr.id = je.source_id
     WHERE je.id = p_entry_id
       AND sr.status = 'booked'
       AND p_entry_id IN (sr.salary_entry_id, sr.avgifter_entry_id, sr.vacation_entry_id, sr.pension_entry_id)
       AND NOT EXISTS (
         SELECT 1
           FROM public.journal_entries o
           LEFT JOIN public.fiscal_periods ofp ON ofp.id = o.fiscal_period_id
          WHERE o.company_id = p_company_id
            AND o.id IN (sr.salary_entry_id, sr.avgifter_entry_id, sr.vacation_entry_id, sr.pension_entry_id)
            AND o.status = 'posted'
            AND o.entry_date <> v_entry.entry_date
            AND (ofp.is_closed
                 OR ofp.locked_at IS NOT NULL
                 OR (v_lock_date IS NOT NULL AND o.entry_date <= v_lock_date))
       );

    IF v_salary_run_id IS NOT NULL THEN
      RAISE EXCEPTION 'Verifikatet hör till en bokförd lönekörning och rättas med Korrigera lönekörning på lönekörningen.'
        USING ERRCODE = 'P0001',
              HINT = 'salary_run_correction_own_flow',
              DETAIL = v_salary_run_id::text;
    END IF;
  END IF;

  IF v_new_desc = v_entry.description AND v_new_date = v_entry.entry_date THEN
    RETURN jsonb_build_object('changed', false, 'log_id', NULL);
  END IF;

  -- WHO beside the uuid: the credential that relayed this rättelse (the user,
  -- API key, OAuth client, cron job or assistant), as commit_journal_entry
  -- records it for a commit. The transaction-local GUCs hand the same actor
  -- to write_audit_log for the rows this rättelse writes. Left as they are
  -- when no actor is passed.
  IF p_actor_type IS NOT NULL THEN
    PERFORM set_config('gnubok.actor_type', p_actor_type, true);
    PERFORM set_config('gnubok.actor_label', coalesce(p_actor_label, ''), true);
  END IF;

  -- Immutable who/when log FIRST — the carve-out is only ever exercised in a
  -- transaction that has already recorded the rättelse (BFL 5 kap 9 §).
  INSERT INTO public.journal_entry_rattelse_log
    (company_id, journal_entry_id, rattelse_type,
     old_description, new_description, old_entry_date, new_entry_date, actor,
     actor_type, actor_label)
  VALUES
    (p_company_id, p_entry_id, 'metadata',
     v_entry.description, v_new_desc, v_entry.entry_date, v_new_date, v_actor,
     p_actor_type, p_actor_label)
  RETURNING id INTO v_log_id;

  PERFORM set_config('gnubok.allow_metadata_rattelse', 'true', true);

  UPDATE public.journal_entries
     SET description = v_new_desc,
         entry_date  = v_new_date
   WHERE id = p_entry_id;

  PERFORM set_config('gnubok.allow_metadata_rattelse', 'false', true);

  RETURN jsonb_build_object(
    'changed', true,
    'log_id', v_log_id,
    'old_description', v_entry.description,
    'new_description', v_new_desc,
    'old_entry_date', v_entry.entry_date,
    'new_entry_date', v_new_date
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.correct_entry_metadata(uuid, uuid, text, date, uuid, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.correct_entry_metadata(uuid, uuid, text, date, uuid, text, text) TO authenticated, service_role;

NOTIFY pgrst, 'reload schema';
