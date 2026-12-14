-- A company keeps its settings row.
--
-- company_settings holds one row for as long as its company exists, the lock
-- date (bookkeeping_locked_through) in it. An owner or admin changes it
-- (company_settings_update). Two things follow:
--
--   * The server deletes it, no session does: no DELETE policy, and no DELETE
--     or TRUNCATE privilege for the two roles a session runs as. What deletes
--     it runs as service_role or as the owner of the table: the teardown of a
--     sandbox (cleanup_sandbox_user), the clean-up after a company creation
--     that could not be completed (lib/company/create-company.ts), and a
--     company row that is deleted (ON DELETE CASCADE). A company removed in
--     the app is archived and keeps the row, and so does the company of an
--     account that is erased.
--   * It stays with the company it was written for, for every role.
--
-- Who reads, adds and changes the row is as before.
--
-- lock_timeout: DROP POLICY and CREATE TRIGGER take a short lock on a table
-- every request reads. If a long transaction holds it, the migration fails
-- after 5 s and is re-run, instead of queueing the requests behind it
-- (precedent 20261211053500: one statement, so the limit holds whether the
-- runner sends the file in a transaction or not).
--
-- pg-test: tests/pg/company-settings-admin-gate.pg.test.ts

CREATE OR REPLACE FUNCTION public.guard_settings_keep_their_company()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $function$
BEGIN
  RAISE EXCEPTION 'company_settings: a settings row keeps the company it was written for (row: %)', OLD.id
    USING ERRCODE = '42501';
END;
$function$;

COMMENT ON FUNCTION public.guard_settings_keep_their_company() IS
  'Refuses an UPDATE that gives a company''s settings row to another company (the trigger''s WHEN).';

REVOKE ALL ON FUNCTION public.guard_settings_keep_their_company() FROM PUBLIC, anon, authenticated, service_role;

DO $$
BEGIN
  PERFORM set_config('lock_timeout', '5s', true);

  DROP POLICY IF EXISTS company_settings_delete ON public.company_settings;

  CREATE OR REPLACE TRIGGER guard_settings_keep_their_company
    BEFORE UPDATE OF company_id ON public.company_settings
    FOR EACH ROW
    WHEN (NEW.company_id IS DISTINCT FROM OLD.company_id)
    EXECUTE FUNCTION public.guard_settings_keep_their_company();
END;
$$;

REVOKE DELETE, TRUNCATE ON TABLE public.company_settings FROM anon, authenticated;
