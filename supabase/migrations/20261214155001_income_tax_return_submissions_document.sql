-- The package an INK2 or INK3 upload sent to Skatteverket, archived as a
-- document: what was put in the company's eget utrymme, kept as the
-- company's own copy for as long as its books (BFL 7 kap. 2 §).
-- pg-test: tests/pg/income-tax-return-submissions.pg.test.ts
--
-- The reference keeps the archived document while the attempt names it, as
-- arsredovisning_submissions.dokument_id does for a filing sent to
-- Bolagsverket. A sandbox company never uploads (the upload route refuses it,
-- isSandboxCompany), so the sandbox teardown meets no such row.

ALTER TABLE public.income_tax_return_submissions
  ADD COLUMN document_id uuid REFERENCES public.document_attachments (id);

COMMENT ON COLUMN public.income_tax_return_submissions.document_id IS
  'The archived package (document_attachments) the attempt sent to Skatteverket; null when nothing reached Skatteverket.';

NOTIFY pgrst, 'reload schema';
