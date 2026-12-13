-- A journal line keeps the verifikat it was written to.
--
-- A line is written with its verifikat and leaves with it: a draft's lines
-- are replaced when the draft is saved, a rättelse strikes lines and adds
-- others, a deleted verifikat takes its lines along. Nothing gives a line to
-- another verifikat, and from here the database refuses it, for every role
-- (det som har bokförts ska inte kunna raderas eller göras oläsligt, BFNAR
-- 2013:2 punkt 2.1).
--
-- A trigger of its own: the enforcement triggers (20240101000017) are
-- untouched, and a BEFORE trigger can only tighten what they allow.
--
-- pg-test: tests/pg/journal-line-keeps-its-verifikat.pg.test.ts

SELECT set_config('lock_timeout', '5s', true);

CREATE OR REPLACE FUNCTION public.guard_line_keeps_its_verifikat()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $function$
BEGIN
  RAISE EXCEPTION 'journal_entry_lines: a line keeps the journal entry it was written to (line: %)', OLD.id
    USING ERRCODE = '42501';
END;
$function$;

COMMENT ON FUNCTION public.guard_line_keeps_its_verifikat() IS
  'Refuses an UPDATE that gives a journal line to another verifikat (the trigger''s WHEN).';

REVOKE ALL ON FUNCTION public.guard_line_keeps_its_verifikat() FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE TRIGGER guard_line_keeps_its_verifikat
  BEFORE UPDATE ON public.journal_entry_lines
  FOR EACH ROW
  WHEN (NEW.journal_entry_id IS DISTINCT FROM OLD.journal_entry_id)
  EXECUTE FUNCTION public.guard_line_keeps_its_verifikat();
