-- The audit log records every change to a line of a booked verifikat.
--
-- What
--
-- One audit_log row per line that is changed in, added to or removed from a
-- verifikat that has left draft: the line before and after, the company, who,
-- through which credential, and when. The row is written in the transaction
-- of the change, whichever door the change comes through: an inline rättelse,
-- a dimension retag, the removal of a whole verifikat (delete_last_voucher,
-- reset_fiscal_year, support_remove_undone_sie_import) or a statement run in
-- the database. It is part of the behandlingshistorik (BFL 5 kap. 11 §,
-- BFNAR 2013:2 punkt 9.16), beside the logs those doors keep themselves
-- (journal_entry_rattelse_log, dimension_retag_log).
--
-- It takes the place of audit_journal_entry_lines (20240101000018), which ran
-- write_audit_log() for every line written. What differs:
--
--   * A draft's lines are not logged. They are replaced every time the draft
--     is saved, and it is not bokförd until it is posted (BFNAR 2013:2 punkt
--     2.1). Nor is a line posted with its verifikat: the line itself and the
--     verifikat's own audit rows are its record. So neither a booking nor an
--     import of a year's verifikat adds rows here.
--   * A row carries its company. A line has no company_id, so it comes from
--     the verifikat, and the company's members can read the row
--     (audit_log_select).
--   * The lines of a deleted verifikat are logged before the delete, while
--     the verifikat that says which company they belong to still exists.
--   * A change nobody is named for (no session, no actor from the RPC or the
--     request) is recorded as the system's, with no person, not as a user's.
--
-- How
--
-- Statement triggers with transition tables on journal_entry_lines, and a row
-- trigger before the delete of a verifikat: the shape the ledger_days
-- triggers have on the same two tables (20261023093900), for the same two
-- reasons. A statement that writes many lines costs one join on the
-- verifikat's primary key, and a verifikat's cascade removes its lines when
-- the verifikat itself is already out of sight. One shape goes past them: a
-- single statement that deletes a verifikat and, in a WITH of its own, its
-- lines. Nothing here writes one.
--
-- Record only: nothing here refuses or changes a write, and the enforcement
-- triggers (20240101000017) are untouched.
--
-- pg-test: tests/pg/audit-log-line-changes.pg.test.ts

SELECT set_config('lock_timeout', '5s', true);

CREATE OR REPLACE FUNCTION public.audit_booked_lines()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_user_id     uuid;
  v_actor_type  text;
  v_actor_label text;
  v_request     record;
BEGIN
  -- Same teardown guard as write_audit_log() (20260807130000).
  IF current_setting('gnubok.sandbox_cleanup', true) = 'true' THEN
    IF TG_LEVEL = 'ROW' THEN
      RETURN OLD;
    END IF;
    RETURN NULL;
  END IF;

  -- The way out of every booking and every draft saved: nothing to record.
  IF TG_LEVEL = 'STATEMENT' THEN
    IF TG_OP = 'INSERT' THEN
      PERFORM 1 FROM new_lines l JOIN public.journal_entries e ON e.id = l.journal_entry_id
        WHERE e.status <> 'draft' LIMIT 1;
    ELSE
      PERFORM 1 FROM old_lines l JOIN public.journal_entries e ON e.id = l.journal_entry_id
        WHERE e.status <> 'draft' LIMIT 1;
    END IF;
    IF NOT FOUND THEN
      RETURN NULL;
    END IF;
  END IF;

  -- WHO, as in write_audit_log() (20261031202000): the session's user, else
  -- the person a service-role request acts for; the credential the RPC was
  -- handed, else the request's.
  v_actor_type := nullif(current_setting('gnubok.actor_type', true), '');
  v_actor_label := nullif(current_setting('gnubok.actor_label', true), '');
  v_user_id := auth.uid();
  IF v_user_id IS NULL THEN
    SELECT r.user_id, r.actor_type, r.actor_label INTO v_request
      FROM public.service_request_actor() r;
    v_user_id := v_request.user_id;
    IF v_actor_type IS NULL AND v_request.actor_type IS NOT NULL THEN
      v_actor_type := v_request.actor_type;
      v_actor_label := v_request.actor_label;
    END IF;
  END IF;
  v_actor_type := coalesce(v_actor_type, CASE WHEN v_user_id IS NULL THEN 'system' ELSE 'user' END);

  -- A verifikat that has left draft is about to be deleted (the trigger's
  -- WHEN): its lines, before the cascade removes them.
  IF TG_LEVEL = 'ROW' THEN
    INSERT INTO public.audit_log (user_id, actor_id, actor_type, actor_label, company_id,
                                  action, table_name, record_id, old_state, new_state, description)
    SELECT v_user_id, v_user_id, v_actor_type, v_actor_label, OLD.company_id,
           'DELETE', 'journal_entry_lines', l.id, to_jsonb(l), NULL,
           concat('Deleted line of deleted voucher ', OLD.voucher_series, OLD.voucher_number)
      FROM public.journal_entry_lines l
     WHERE l.journal_entry_id = OLD.id;
    RETURN OLD;
  END IF;

  IF TG_OP = 'INSERT' THEN
    INSERT INTO public.audit_log (user_id, actor_id, actor_type, actor_label, company_id,
                                  action, table_name, record_id, old_state, new_state, description)
    SELECT v_user_id, v_user_id, v_actor_type, v_actor_label, e.company_id,
           TG_OP, TG_TABLE_NAME, n.id, NULL, to_jsonb(n),
           concat('Added line to voucher ', e.voucher_series, e.voucher_number)
      FROM new_lines n
      JOIN public.journal_entries e ON e.id = n.journal_entry_id
     WHERE e.status <> 'draft';

  ELSIF TG_OP = 'UPDATE' THEN
    INSERT INTO public.audit_log (user_id, actor_id, actor_type, actor_label, company_id,
                                  action, table_name, record_id, old_state, new_state, description)
    SELECT v_user_id, v_user_id, v_actor_type, v_actor_label, e.company_id,
           TG_OP, TG_TABLE_NAME, n.id, to_jsonb(o), to_jsonb(n),
           concat('Updated line of voucher ', e.voucher_series, e.voucher_number)
      FROM old_lines o
      JOIN new_lines n ON n.id = o.id
      JOIN public.journal_entries e ON e.id = o.journal_entry_id
     WHERE e.status <> 'draft'
       AND o IS DISTINCT FROM n;

  ELSE
    -- A line whose verifikat is out of sight went with it: logged above.
    INSERT INTO public.audit_log (user_id, actor_id, actor_type, actor_label, company_id,
                                  action, table_name, record_id, old_state, new_state, description)
    SELECT v_user_id, v_user_id, v_actor_type, v_actor_label, e.company_id,
           TG_OP, TG_TABLE_NAME, o.id, to_jsonb(o), NULL,
           concat('Deleted line of voucher ', e.voucher_series, e.voucher_number)
      FROM old_lines o
      JOIN public.journal_entries e ON e.id = o.journal_entry_id
     WHERE e.status <> 'draft';
  END IF;

  RETURN NULL;
END;
$function$;

COMMENT ON FUNCTION public.audit_booked_lines() IS
  'One audit_log row per line changed in, added to or removed from a verifikat that has left draft: the line before and after, with the verifikat''s company. Actor as write_audit_log(); a change nobody is named for is the system''s.';

REVOKE ALL ON FUNCTION public.audit_booked_lines() FROM PUBLIC, anon, authenticated, service_role;

-- The verifikat's table first, then the lines': the order a booking locks them.
CREATE OR REPLACE TRIGGER zz_audit_booked_lines
  BEFORE DELETE ON public.journal_entries
  FOR EACH ROW
  WHEN (OLD.status <> 'draft')
  EXECUTE FUNCTION public.audit_booked_lines();

COMMENT ON TRIGGER zz_audit_booked_lines ON public.journal_entries IS
  'The lines of a verifikat about to be deleted go to audit_log. Named zz_ so it runs after the triggers that refuse or skip a delete.';

-- Asked for first: a DROP TRIGGER waits for the table's readers and then shuts
-- them out, IF EXISTS with nothing to drop included.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_trigger
     WHERE tgrelid = 'public.journal_entry_lines'::regclass
       AND tgname = 'audit_journal_entry_lines'
  ) THEN
    DROP TRIGGER audit_journal_entry_lines ON public.journal_entry_lines;
  END IF;
END;
$$;

CREATE OR REPLACE TRIGGER audit_booked_lines_insert
  AFTER INSERT ON public.journal_entry_lines
  REFERENCING NEW TABLE AS new_lines
  FOR EACH STATEMENT EXECUTE FUNCTION public.audit_booked_lines();

CREATE OR REPLACE TRIGGER audit_booked_lines_update
  AFTER UPDATE ON public.journal_entry_lines
  REFERENCING OLD TABLE AS old_lines NEW TABLE AS new_lines
  FOR EACH STATEMENT EXECUTE FUNCTION public.audit_booked_lines();

CREATE OR REPLACE TRIGGER audit_booked_lines_delete
  AFTER DELETE ON public.journal_entry_lines
  REFERENCING OLD TABLE AS old_lines
  FOR EACH STATEMENT EXECUTE FUNCTION public.audit_booked_lines();
