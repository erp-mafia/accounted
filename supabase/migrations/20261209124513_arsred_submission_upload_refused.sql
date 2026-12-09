-- A filing attempt whose upload Bolagsverket refused may be tried again.
-- pg-test: tests/pg/arsredovisning-submissions.pg.test.ts
--
-- The upload to eget utrymme (lämna in) runs with the submission in sending.
-- When Bolagsverket answers it with an HTTP 4xx (400 with felkod 7003
-- Felaktig token, a document it does not accept), it did not take the
-- document: the attempt failed like one before the upload, so the row
-- becomes error and a new attempt with a new token may follow. Until now
-- sending could only become uploaded or unknown, so such an answer was
-- stored as unknown, which blocks every new filing of the year for good.
--
-- An answer that leaves it open whether the document arrived (a 5xx, a
-- timeout, a broken connection) still becomes unknown, and an unknown row is
-- never sent again blindly. The application decides which answer is which
-- (extensions/general/bolagsverket/lib/submission-service.ts); the database
-- only allows the step.
--
-- The function is the one from 20260721160000 with one change: sending may
-- also become error. Every other transition and every frozen field is as
-- before, upload_started_at included, so a refused attempt keeps the time
-- its upload began.
CREATE OR REPLACE FUNCTION public.enforce_arsred_submission_immutability()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF OLD.uploaded_at IS NOT NULL OR OLD.status IN ('sending', 'unknown', 'uploaded', 'inkommen', 'forelagd', 'komplettering', 'registrerad', 'avslutad') THEN
    IF NEW.company_id IS DISTINCT FROM OLD.company_id
       OR NEW.fiscal_period_id IS DISTINCT FROM OLD.fiscal_period_id
       OR NEW.annual_report_version_id IS DISTINCT FROM OLD.annual_report_version_id
       OR NEW.handling_typ IS DISTINCT FROM OLD.handling_typ
       OR NEW.taxonomy_version IS DISTINCT FROM OLD.taxonomy_version
       OR NEW.entry_point IS DISTINCT FROM OLD.entry_point
       OR NEW.environment IS DISTINCT FROM OLD.environment
       OR NEW.request_key IS DISTINCT FROM OLD.request_key
       OR (OLD.idnummer IS NOT NULL AND NEW.idnummer IS DISTINCT FROM OLD.idnummer)
       OR (OLD.sha256_checksumma IS NOT NULL AND NEW.sha256_checksumma IS DISTINCT FROM OLD.sha256_checksumma)
       OR NEW.kontrollsumma IS DISTINCT FROM OLD.kontrollsumma
       OR NEW.dokument_id IS DISTINCT FROM OLD.dokument_id
       OR NEW.archive_status IS DISTINCT FROM OLD.archive_status
       OR NEW.undertecknare_pnr_hash IS DISTINCT FROM OLD.undertecknare_pnr_hash
       OR NEW.avsandare_pnr_hash IS DISTINCT FROM OLD.avsandare_pnr_hash
       OR NEW.upload_started_at IS DISTINCT FROM OLD.upload_started_at
       OR (OLD.bolagsverket_url IS NOT NULL AND NEW.bolagsverket_url IS DISTINCT FROM OLD.bolagsverket_url)
       OR (OLD.external_receipt IS NOT NULL AND NEW.external_receipt IS DISTINCT FROM OLD.external_receipt)
       OR (OLD.uploaded_at IS NOT NULL AND NEW.uploaded_at IS DISTINCT FROM OLD.uploaded_at) THEN
      RAISE EXCEPTION 'Inlämnad årsredovisning kan inte ändras (submission %)', OLD.id
        USING ERRCODE = 'P0001';
    END IF;
  END IF;

  IF NEW.status IS DISTINCT FROM OLD.status AND NOT (
    (OLD.status = 'draft' AND NEW.status IN ('kontrollerad', 'error'))
    OR (OLD.status = 'kontrollerad' AND NEW.status IN ('kontrollerad', 'sending', 'error', 'draft'))
    -- error: Bolagsverket refused the upload (HTTP 4xx), so it did not take the document.
    OR (OLD.status = 'sending' AND NEW.status IN ('uploaded', 'unknown', 'error'))
    OR (OLD.status = 'unknown' AND NEW.status IN ('uploaded', 'inkommen', 'forelagd', 'komplettering', 'registrerad', 'avslutad'))
    OR (OLD.status = 'uploaded' AND NEW.status IN ('inkommen', 'forelagd', 'komplettering', 'registrerad', 'avslutad', 'error'))
    OR (OLD.status = 'inkommen' AND NEW.status IN ('forelagd', 'komplettering', 'registrerad', 'avslutad'))
    OR (OLD.status = 'forelagd' AND NEW.status IN ('komplettering', 'registrerad', 'avslutad'))
    OR (OLD.status = 'komplettering' AND NEW.status IN ('forelagd', 'registrerad', 'avslutad'))
    OR (OLD.status = 'error' AND NEW.status IN ('draft', 'kontrollerad'))
  ) THEN
    RAISE EXCEPTION 'Ogiltig statusövergång för årsredovisningsinlämning: % till %', OLD.status, NEW.status
      USING ERRCODE = 'P0001';
  END IF;

  RETURN NEW;
END;
$$;
