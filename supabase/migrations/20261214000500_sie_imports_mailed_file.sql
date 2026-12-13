-- An SIE file mailed to the company's inbox address (lib/import/sie-mail-proposal.ts)
-- is never a migration: a cash register, a card provider or a payroll system
-- that mails its verifikat every day adds to the books the company keeps
-- here, it does not bring the previous system's books.
-- pg-test: tests/pg/sie-imports-mailed-file.pg.test.ts
--
-- The approval reads the mailed file in through the ordinary import job, so
-- the job is an import (job_kind 'import') and its verifikat are imported
-- verifikat (source_type 'import'): the job's writer, its undo, the top-up
-- plan that recognises a voucher already booked and the period holds all
-- read those two values, and a mailed file needs every one of them as it is.
-- What tells a mailed file's import apart is recorded beside them:
--
--   sie_imports.mailed_file  true for the import of a mailed file. Taken at
--     insert from the job's sealed input (input.mailedFile, which submitSIEJob
--     writes for a file that came by mail; start_sie_import_job and
--     start_sie_append_job keep input as it was sent) and never changed
--     after: an update of the column keeps the value it had.
--   imported_entries  the imported verifikat (source_type 'import') with the
--     mailed_file of the import that wrote them; NULL for a verifikat no
--     import batch wrote (an import from before durable jobs). A reader of
--     the previous system's books asks mailed_file IS NOT TRUE, a reader of
--     the mailed files' verifikat mailed_file = true, which lets the planner
--     start from the company's mailed imports
--     (lib/bookkeeping/imported-entries.ts).
--
-- Only new rows can be true: no mailed file was imported before this
-- migration, so every existing import keeps false, as the default gives.
-- Adds a column with a constant default (no table rewrite), a trigger and
-- a view; no function the running code calls changes.

SELECT set_config('lock_timeout', '5s', true);

ALTER TABLE public.sie_imports
  ADD COLUMN IF NOT EXISTS mailed_file boolean NOT NULL DEFAULT false;

COMMENT ON COLUMN public.sie_imports.mailed_file IS
  'True for the import of an SIE file mailed to the company''s inbox address: it adds to the books kept here and never counts as a migration. Set at insert from manifest.input.mailedFile; never changed after.';

-- A mailed file approved while the code that seals input.mailedFile already
-- ran and this migration did not yet is marked from its input here, before
-- the trigger below keeps every row's mark as it is. Only a recent row can be
-- one: that code ships with this migration. created_at is compared first, so
-- no older row's manifest is read.
UPDATE public.sie_imports SET mailed_file = true
 WHERE created_at > now() - interval '30 days'
   AND (manifest #> '{input,mailedFile}') = 'true'::jsonb;

CREATE OR REPLACE FUNCTION public.sie_imports_mailed_file()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.mailed_file := coalesce((NEW.manifest #> '{input,mailedFile}') = 'true'::jsonb, false);
  ELSE
    NEW.mailed_file := OLD.mailed_file;
  END IF;
  RETURN NEW;
END;
$$;

-- A trigger function is never called on its own.
REVOKE ALL ON FUNCTION public.sie_imports_mailed_file() FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE TRIGGER sie_imports_mailed_file
  BEFORE INSERT OR UPDATE OF mailed_file
  ON public.sie_imports
  FOR EACH ROW EXECUTE FUNCTION public.sie_imports_mailed_file();

-- security_invoker: journal_entries and sie_imports are read with the
-- caller's privileges and RLS, so a member sees the rows of their own
-- companies only, as when reading the tables. The join names the company,
-- as the batch key does (journal_import_batch_company_fk).
CREATE OR REPLACE VIEW public.imported_entries WITH (security_invoker = true) AS
  SELECT j.id,
         j.company_id,
         j.fiscal_period_id,
         j.entry_date,
         j.created_at,
         j.status,
         j.description,
         j.voucher_series,
         j.voucher_number,
         j.import_batch_id,
         batch.mailed_file
    FROM public.journal_entries j
    LEFT JOIN public.sie_imports batch
      ON batch.id = j.import_batch_id
     AND batch.company_id = j.company_id
   WHERE j.source_type = 'import';

COMMENT ON VIEW public.imported_entries IS
  'Imported verifikat (journal_entries.source_type import) and whether a mailed SIE file''s import wrote them (sie_imports.mailed_file, NULL without an import batch). The previous system''s books are the rows whose mailed_file is not true. security_invoker, so the RLS of the underlying tables applies.';

REVOKE ALL ON public.imported_entries FROM PUBLIC, anon;
GRANT SELECT ON public.imported_entries TO authenticated, service_role;

NOTIFY pgrst, 'reload schema';
