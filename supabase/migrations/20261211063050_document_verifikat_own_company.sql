-- A document is put on a verifikat of its own company, or on a line of one.
-- pg-test: tests/pg/own-company-references.pg.test.ts
--
-- The rule the other references have as a key is a trigger here
-- (cash_forecast_rows_same_company is the precedent): a key on the pair would
-- need one more unique index on journal_entries, the largest table, kept up
-- to date by every booking, for a rule that is asked only when a document is
-- put on a verifikat.
--
-- Runs as the caller. Asked when the verifikat, the line or the company of
-- the row changes, so no other change to a document that is already on one is
-- refused.
CREATE OR REPLACE FUNCTION public.document_attachments_same_company()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF NEW.journal_entry_id IS NOT NULL
     AND (TG_OP = 'INSERT'
          OR (NEW.journal_entry_id, NEW.company_id) IS DISTINCT FROM (OLD.journal_entry_id, OLD.company_id))
     AND NOT EXISTS (
       SELECT 1 FROM public.journal_entries entry
       WHERE entry.id = NEW.journal_entry_id AND entry.company_id = NEW.company_id
     ) THEN
    RAISE EXCEPTION 'document_attachments: verifikat % is not a verifikat of company %', NEW.journal_entry_id, NEW.company_id
      USING ERRCODE = '23503';
  END IF;
  IF NEW.journal_entry_line_id IS NOT NULL
     AND (TG_OP = 'INSERT'
          OR (NEW.journal_entry_line_id, NEW.company_id) IS DISTINCT FROM (OLD.journal_entry_line_id, OLD.company_id))
     AND NOT EXISTS (
       SELECT 1 FROM public.journal_entry_lines line
       JOIN public.journal_entries entry ON entry.id = line.journal_entry_id
       WHERE line.id = NEW.journal_entry_line_id AND entry.company_id = NEW.company_id
     ) THEN
    RAISE EXCEPTION 'document_attachments: line % is not on a verifikat of company %', NEW.journal_entry_line_id, NEW.company_id
      USING ERRCODE = '23503';
  END IF;
  RETURN NEW;
END;
$$;

-- CREATE TRIGGER takes a short table lock. Behind a long transaction the
-- migration fails after 5 s and is run again, instead of queueing every
-- upload behind it.
DO $$
BEGIN
  PERFORM set_config('lock_timeout', '5s', true);
  CREATE OR REPLACE TRIGGER document_attachments_same_company
    BEFORE INSERT OR UPDATE OF journal_entry_id, journal_entry_line_id, company_id ON public.document_attachments
    FOR EACH ROW EXECUTE FUNCTION public.document_attachments_same_company();
END;
$$;
