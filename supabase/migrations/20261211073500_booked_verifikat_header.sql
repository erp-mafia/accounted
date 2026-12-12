-- A booked verifikat's status, series and registration time change only
-- through the server's rättelse paths.
--
-- What a request to the Data API writes in a verifikat's header:
--
--   * A draft is edited and cancelled, and posted by commit_journal_entry,
--     which draws its number and stamps when it was booked. A person's
--     session writes neither the posting nor the registration time itself,
--     on an update as on an insert (enforce_journal_entry_insert_shape).
--   * A booked verifikat gets its note, and is marked reversed by its storno:
--     a posted verifikat of the same company that names it in reverses_id.
--     Nothing else in the header changes with the mark.
--
-- What is bokfört stays readable beside its rättelse, with when it was booked
-- (BFL 5 kap. 5 §, BFNAR 2013:2 punkt 9.16).
--
-- The server's own functions (commit_journal_entry, correct_entry_metadata,
-- undo_sie_import_chunk and the like) run as their owner and keep the checks
-- they have. A trigger of its own: the enforcement triggers (20240101000017)
-- are untouched, and a BEFORE trigger can only tighten what they allow.
--
-- pg-test: tests/pg/booked-verifikat-header.pg.test.ts

SELECT set_config('lock_timeout', '5s', true);

CREATE OR REPLACE FUNCTION public.guard_verifikat_header()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $function$
BEGIN
  -- Inside the server's own functions current_user is their owner.
  IF current_user NOT IN ('anon', 'authenticated', 'service_role') THEN
    RETURN NEW;
  END IF;

  IF OLD.status = 'draft' THEN
    -- The service role may book with a time of its own, and
    -- set_committed_at() leaves a trace of it.
    IF current_user = 'service_role' THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'journal_entries: commit_journal_entry posts a draft and stamps when it was booked (id: %)', OLD.id
      USING ERRCODE = '42501';
  END IF;

  IF (to_jsonb(NEW) - 'status' - 'reversed_by_id' - 'updated_at')
       IS DISTINCT FROM (to_jsonb(OLD) - 'status' - 'reversed_by_id' - 'updated_at') THEN
    RAISE EXCEPTION 'journal_entries: nothing else changes when a posted entry is marked reversed (id: %)', OLD.id
      USING ERRCODE = '42501';
  END IF;

  -- FOR SHARE: a storno that is being cancelled right now is waited for
  -- (cancel_orphaned_entry locks it).
  PERFORM 1
     FROM public.journal_entries s
    WHERE s.id = NEW.reversed_by_id
      AND s.id <> OLD.id
      AND s.company_id = OLD.company_id
      AND s.reverses_id = OLD.id
      AND s.status = 'posted'
      FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'journal_entries: a posted entry is marked reversed by the posted storno that reverses it (id: %)', OLD.id
      USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END;
$function$;

COMMENT ON FUNCTION public.guard_verifikat_header() IS
  'What a request to the Data API writes in a verifikat''s header: a draft is posted and time-stamped by commit_journal_entry, and a booked verifikat is marked reversed by its posted storno with nothing else changing (the trigger''s WHEN).';

REVOKE ALL ON FUNCTION public.guard_verifikat_header() FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE TRIGGER guard_verifikat_header
  BEFORE UPDATE ON public.journal_entries
  FOR EACH ROW
  WHEN (
    (OLD.status = 'posted' AND NEW.status = 'reversed')
    OR (OLD.status = 'draft'
        AND (NEW.status = 'posted' OR NEW.committed_at IS DISTINCT FROM OLD.committed_at))
  )
  EXECUTE FUNCTION public.guard_verifikat_header();
