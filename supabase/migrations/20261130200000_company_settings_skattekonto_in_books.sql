-- Whether the company's books run its skattekonto at all.
--
-- An enskild firma shares the owner's skattekonto: Skatteverket keeps one
-- account per person, so the owner's salary tax (avdragen skatt), slutlig
-- skatt, skattereduktioner and interest land on it next to the firm's moms.
-- Some firms run that account in the books (1630, or 2012 in eget kapital,
-- see 20261015030000), others keep it outside and book only the firm's own
-- payments to and from Skatteverket from the bank. The second practice had no
-- setting: every synced row became work to book in the firm.
--
-- company_settings.skattekonto_in_books: true (the default, every company as
-- before) or false (the skattekonto is not run in the books: no synced row is
-- work, nothing is booked or linked from it). Honoured only for a legal form
-- whose profile allows it (src/lib/company/forms, skattekontoMayStayOutsideBooks),
-- read through src/lib/company/skattekonto-in-books.ts. No CHECK on
-- entity_type, for the same reason as skattekonto_account: correcting the
-- legal form rewrites entity_type alone, and the reader ignores a stored false
-- for a form that may not keep the skattekonto outside.
--
-- A constant default: metadata only, no table rewrite. company_settings
-- policies and grants cover the new column as they cover the table.

ALTER TABLE public.company_settings
  ADD COLUMN IF NOT EXISTS skattekonto_in_books boolean NOT NULL DEFAULT true;

COMMENT ON COLUMN public.company_settings.skattekonto_in_books IS
  'false: the skattekonto is not run in the books (an enskild firma whose skattekonto is the owner''s own). Read through src/lib/company/skattekonto-in-books.ts.';
